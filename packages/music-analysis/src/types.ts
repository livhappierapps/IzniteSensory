export interface AudioFeatures {
  durationSeconds: number;
  sampleRate: number;
  channels: number;
  /** Mean volume (RMS) in dBFS from ffmpeg volumedetect, or null if unavailable. */
  rmsDb: number | null;
  /** Peak volume in dBFS from ffmpeg volumedetect, or null if unavailable. */
  peakDb: number | null;
  /** EBU R128 integrated loudness in LUFS, or null if unavailable (e.g. very short/silent clip). */
  integratedLufs: number | null;
  /** EBU R128 loudness range in LU, or null if unavailable. */
  loudnessRangeLu: number | null;
  /** Fraction of clip duration detected as silence (0..1). */
  silenceRatio: number;
  /** Rough onset rate (energy peaks per second) estimated from PCM16 envelope, or null. */
  onsetRatePerSec: number | null;
  /** Rough tempo estimate in BPM (60-180) when periodic energy is detected, otherwise null. */
  estimatedBpm: number | null;
}

export interface FeatureExtractionOptions {
  /** Noise floor in dB for silencedetect. Default: -40. */
  silenceNoiseDb?: number;
  /** Minimum silence duration in seconds for silencedetect. Default: 0.3. */
  silenceMinDurationSec?: number;
  /** Subprocess timeout in milliseconds. Default: 30000. */
  timeoutMs?: number;
}

export interface SpectrogramOptions {
  /** Image width in pixels. Default: 1024. */
  width?: number;
  /** Image height in pixels. Default: 512. */
  height?: number;
  /** ffmpeg showspectrumpic color scheme. Default: "magma". */
  color?: string;
  /** Subprocess timeout in milliseconds. Default: 30000. */
  timeoutMs?: number;
}

export interface DownsampleOptions {
  /** Target sample rate in Hz. Default: 16000. */
  sampleRate?: number;
  /** Target channel count. Default: 1 (mono). */
  channels?: number;
  /** Optional maximum duration in seconds to retain. Default: 120. */
  maxSeconds?: number;
  /** Subprocess timeout in milliseconds. Default: 30000. */
  timeoutMs?: number;
}

export interface WavAnalysisResult {
  features: AudioFeatures;
  spectrogramPath: string;
}
