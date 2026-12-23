import {
  DEFAULT_CHANNELS,
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
} from "./types";
import { int16ToLeBytes } from "./levels";

/** Magic bytes "IZP1" (Iznite PCM v1). */
export const FRAME_MAGIC = new Uint8Array([0x49, 0x5a, 0x50, 0x31]);
export const FRAME_HEADER_BYTES = 16;
/** 4 seconds of mono PCM16 at 48 kHz = 384,000 bytes. */
export const MAX_FRAME_PCM_BYTES = 384_000;

export interface EncodePcmFrameInput {
  seq: number;
  sampleRate: number;
  channels?: number;
  flags?: number;
  pcmBytes?: Uint8Array;
  samples?: Int16Array;
}

export interface DecodedPcmFrame {
  seq: number;
  sampleRate: number;
  channels: 1;
  flags: number;
  pcmBytes: Uint8Array;
}

export type CaptureClientControlMessage =
  | {
      type: "capture.start";
      sessionId: string;
      sampleRate: number;
      channels: 1;
      encoding: "pcm_s16le";
    }
  | {
      type: "capture.stop";
    };

export type CaptureServerMessage =
  | {
      type: "capture.started";
      sessionId: string;
      captureId: string;
      /** AI agents and users currently hearing this capture. */
      listeners: number;
      sampleRate: number;
      channels: 1;
      encoding: "pcm_s16le";
    }
  | {
      type: "capture.ack";
      seq: number;
      receivedFrames: number;
      receivedBytes: number;
    }
  | {
      type: "capture.listeners";
      count: number;
    }
  | {
      type: "capture.finalized";
      sessionId: string;
      captureId: string;
      wavFileName: string;
      totalFrames: number;
      totalBytes: number;
      durationSeconds: number;
      sampleRate: number;
    }
  | {
      type: "capture.error";
      code: string;
      message: string;
    };

export class FrameValidationError extends Error {
  constructor(
    message: string,
    readonly code:
      | "invalid_magic"
      | "truncated_frame"
      | "invalid_sample_rate"
      | "invalid_channels"
      | "invalid_payload"
      | "frame_too_large",
  ) {
    super(message);
    this.name = "FrameValidationError";
  }
}

export function isValidSampleRate(rate: number): boolean {
  return Number.isInteger(rate) && rate >= MIN_SAMPLE_RATE && rate <= MAX_SAMPLE_RATE;
}

/**
 * Encode a raw PCM16 mono frame with a 16-byte little-endian IZP1 header
 * for binary WebSocket upload.
 */
export function encodePcmFrame(input: EncodePcmFrameInput): Uint8Array {
  const channels = input.channels ?? DEFAULT_CHANNELS;
  if (channels !== 1) {
    throw new FrameValidationError(`Only mono (1 channel) is supported, got ${channels}`, "invalid_channels");
  }
  if (!isValidSampleRate(input.sampleRate)) {
    throw new FrameValidationError(
      `Sample rate must be an integer in [${MIN_SAMPLE_RATE}, ${MAX_SAMPLE_RATE}], got ${input.sampleRate}`,
      "invalid_sample_rate",
    );
  }
  if (!Number.isInteger(input.seq) || input.seq < 0 || input.seq > 0xffffffff) {
    throw new RangeError(`Invalid frame seq: ${input.seq}`);
  }

  const pcmBytes =
    input.pcmBytes ?? (input.samples ? int16ToLeBytes(input.samples) : new Uint8Array(0));

  if (pcmBytes.byteLength === 0 || pcmBytes.byteLength % 2 !== 0) {
    throw new FrameValidationError(
      `PCM16 payload must be non-empty and even length, got ${pcmBytes.byteLength}`,
      "invalid_payload",
    );
  }
  if (pcmBytes.byteLength > MAX_FRAME_PCM_BYTES) {
    throw new FrameValidationError(
      `PCM16 payload exceeds max frame size (${MAX_FRAME_PCM_BYTES} bytes)`,
      "frame_too_large",
    );
  }

  const packet = new Uint8Array(FRAME_HEADER_BYTES + pcmBytes.byteLength);
  packet.set(FRAME_MAGIC, 0);
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  view.setUint32(4, input.seq >>> 0, true);
  view.setUint32(8, input.sampleRate >>> 0, true);
  view.setUint16(12, channels, true);
  view.setUint16(14, (input.flags ?? 0) & 0xffff, true);
  packet.set(pcmBytes, FRAME_HEADER_BYTES);
  return packet;
}

/**
 * Decode and validate a binary IZP1 WebSocket frame.
 */
export function decodePcmFrame(data: Uint8Array): DecodedPcmFrame {
  if (data.byteLength < FRAME_HEADER_BYTES) {
    throw new FrameValidationError(
      `Frame shorter than ${FRAME_HEADER_BYTES}-byte header`,
      "truncated_frame",
    );
  }

  for (let i = 0; i < 4; i++) {
    if (data[i] !== FRAME_MAGIC[i]) {
      throw new FrameValidationError("Invalid frame magic", "invalid_magic");
    }
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const seq = view.getUint32(4, true);
  const sampleRate = view.getUint32(8, true);
  const channels = view.getUint16(12, true);
  const flags = view.getUint16(14, true);

  if (!isValidSampleRate(sampleRate)) {
    throw new FrameValidationError(
      `Invalid sample rate: ${sampleRate}`,
      "invalid_sample_rate",
    );
  }
  if (channels !== 1) {
    throw new FrameValidationError(
      `Unsupported channel count: ${channels}`,
      "invalid_channels",
    );
  }

  const payloadLength = data.byteLength - FRAME_HEADER_BYTES;
  if (payloadLength === 0 || payloadLength % 2 !== 0) {
    throw new FrameValidationError(
      `Invalid PCM16 payload length: ${payloadLength}`,
      "invalid_payload",
    );
  }
  if (payloadLength > MAX_FRAME_PCM_BYTES) {
    throw new FrameValidationError(
      `Frame payload too large: ${payloadLength} bytes`,
      "frame_too_large",
    );
  }

  return {
    seq,
    sampleRate,
    channels: 1,
    flags,
    pcmBytes: data.subarray(FRAME_HEADER_BYTES),
  };
}
