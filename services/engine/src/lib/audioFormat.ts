/**
 * audioFormat.ts — server-side audio normalization: any supported payload →
 * raw PCM16, little-endian, 24 kHz, mono (what xAI Realtime accepts).
 *
 * Container detection, naming (extension/MIME/demuxer), hint handling, base64
 * validation and WAV parsing all live in `@iznite-sensory/audio-core` (audio.ts);
 * this module adds the Node-only part: planning and ffmpeg transcoding.
 *
 * Why: Middleman's Android recorder writes AAC-in-MP4 (or ADTS) into a file
 * named ".wav". Trusting the name produced garbage or hard rejections.
 *
 * ffmpeg resolution order: FFMPEG_BIN env → the `ffmpeg-static` npm binary
 * (bundled at install time, so it works on Render's native Node runtime,
 * which has no system ffmpeg) → `ffmpeg` on PATH.
 */
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  AUDIO_FORMATS,
  PCM_SAMPLE_RATE,
  extractPcm16Wav,
  isValidBase64,
  sniffContainer,
  type AudioContainer,
} from "@iznite-sensory/audio-core";

const execFileAsync = promisify(execFile);

export class AudioFormatError extends Error {
  constructor(
    message: string,
    readonly code:
      | "unsupported_audio"
      | "invalid_audio"
      | "decode_failed"
      | "decoder_unavailable",
  ) {
    super(message);
  }
}

/**
 * ffmpeg parses untrusted input. Never hand it our environment (XAI_API_KEY,
 * DATABASE_URL, BRIDGE_API_KEY, ...): a decoder memory-corruption bug would
 * otherwise read every secret from its own environ.
 */
const FFMPEG_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
};

let cachedFfmpeg: string | undefined;
/** Path of the ffmpeg binary to run. */
export function ffmpegPath(): string {
  if (process.env.FFMPEG_BIN) return process.env.FFMPEG_BIN;
  if (cachedFfmpeg) return cachedFfmpeg;
  try {
    const req = createRequire(import.meta.url);
    const p = req("ffmpeg-static") as string | null;
    if (p && fs.existsSync(p)) return (cachedFfmpeg = p);
  } catch {
    // fall through to PATH
  }
  return (cachedFfmpeg = "ffmpeg");
}

/** True when an ffmpeg binary can actually be executed. */
export async function ffmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync(ffmpegPath(), ["-version"], { timeout: 5_000, env: FFMPEG_ENV });
    return true;
  } catch {
    return false;
  }
}

/**
 * Transcode any ffmpeg-readable container to raw PCM16 24 kHz mono.
 * Temp files (not pipes) because Android MP4 puts the moov atom at the end,
 * which needs a seekable input.
 */
export async function transcodeToPcm16(
  input: Buffer,
  container: Compressed,
  maxSeconds = 10,
): Promise<Buffer> {
  const id = crypto.randomBytes(8).toString("hex");
  const inPath = path.join(os.tmpdir(), `aie-in-${id}`);
  const outPath = path.join(os.tmpdir(), `aie-out-${id}.pcm`);
  await fs.promises.writeFile(inPath, input, { mode: 0o600, flag: "wx" });
  try {
    await execFileAsync(
      ffmpegPath(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        "file",
        "-f",
        AUDIO_FORMATS[container].demuxer!,
        "-i",
        inPath,
        "-t",
        String(maxSeconds),
        "-vn",
        "-ar",
        String(PCM_SAMPLE_RATE),
        "-ac",
        "1",
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        outPath,
      ],
      { timeout: 15_000, maxBuffer: 1_048_576, env: FFMPEG_ENV },
    );
    const pcm = await fs.promises.readFile(outPath);
    if (!pcm.length)
      throw new AudioFormatError("Audio decoded to zero samples", "decode_failed");
    return pcm;
  } catch (err) {
    if (err instanceof AudioFormatError) throw err;
    const e = err as NodeJS.ErrnoException;
    if (e?.code === "ENOENT")
      throw new AudioFormatError(
        "Server cannot decode compressed audio (ffmpeg missing)",
        "decoder_unavailable",
      );
    throw new AudioFormatError(
      `Could not decode ${container} audio`,
      "decode_failed",
    );
  } finally {
    fs.promises.unlink(inPath).catch(() => {});
    fs.promises.unlink(outPath).catch(() => {});
  }
}

export type Compressed = Exclude<AudioContainer, "pcm">;

/** What to do with an audio payload. */
export type AudioPlan =
  /** Already PCM16 24 kHz mono (a WAV's header has been stripped). */
  | { kind: "pcm"; pcm: Buffer; container: "pcm" | "wav" }
  /** Needs ffmpeg: compressed container, or a WAV that is not PCM16/24k/mono. */
  | { kind: "transcode"; audio: Buffer; container: Compressed };

/** Decide, from the bytes alone, how to turn `buf` into PCM16 24 kHz mono. */
export function planAudio(buf: Buffer): AudioPlan {
  if (!buf.length) throw new AudioFormatError("Audio is empty", "invalid_audio");
  const container = sniffContainer(buf);
  if (container === "pcm") {
    if (buf.length % 2)
      throw new AudioFormatError(
        "Raw PCM16 audio must contain whole 16-bit samples",
        "invalid_audio",
      );
    return { kind: "pcm", pcm: buf, container };
  }
  if (container === "wav") {
    try {
      const pcm = Buffer.from(extractPcm16Wav(buf.toString("latin1")), "latin1");
      return { kind: "pcm", pcm, container };
    } catch {
      // Valid RIFF but not PCM16/24k/mono (or slightly damaged): let ffmpeg try.
    }
  }
  return { kind: "transcode", audio: buf, container };
}

/** Same as planAudio for a base64 string, with a length cap (for live frames). */
export function planAudioBase64(b64: string, maxChars: number): AudioPlan {
  if (!isValidBase64(b64, maxChars))
    throw new AudioFormatError("Invalid or oversized base64 audio", "invalid_audio");
  return planAudio(Buffer.from(b64, "base64"));
}

export interface NormalizedAudio {
  /** Raw PCM16 LE, 24 kHz, mono. */
  pcm: Buffer;
  /** What the bytes actually were. */
  container: AudioContainer;
  /** True when ffmpeg had to run. */
  transcoded: boolean;
}

/** Turn any supported audio payload into raw PCM16 24 kHz mono. */
export async function normalizeToPcm16(
  buf: Buffer,
  opts: { maxSeconds?: number } = {},
): Promise<NormalizedAudio> {
  const plan = planAudio(buf);
  if (plan.kind === "pcm")
    return { pcm: plan.pcm, container: plan.container, transcoded: false };
  const pcm = await transcodeToPcm16(plan.audio, plan.container, opts.maxSeconds);
  return { pcm, container: plan.container, transcoded: true };
}
