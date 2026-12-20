import {
  DEFAULT_SAMPLE_RATE,
  type AudioLevels,
  type CaptureControllerOptions,
  type CaptureState,
  type PcmFrame,
  type PermissionState,
  type RawBufferInput,
} from "./types";
import {
  computeLevels,
  downmixToMonoInt16,
  float32ToInt16,
  int16ToLeBytes,
  leBytesToInt16,
} from "./levels";
import { PcmRingBuffer } from "./ringBuffer";
import { encodeWav } from "./wav";

const DEFAULT_RING_BUFFER_SECONDS = 30;

/**
 * Reusable raw PCM16 capture controller.
 * Manages lifecycle state, microphone permissions, mono PCM16 normalization,
 * ring buffering, live VU/dBFS metering, frame callbacks, and WAV export.
 */
export class CaptureController {
  private _state: CaptureState = "idle";
  private _permission: PermissionState = "undetermined";
  private _sampleRate: number;
  private _seq = 0;
  private _lastLevels: AudioLevels = {
    rms: 0,
    peak: 0,
    dbfs: -100,
    vu: 0,
    clipping: false,
  };
  private readonly ringBuffer: PcmRingBuffer;
  private readonly options: CaptureControllerOptions;
  private readonly frameListeners = new Set<(frame: PcmFrame) => void>();
  private readonly levelListeners = new Set<(levels: AudioLevels) => void>();

  constructor(options: CaptureControllerOptions = {}) {
    this.options = options;
    this._sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    const seconds = options.ringBufferSeconds ?? DEFAULT_RING_BUFFER_SECONDS;
    this.ringBuffer = new PcmRingBuffer(Math.max(1, Math.round(this._sampleRate * seconds)));
    if (options.onFrame) this.frameListeners.add(options.onFrame);
    if (options.onLevels) this.levelListeners.add(options.onLevels);
  }

  get state(): CaptureState {
    return this._state;
  }

  get permission(): PermissionState {
    return this._permission;
  }

  get sampleRate(): number {
    return this._sampleRate;
  }

  get totalFrames(): number {
    return this._seq;
  }

  get lastLevels(): AudioLevels {
    return this._lastLevels;
  }

  get bufferedSamples(): number {
    return this.ringBuffer.length;
  }

  get bufferedSeconds(): number {
    return this._sampleRate > 0 ? this.ringBuffer.length / this._sampleRate : 0;
  }

  onFrame(listener: (frame: PcmFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onLevels(listener: (levels: AudioLevels) => void): () => void {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  }

  private setState(next: CaptureState, error?: Error): void {
    this._state = next;
    this.options.onStateChange?.(next, error);
  }

  async ensurePermission(): Promise<PermissionState> {
    if (!this.options.permissions) {
      this._permission = "granted";
      return this._permission;
    }
    const current = await this.options.permissions.getPermission();
    if (current === "granted") {
      this._permission = "granted";
      return this._permission;
    }
    const requested = await this.options.permissions.requestPermission();
    this._permission = requested;
    return this._permission;
  }

  async start(): Promise<void> {
    if (this._state === "capturing" || this._state === "starting") return;
    this.setState("starting");
    try {
      const perm = await this.ensurePermission();
      if (perm !== "granted") {
        const err = new Error("Microphone permission was not granted");
        this.setState("error", err);
        throw err;
      }
      this._seq = 0;
      this.ringBuffer.clear();
      await this.options.source?.start();
      this.setState("capturing");
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (this._state !== "error") this.setState("error", error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this._state === "idle" || this._state === "stopping") return;
    this.setState("stopping");
    try {
      await this.options.source?.stop();
    } finally {
      this.setState("idle");
    }
  }

  /**
   * Ingest a raw audio buffer from the platform stream (e.g. expo-audio useAudioStream),
   * normalize to mono PCM16, update the ring buffer and levels, and emit a PcmFrame.
   */
  pushBuffer(input: RawBufferInput): PcmFrame {
    const channels = Math.max(1, Math.floor(input.channels ?? 1));
    const encoding = input.encoding ?? "int16";
    if (input.sampleRate > 0) {
      this._sampleRate = Math.round(input.sampleRate);
    }

    let rawInt16: Int16Array;
    if (input.data instanceof Int16Array) {
      rawInt16 = input.data;
    } else if (input.data instanceof Float32Array) {
      rawInt16 = float32ToInt16(input.data);
    } else if (input.data instanceof Uint8Array) {
      rawInt16 =
        encoding === "float32"
          ? float32ToInt16(
              new Float32Array(
                input.data.buffer,
                input.data.byteOffset,
                Math.floor(input.data.byteLength / 4),
              ),
            )
          : leBytesToInt16(input.data);
    } else {
      rawInt16 =
        encoding === "float32"
          ? float32ToInt16(new Float32Array(input.data))
          : leBytesToInt16(new Uint8Array(input.data));
    }

    const mono = downmixToMonoInt16(rawInt16, channels);
    const pcmBytes = int16ToLeBytes(mono);
    const levels = computeLevels(mono);
    this._lastLevels = levels;
    this.ringBuffer.write(mono);

    const frame: PcmFrame = {
      seq: this._seq++,
      timestampMs: input.timestampMs ?? Date.now(),
      sampleRate: this._sampleRate,
      channels: 1,
      samples: mono,
      pcmBytes,
      levels,
    };

    for (const listener of this.levelListeners) listener(levels);
    for (const listener of this.frameListeners) listener(frame);

    return frame;
  }

  /** Read up to maxSamples of the most recent mono PCM16 samples from the ring buffer. */
  readRecentPcm(maxSamples?: number): Int16Array {
    return this.ringBuffer.readRecent(maxSamples);
  }

  /** Export the currently buffered mono PCM16 audio as a valid WAV file. */
  exportWav(maxSamples?: number): Uint8Array {
    const samples = this.ringBuffer.readRecent(maxSamples);
    return encodeWav(samples, this._sampleRate, 1);
  }

  clearBuffer(): void {
    this.ringBuffer.clear();
  }
}
