import * as fs from "node:fs/promises";
import * as path from "node:path";
import { runFfmpeg } from "./ffmpeg";
import { estimateTempoFromWav } from "./tempo";
import type {
  AudioFeatures,
  DownsampleOptions,
  FeatureExtractionOptions,
  SpectrogramOptions,
  WavAnalysisResult,
} from "./types";

function parseDurationSeconds(stderr: string): number {
  const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return 0;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  return Number((hours * 3600 + minutes * 60 + seconds).toFixed(3));
}

function parseStreamMetadata(stderr: string): { sampleRate: number; channels: number } {
  const match = stderr.match(/Stream #0:0[^\n]*Audio:[^\n]*?(\d+)\s*Hz,\s*([^,\n]+)/);
  if (!match) return { sampleRate: 0, channels: 0 };
  const sampleRate = Number(match[1]) || 0;
  const layout = match[2].trim().toLowerCase();
  let channels = 1;
  if (layout.includes("stereo") || layout.startsWith("2")) {
    channels = 2;
  } else if (layout.includes("mono") || layout.startsWith("1")) {
    channels = 1;
  } else {
    const chMatch = layout.match(/(\d+)\s*channels?/);
    if (chMatch) channels = Number(chMatch[1]) || 1;
  }
  return { sampleRate, channels };
}

function parseNullableNumber(stderr: string, regex: RegExp): number | null {
  const match = stderr.match(regex);
  if (!match) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) ? val : null;
}

function parseSilenceDuration(stderr: string, totalDuration: number): number {
  let silenceSec = 0;
  let lastStart: number | null = null;

  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/);
    if (startMatch) {
      lastStart = Math.max(0, Number(startMatch[1]));
    }
    const durMatch = line.match(/silence_duration:\s*(\d+(?:\.\d+)?)/);
    if (durMatch) {
      silenceSec += Number(durMatch[1]);
      lastStart = null;
    }
  }

  // If the file ended while still inside a silent span without a silence_end line
  if (lastStart !== null && totalDuration > lastStart) {
    silenceSec += totalDuration - lastStart;
  }

  return silenceSec;
}

/**
 * Extract acoustic features from a WAV file using ffmpeg (ebur128, volumedetect,
 * silencedetect) plus a lightweight PCM16 onset/tempo heuristic.
 */
export async function extractAudioFeatures(
  wavPath: string,
  options: FeatureExtractionOptions = {},
): Promise<AudioFeatures> {
  await fs.access(wavPath);

  const silenceNoiseDb = options.silenceNoiseDb ?? -40;
  const silenceMinDurationSec = options.silenceMinDurationSec ?? 0.3;
  const timeoutMs = options.timeoutMs ?? 30_000;

  const filterGraph = [
    "[0:a]asplit=3[a1][a2][a3]",
    "[a1]ebur128=framelog=quiet[o1]",
    "[a2]volumedetect[o2]",
    `[a3]silencedetect=noise=${silenceNoiseDb}dB:d=${silenceMinDurationSec}[o3]`,
  ].join(";");

  const { stderr } = await runFfmpeg(
    [
      "-hide_banner",
      "-nostats",
      "-i",
      wavPath,
      "-filter_complex",
      filterGraph,
      "-map",
      "[o1]",
      "-map",
      "[o2]",
      "-map",
      "[o3]",
      "-f",
      "null",
      "-",
    ],
    timeoutMs,
  );

  const durationSeconds = parseDurationSeconds(stderr);
  const { sampleRate, channels } = parseStreamMetadata(stderr);
  const rmsDb = parseNullableNumber(stderr, /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
  const peakDb = parseNullableNumber(stderr, /max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
  const integratedLufs = parseNullableNumber(
    stderr,
    /Integrated loudness:[\s\S]*?I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/,
  );
  const loudnessRangeLu = parseNullableNumber(
    stderr,
    /Loudness range:[\s\S]*?LRA:\s*(-?\d+(?:\.\d+)?)\s*LU/,
  );

  const silenceSec = parseSilenceDuration(stderr, durationSeconds);
  const silenceRatio =
    durationSeconds > 0
      ? Number(Math.min(1, Math.max(0, silenceSec / durationSeconds)).toFixed(3))
      : 0;

  const tempo = await estimateTempoFromWav(wavPath);

  return {
    durationSeconds,
    sampleRate,
    channels,
    rmsDb,
    peakDb,
    integratedLufs,
    loudnessRangeLu,
    silenceRatio,
    onsetRatePerSec: tempo.onsetRatePerSec,
    estimatedBpm: tempo.estimatedBpm,
  };
}

/**
 * Render a spectrogram PNG from a WAV file using ffmpeg's showspectrumpic filter.
 */
export async function generateSpectrogram(
  wavPath: string,
  outputPngPath: string,
  options: SpectrogramOptions = {},
): Promise<string> {
  await fs.access(wavPath);
  await fs.mkdir(path.dirname(outputPngPath), { recursive: true });

  const width = options.width ?? 1024;
  const height = options.height ?? 512;
  const color = options.color ?? "magma";
  const timeoutMs = options.timeoutMs ?? 30_000;

  await runFfmpeg(
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      wavPath,
      "-lavfi",
      `showspectrumpic=s=${width}x${height}:mode=combined:color=${color}:legend=1`,
      "-frames:v",
      "1",
      outputPngPath,
    ],
    timeoutMs,
  );

  return outputPngPath;
}

/**
 * Downsample a WAV file to a compact mono PCM16 WAV (default 16 kHz, capped
 * duration) suitable for inline base64 upload to Gemini.
 */
export async function downsampleWavForGemini(
  wavPath: string,
  outputWavPath: string,
  options: DownsampleOptions = {},
): Promise<string> {
  await fs.access(wavPath);
  await fs.mkdir(path.dirname(outputWavPath), { recursive: true });

  const sampleRate = options.sampleRate ?? 16_000;
  const channels = options.channels ?? 1;
  const maxSeconds = options.maxSeconds ?? 120;
  const timeoutMs = options.timeoutMs ?? 30_000;

  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    wavPath,
  ];
  if (maxSeconds > 0) {
    args.push("-t", String(maxSeconds));
  }
  args.push(
    "-ar",
    String(sampleRate),
    "-ac",
    String(channels),
    "-c:a",
    "pcm_s16le",
    outputWavPath,
  );

  await runFfmpeg(args, timeoutMs);
  return outputWavPath;
}

/**
 * Convenience helper: extract features and generate a spectrogram PNG in parallel.
 */
export async function analyzeWavFile(
  wavPath: string,
  spectrogramPath: string,
  options?: {
    features?: FeatureExtractionOptions;
    spectrogram?: SpectrogramOptions;
  },
): Promise<WavAnalysisResult> {
  const [features, outPath] = await Promise.all([
    extractAudioFeatures(wavPath, options?.features),
    generateSpectrogram(wavPath, spectrogramPath, options?.spectrogram),
  ]);
  return { features, spectrogramPath: outPath };
}
