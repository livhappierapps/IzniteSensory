import * as fs from "node:fs/promises";

export interface TempoEstimate {
  onsetRatePerSec: number | null;
  estimatedBpm: number | null;
}

interface ParsedPcm16Wav {
  sampleRate: number;
  channels: number;
  samples: Int16Array;
}

/**
 * Parse a standard PCM16 RIFF/WAVE file into mono Int16 samples.
 * Returns null if the file is not uncompressed 16-bit PCM WAV.
 */
export function parsePcm16WavBuffer(buf: Buffer): ParsedPcm16Wav | null {
  if (buf.length < 44) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }

  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkDataStart = offset + 8;

    if (chunkId === "fmt " && chunkSize >= 16 && chunkDataStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(chunkDataStart);
      channels = buf.readUInt16LE(chunkDataStart + 2);
      sampleRate = buf.readUInt32LE(chunkDataStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkDataStart + 14);
    } else if (chunkId === "data") {
      dataStart = chunkDataStart;
      dataSize = Math.min(chunkSize, buf.length - chunkDataStart);
      break;
    }

    offset = chunkDataStart + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || channels < 1 || sampleRate <= 0 || dataStart < 0) {
    return null;
  }

  const totalFrames = Math.floor(dataSize / (2 * channels));
  if (totalFrames <= 0) return null;

  const mono = new Int16Array(totalFrames);
  for (let i = 0; i < totalFrames; i++) {
    let sum = 0;
    const frameByte = dataStart + i * 2 * channels;
    for (let ch = 0; ch < channels; ch++) {
      sum += buf.readInt16LE(frameByte + ch * 2);
    }
    mono[i] = Math.round(sum / channels);
  }

  return { sampleRate, channels, samples: mono };
}

/**
 * Cheap onset-rate and rough BPM estimator on a PCM16 WAV file.
 * Computes 20 ms frame energy, positive spectral-flux-like energy differences,
 * peak onsets, and normalized autocorrelation over 60-180 BPM.
 */
export async function estimateTempoFromWav(wavPath: string): Promise<TempoEstimate> {
  try {
    const stat = await fs.stat(wavPath);
    // Avoid reading huge files into memory for a rough heuristic
    if (stat.size > 32 * 1024 * 1024) {
      return { onsetRatePerSec: null, estimatedBpm: null };
    }
    const buf = await fs.readFile(wavPath);
    const parsed = parsePcm16WavBuffer(buf);
    if (!parsed) return { onsetRatePerSec: null, estimatedBpm: null };

    const { sampleRate, samples } = parsed;
    const durationSec = samples.length / sampleRate;
    if (durationSec < 1.0) {
      return { onsetRatePerSec: 0, estimatedBpm: null };
    }

    const hopSamples = Math.max(1, Math.round(sampleRate * 0.02)); // 50 Hz envelope
    const frameCount = Math.floor(samples.length / hopSamples);
    if (frameCount < 10) return { onsetRatePerSec: 0, estimatedBpm: null };

    const env = new Float64Array(frameCount);
    let maxEnergy = 0;
    for (let f = 0; f < frameCount; f++) {
      let sumSq = 0;
      const start = f * hopSamples;
      for (let i = 0; i < hopSamples; i++) {
        const s = samples[start + i] / 32768;
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / hopSamples);
      env[f] = rms;
      if (rms > maxEnergy) maxEnergy = rms;
    }

    // Essentially silent
    if (maxEnergy < 0.005) {
      return { onsetRatePerSec: 0, estimatedBpm: null };
    }

    // Positive first difference (onset strength function)
    const flux = new Float64Array(frameCount);
    let fluxSum = 0;
    for (let f = 1; f < frameCount; f++) {
      const diff = env[f] - env[f - 1];
      if (diff > 0) {
        flux[f] = diff;
        fluxSum += diff;
      }
    }

    const meanFlux = fluxSum / frameCount;
    const threshold = Math.max(meanFlux * 1.8, maxEnergy * 0.08);
    const minPeakGapFrames = 5; // 100 ms refractory period
    let lastPeak = -minPeakGapFrames;
    let onsets = 0;

    for (let f = 1; f < frameCount - 1; f++) {
      if (
        flux[f] >= threshold &&
        flux[f] >= flux[f - 1] &&
        flux[f] > flux[f + 1] &&
        f - lastPeak >= minPeakGapFrames
      ) {
        onsets++;
        lastPeak = f;
      }
    }

    const onsetRatePerSec = Number((onsets / durationSec).toFixed(2));

    // Autocorrelation over 60-180 BPM (envelope rate = 50 Hz)
    const envRate = sampleRate / hopSamples;
    const minLag = Math.max(1, Math.floor((envRate * 60) / 180));
    const maxLag = Math.min(Math.floor(frameCount / 2), Math.ceil((envRate * 60) / 60));

    if (onsets < 3 || maxLag <= minLag) {
      return { onsetRatePerSec, estimatedBpm: null };
    }

    let zeroLag = 0;
    for (let f = 0; f < frameCount; f++) zeroLag += flux[f] * flux[f];
    if (zeroLag <= 1e-12) {
      return { onsetRatePerSec, estimatedBpm: null };
    }

    let bestLag = -1;
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let corr = 0;
      for (let f = 0; f < frameCount - lag; f++) {
        corr += flux[f] * flux[f + lag];
      }
      const norm = corr / zeroLag;
      if (norm > bestCorr) {
        bestCorr = norm;
        bestLag = lag;
      }
    }

    // Require clear periodicity before reporting a BPM
    const estimatedBpm =
      bestLag > 0 && bestCorr >= 0.15
        ? Math.round((envRate * 60) / bestLag)
        : null;

    return { onsetRatePerSec, estimatedBpm };
  } catch {
    return { onsetRatePerSec: null, estimatedBpm: null };
  }
}
