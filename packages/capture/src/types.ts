export const DEFAULT_SAMPLE_RATE = 24000;
export const DEFAULT_CHANNELS = 1;
export const BITS_PER_SAMPLE = 16;
export const BYTES_PER_SAMPLE = 2;
export const MIN_SAMPLE_RATE = 8000;
export const MAX_SAMPLE_RATE = 48000;

export type PcmEncoding = "int16" | "float32";

export type CaptureState = "idle" | "starting" | "capturing" | "stopping" | "error";

export type PermissionState = "undetermined" | "granted" | "denied";

export interface AudioLevels {
  /** Root-mean-square amplitude in [0, 1]. */
  rms: number;
  /** Peak absolute amplitude in [0, 1]. */
  peak: number;
  /** RMS level in dBFS, clamped to [-100, 0]. */
  dbfs: number;
  /** Normalized VU meter value in [0, 1] (maps -60..0 dBFS). */
  vu: number;
  /** True when peak amplitude reaches full scale (>= 0.999). */
  clipping: boolean;
}

export interface PcmFrame {
  seq: number;
  timestampMs: number;
  sampleRate: number;
  channels: 1;
  samples: Int16Array;
  pcmBytes: Uint8Array;
  levels: AudioLevels;
}

export interface RawBufferInput {
  data: ArrayBuffer | Uint8Array | Int16Array | Float32Array;
  sampleRate: number;
  channels?: number;
  encoding?: PcmEncoding;
  timestampMs?: number;
}

export interface CapturePermissionsAdapter {
  getPermission(): Promise<PermissionState>;
  requestPermission(): Promise<PermissionState>;
}

export interface CaptureSourceAdapter {
  start(): Promise<void>;
  stop(): Promise<void> | void;
}

export interface CaptureControllerOptions {
  /** Target sample rate in Hz. Default: 24000 (matches services/engine). */
  sampleRate?: number;
  /** Ring buffer duration in seconds. Default: 30. */
  ringBufferSeconds?: number;
  permissions?: CapturePermissionsAdapter;
  source?: CaptureSourceAdapter;
  onFrame?: (frame: PcmFrame) => void;
  onLevels?: (levels: AudioLevels) => void;
  onStateChange?: (state: CaptureState, error?: Error) => void;
}
