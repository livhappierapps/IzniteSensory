import {
  BITS_PER_SAMPLE,
  DEFAULT_CHANNELS,
  DEFAULT_SAMPLE_RATE,
} from "./types";
import { int16ToLeBytes } from "./levels";

export const WAV_HEADER_BYTES = 44;

export interface ParsedWavHeader {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataByteLength: number;
  riffChunkSize: number;
}

/**
 * Build a standard 44-byte RIFF/WAVE header for PCM16 little-endian audio.
 */
export function encodeWavHeader(
  pcmByteLength: number,
  sampleRate = DEFAULT_SAMPLE_RATE,
  channels = DEFAULT_CHANNELS,
  bitsPerSample = BITS_PER_SAMPLE,
): Uint8Array {
  if (!Number.isInteger(pcmByteLength) || pcmByteLength < 0) {
    throw new RangeError(`Invalid pcmByteLength: ${pcmByteLength}`);
  }
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new RangeError(`Invalid sampleRate: ${sampleRate}`);
  }
  if (!Number.isInteger(channels) || channels <= 0) {
    throw new RangeError(`Invalid channels: ${channels}`);
  }

  const header = new Uint8Array(WAV_HEADER_BYTES);
  const view = new DataView(header.buffer);
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;

  // "RIFF"
  header[0] = 0x52;
  header[1] = 0x49;
  header[2] = 0x46;
  header[3] = 0x46;
  view.setUint32(4, 36 + pcmByteLength, true);

  // "WAVE"
  header[8] = 0x57;
  header[9] = 0x41;
  header[10] = 0x56;
  header[11] = 0x45;

  // "fmt "
  header[12] = 0x66;
  header[13] = 0x6d;
  header[14] = 0x74;
  header[15] = 0x20;
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  // "data"
  header[36] = 0x64;
  header[37] = 0x61;
  header[38] = 0x74;
  header[39] = 0x61;
  view.setUint32(40, pcmByteLength, true);

  return header;
}

/**
 * Wrap mono/multi-channel PCM16 samples or raw little-endian PCM bytes in a WAV file.
 */
export function encodeWav(
  input: Int16Array | Uint8Array,
  sampleRate = DEFAULT_SAMPLE_RATE,
  channels = DEFAULT_CHANNELS,
): Uint8Array {
  const pcmBytes = input instanceof Int16Array ? int16ToLeBytes(input) : input;
  const header = encodeWavHeader(pcmBytes.byteLength, sampleRate, channels, BITS_PER_SAMPLE);
  const out = new Uint8Array(WAV_HEADER_BYTES + pcmBytes.byteLength);
  out.set(header, 0);
  out.set(pcmBytes, WAV_HEADER_BYTES);
  return out;
}

/**
 * Parse and validate a standard 44-byte RIFF/WAVE PCM header.
 */
export function parseWavHeader(bytes: Uint8Array): ParsedWavHeader {
  if (bytes.byteLength < WAV_HEADER_BYTES) {
    throw new Error(`WAV buffer too short: ${bytes.byteLength} bytes`);
  }
  const tag = (o: number) =>
    String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE" || tag(12) !== "fmt " || tag(36) !== "data") {
    throw new Error("Invalid WAV header magic");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const audioFormat = view.getUint16(20, true);
  if (audioFormat !== 1) {
    throw new Error(`Unsupported WAV audio format: ${audioFormat}`);
  }
  return {
    riffChunkSize: view.getUint32(4, true),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    bitsPerSample: view.getUint16(34, true),
    dataByteLength: view.getUint32(40, true),
  };
}
