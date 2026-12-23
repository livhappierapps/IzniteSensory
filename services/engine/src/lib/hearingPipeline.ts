import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  analyzeWavFile,
  downsampleWavForGemini,
  type AudioFeatures,
} from "@iznite-sensory/music-analysis";
import {
  DEFAULT_GEMINI_TIMEOUT_MS,
  DEFAULT_MAX_AUDIO_BYTES,
  describeAudioWithGemini,
  type GeminiDescription,
} from "./geminiEars";
import { captureWavFileNameCandidates } from "./captureFiles";
import { logger } from "./logger";
import { captureWavPath, latestCaptureForSession } from "./captureStore";

export const HEARING_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface HearingPacket {
  sessionId: string;
  features: AudioFeatures;
  gemini: GeminiDescription | null;
  spectrogramPath: string;
  createdAt: string;
  error?: string;
}

export interface HearingPipelineOptions {
  outputDir?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  maxAudioBytes?: number;
  maxAudioSeconds?: number;
  fetchImpl?: typeof fetch;
}

export class CaptureNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Capture WAV not found for session ${sessionId}`);
    this.name = "CaptureNotFoundError";
  }
}

export function getCaptureOutputDir(override?: string): string {
  return override || process.env.CAPTURE_OUTPUT_DIR || path.join(os.tmpdir(), "iznite-capture");
}

export function assertValidHearingSessionId(sessionId: string): void {
  if (!HEARING_SESSION_ID_RE.test(sessionId)) {
    throw new Error("Invalid sessionId");
  }
}

export function resolveSessionArtifactPaths(sessionId: string, outputDir?: string) {
  assertValidHearingSessionId(sessionId);
  const dir = getCaptureOutputDir(outputDir);
  return {
    dir,
    wavPath: path.join(dir, captureWavFileNameCandidates(sessionId)[0]),
    wavPathCandidates: captureWavFileNameCandidates(sessionId).map((name) =>
      path.join(dir, name),
    ),
    spectrogramPath: path.join(dir, `${sessionId}.spectrogram.png`),
    packetPath: path.join(dir, `${sessionId}.hearing.json`),
  };
}

/**
 * Run audio feature extraction, spectrogram rendering, and optional Gemini audio
 * description for a finalized capture session WAV, then persist the hearing packet
 * JSON next to the WAV.
 */
export async function runHearingPipeline(
  sessionId: string,
  options: HearingPipelineOptions = {},
): Promise<HearingPacket> {
  const { dir, wavPathCandidates, spectrogramPath, packetPath } =
    resolveSessionArtifactPaths(sessionId, options.outputDir);

  const latest = await latestCaptureForSession(dir, sessionId);
  let wavPath: string | undefined;
  for (const candidate of [
    ...(latest ? [captureWavPath(dir, latest.captureId)] : []),
    ...wavPathCandidates,
  ]) {
    try {
      await fs.access(candidate);
      wavPath = candidate;
      break;
    } catch {
      // try the next candidate name
    }
  }
  if (!wavPath) {
    throw new CaptureNotFoundError(sessionId);
  }

  const { features } = await analyzeWavFile(wavPath, spectrogramPath);

  const apiKey = (options.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  let gemini: GeminiDescription | null = null;
  let error: string | undefined;

  if (!apiKey) {
    error = "GEMINI_API_KEY is not configured; returning audio features and spectrogram only.";
  } else {
    const tmpDownsampled = path.join(
      dir,
      `.${sessionId}.${Date.now()}.gemini.wav`,
    );
    try {
      await downsampleWavForGemini(wavPath, tmpDownsampled, {
        sampleRate: 16_000,
        channels: 1,
        maxSeconds: options.maxAudioSeconds ?? 120,
        timeoutMs: options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS,
      });

      const audioBuf = await fs.readFile(tmpDownsampled);
      gemini = await describeAudioWithGemini(audioBuf, {
        apiKey,
        model: options.model,
        mimeType: "audio/wav",
        timeoutMs: options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS,
        maxAudioBytes: options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES,
        fetchImpl: options.fetchImpl,
      });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      await fs.rm(tmpDownsampled, { force: true }).catch(() => {});
    }
  }

  if (apiKey && !gemini && error) {
    logger.warn({ sessionId, err: error }, "Hearing description unavailable; returning features only");
  }

  const packet: HearingPacket = {
    sessionId,
    features,
    gemini,
    spectrogramPath,
    createdAt: new Date().toISOString(),
    ...(error ? { error } : {}),
  };

  const tmpPacket = `${packetPath}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPacket, JSON.stringify(packet, null, 2), "utf8");
  await fs.rename(tmpPacket, packetPath);

  return packet;
}

export async function readHearingPacket(
  sessionId: string,
  options: { outputDir?: string } = {},
): Promise<HearingPacket | null> {
  const { packetPath } = resolveSessionArtifactPaths(sessionId, options.outputDir);
  try {
    const raw = await fs.readFile(packetPath, "utf8");
    return JSON.parse(raw) as HearingPacket;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}
