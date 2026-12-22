import type { AudioLevels } from "./types";

const INT16_SCALE = 32768;
const MIN_DBFS = -100;
const VU_FLOOR_DBFS = -60;

/**
 * Compute RMS, peak, dBFS, normalized VU [0, 1], and clipping indicator
 * for a mono PCM16 sample buffer.
 */
export function computeLevels(samples: Int16Array): AudioLevels {
  if (samples.length === 0) {
    return { rms: 0, peak: 0, dbfs: MIN_DBFS, vu: 0, clipping: false };
  }

  let sumSq = 0;
  let maxAbs = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const abs = s < 0 ? -s : s;
    if (abs > maxAbs) maxAbs = abs;
    const norm = s / INT16_SCALE;
    sumSq += norm * norm;
  }

  const rms = Math.sqrt(sumSq / samples.length);
  const peak = Math.min(1, maxAbs / INT16_SCALE);
  const dbfs =
    rms > 0 ? Math.max(MIN_DBFS, Math.min(0, 20 * Math.log10(rms))) : MIN_DBFS;
  const vu = Math.max(0, Math.min(1, (dbfs - VU_FLOOR_DBFS) / -VU_FLOOR_DBFS));
  const clipping = maxAbs >= 32767;

  return { rms, peak, dbfs, vu, clipping };
}

/**
 * Downmix interleaved multi-channel PCM16 samples to mono by averaging channels.
 */
export function downmixToMonoInt16(
  interleaved: Int16Array,
  channels: number,
): Int16Array {
  if (channels <= 1) return interleaved;
  const frameCount = Math.floor(interleaved.length / channels);
  const mono = new Int16Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    const base = i * channels;
    for (let c = 0; c < channels; c++) {
      sum += interleaved[base + c];
    }
    const avg = Math.round(sum / channels);
    mono[i] = avg < -32768 ? -32768 : avg > 32767 ? 32767 : avg;
  }
  return mono;
}

/**
 * Convert normalized float32 [-1, 1] samples to signed 16-bit PCM.
 */
export function float32ToInt16(float32: Float32Array): Int16Array {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32[i]));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

/**
 * Convert an Int16Array to a little-endian Uint8Array of its PCM bytes.
 */
export function int16ToLeBytes(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, samples[i], true);
  }
  return out;
}

/**
 * Read little-endian PCM16 bytes into an Int16Array.
 */
export function leBytesToInt16(bytes: Uint8Array): Int16Array {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Int16Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true);
  }
  return out;
}
