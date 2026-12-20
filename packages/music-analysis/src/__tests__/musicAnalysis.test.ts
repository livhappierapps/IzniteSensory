import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  analyzeWavFile,
  downsampleWavForGemini,
  extractAudioFeatures,
  generateSpectrogram,
  parsePcm16WavBuffer,
} from "../index";

function createPcm16Wav(
  sampleRate: number,
  durationSeconds: number,
  sampleFn: (index: number, t: number) => number,
): Buffer {
  const numSamples = Math.round(sampleRate * durationSeconds);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const clamped = Math.max(-1, Math.min(1, sampleFn(i, t)));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }

  return buf;
}

describe("@iznite-sensory/music-analysis", () => {
  let tmpDir: string;
  let toneWav: string;
  let pulseWav: string;
  let silenceWav: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "iznite-music-analysis-test-"));
    toneWav = path.join(tmpDir, "tone-440hz.wav");
    pulseWav = path.join(tmpDir, "pulse-120bpm.wav");
    silenceWav = path.join(tmpDir, "silence.wav");

    // 3 s steady 440 Hz sine wave at 24 kHz
    const toneBuf = createPcm16Wav(24_000, 3, (_i, t) => 0.4 * Math.sin(2 * Math.PI * 440 * t));
    // 4 s 120 BPM pulsed tone (2 beats per second, 80 ms decay per beat)
    const pulseBuf = createPcm16Wav(24_000, 4, (_i, t) => {
      const beatPos = t % 0.5;
      const env = beatPos < 0.08 ? Math.exp(-beatPos * 25) : 0;
      return 0.6 * env * Math.sin(2 * Math.PI * 220 * t);
    });
    // 2 s pure digital silence
    const silenceBuf = createPcm16Wav(24_000, 2, () => 0);

    await Promise.all([
      fs.writeFile(toneWav, toneBuf),
      fs.writeFile(pulseWav, pulseBuf),
      fs.writeFile(silenceWav, silenceBuf),
    ]);
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("extracts duration, sample rate, loudness, and low silence ratio from a test tone", async () => {
    const features = await extractAudioFeatures(toneWav);

    expect(features.durationSeconds).toBeCloseTo(3, 1);
    expect(features.sampleRate).toBe(24_000);
    expect(features.channels).toBe(1);
    expect(features.rmsDb).not.toBeNull();
    expect(features.peakDb).not.toBeNull();
    expect(features.rmsDb!).toBeGreaterThan(-20);
    expect(features.rmsDb!).toBeLessThan(-5);
    expect(features.integratedLufs).not.toBeNull();
    expect(features.silenceRatio).toBeLessThan(0.1);
  });

  it("detects near-complete silence on a silent clip", async () => {
    const features = await extractAudioFeatures(silenceWav);

    expect(features.durationSeconds).toBeCloseTo(2, 1);
    expect(features.sampleRate).toBe(24_000);
    expect(features.silenceRatio).toBeGreaterThanOrEqual(0.95);
    expect(features.estimatedBpm).toBeNull();
  });

  it("estimates onsets and rough tempo on a rhythmic pulsed tone", async () => {
    const features = await extractAudioFeatures(pulseWav);

    expect(features.onsetRatePerSec).not.toBeNull();
    expect(features.onsetRatePerSec!).toBeGreaterThan(1.0);
    expect(features.estimatedBpm).not.toBeNull();
    // 120 BPM (allow harmonic tolerance around 120 BPM)
    expect(features.estimatedBpm!).toBeGreaterThanOrEqual(110);
    expect(features.estimatedBpm!).toBeLessThanOrEqual(130);
  });

  it("generates a valid PNG spectrogram", async () => {
    const pngPath = path.join(tmpDir, "tone.spectrogram.png");
    const resultPath = await generateSpectrogram(toneWav, pngPath, { width: 512, height: 256 });

    expect(resultPath).toBe(pngPath);
    const pngBytes = await fs.readFile(pngPath);
    // PNG magic signature: 89 50 4E 47 0D 0A 1A 0A
    expect(pngBytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(pngBytes.length).toBeGreaterThan(1000);
  });

  it("downsamples a WAV to 16 kHz mono for Gemini", async () => {
    const outWav = path.join(tmpDir, "tone-16k.wav");
    await downsampleWavForGemini(toneWav, outWav, { sampleRate: 16_000, maxSeconds: 2 });

    const buf = await fs.readFile(outWav);
    const parsed = parsePcm16WavBuffer(buf);
    expect(parsed).not.toBeNull();
    expect(parsed!.sampleRate).toBe(16_000);
    expect(parsed!.channels).toBe(1);
    expect(parsed!.samples.length / parsed!.sampleRate).toBeCloseTo(2, 1);
  });

  it("runs combined analysis via analyzeWavFile", async () => {
    const pngPath = path.join(tmpDir, "combined.spectrogram.png");
    const res = await analyzeWavFile(toneWav, pngPath);

    expect(res.features.sampleRate).toBe(24_000);
    expect(res.spectrogramPath).toBe(pngPath);
    const stat = await fs.stat(pngPath);
    expect(stat.size).toBeGreaterThan(1000);
  });
});
