import { describe, expect, it, vi } from "vitest";
import {
  CaptureController,
  DEFAULT_SAMPLE_RATE,
  FRAME_HEADER_BYTES,
  FrameValidationError,
  PcmRingBuffer,
  WAV_HEADER_BYTES,
  computeLevels,
  decodePcmFrame,
  downmixToMonoInt16,
  encodePcmFrame,
  encodeWav,
  float32ToInt16,
  int16ToLeBytes,
  leBytesToInt16,
  parseWavHeader,
} from "./index";

describe("PcmRingBuffer", () => {
  it("writes and reads chronological samples within capacity", () => {
    const rb = new PcmRingBuffer(8);
    rb.write(new Int16Array([1, 2, 3]));
    rb.write(new Int16Array([4, 5]));
    expect(rb.length).toBe(5);
    expect(rb.droppedSamples).toBe(0);
    expect(Array.from(rb.readRecent())).toEqual([1, 2, 3, 4, 5]);
    expect(Array.from(rb.readRecent(3))).toEqual([3, 4, 5]);
  });

  it("wraps around and tracks dropped samples on overflow", () => {
    const rb = new PcmRingBuffer(5);
    rb.write(new Int16Array([10, 20, 30, 40]));
    rb.write(new Int16Array([50, 60, 70]));
    expect(rb.length).toBe(5);
    expect(rb.totalWritten).toBe(7);
    expect(rb.droppedSamples).toBe(2);
    expect(Array.from(rb.readRecent())).toEqual([30, 40, 50, 60, 70]);
  });

  it("handles a single write larger than capacity", () => {
    const rb = new PcmRingBuffer(4);
    rb.write(new Int16Array([1, 2]));
    rb.write(new Int16Array([3, 4, 5, 6, 7, 8]));
    expect(rb.length).toBe(4);
    expect(rb.droppedSamples).toBe(4);
    expect(Array.from(rb.readRecent())).toEqual([5, 6, 7, 8]);
  });

  it("drains and clears correctly", () => {
    const rb = new PcmRingBuffer(4);
    rb.write(new Int16Array([9, 8, 7]));
    expect(Array.from(rb.drain())).toEqual([9, 8, 7]);
    expect(rb.length).toBe(0);
    expect(Array.from(rb.readRecent())).toEqual([]);
  });
});

describe("WAV writer", () => {
  it("writes a valid 44-byte RIFF/WAVE PCM16 header and payload", () => {
    const samples = new Int16Array([0, 1000, -1000, 32767, -32768]);
    const wav = encodeWav(samples, 24000, 1);

    expect(wav.byteLength).toBe(WAV_HEADER_BYTES + samples.length * 2);
    const header = parseWavHeader(wav);
    expect(header.sampleRate).toBe(24000);
    expect(header.channels).toBe(1);
    expect(header.bitsPerSample).toBe(16);
    expect(header.dataByteLength).toBe(samples.length * 2);
    expect(header.riffChunkSize).toBe(36 + samples.length * 2);

    const decoded = leBytesToInt16(wav.subarray(WAV_HEADER_BYTES));
    expect(Array.from(decoded)).toEqual(Array.from(samples));
  });

  it("handles empty PCM payloads", () => {
    const wav = encodeWav(new Int16Array(0), 16000, 1);
    expect(wav.byteLength).toBe(WAV_HEADER_BYTES);
    const header = parseWavHeader(wav);
    expect(header.sampleRate).toBe(16000);
    expect(header.dataByteLength).toBe(0);
  });
});

describe("IZP1 binary framing", () => {
  it("round-trips a PCM16 frame cleanly", () => {
    const samples = new Int16Array([123, -456, 7890, -12345]);
    const encoded = encodePcmFrame({
      seq: 42,
      sampleRate: DEFAULT_SAMPLE_RATE,
      channels: 1,
      samples,
    });

    expect(encoded.byteLength).toBe(FRAME_HEADER_BYTES + samples.length * 2);
    const decoded = decodePcmFrame(encoded);
    expect(decoded.seq).toBe(42);
    expect(decoded.sampleRate).toBe(DEFAULT_SAMPLE_RATE);
    expect(decoded.channels).toBe(1);
    expect(Array.from(leBytesToInt16(decoded.pcmBytes))).toEqual(Array.from(samples));
  });

  it("rejects malformed magic, odd payload, invalid sample rate, and multi-channel", () => {
    const valid = encodePcmFrame({
      seq: 0,
      sampleRate: 24000,
      pcmBytes: int16ToLeBytes(new Int16Array([1, 2])),
    });

    const badMagic = new Uint8Array(valid);
    badMagic[0] = 0x00;
    expect(() => decodePcmFrame(badMagic)).toThrow(FrameValidationError);

    const oddPayload = new Uint8Array(FRAME_HEADER_BYTES + 3);
    oddPayload.set(valid.subarray(0, FRAME_HEADER_BYTES), 0);
    expect(() => decodePcmFrame(oddPayload)).toThrow(FrameValidationError);

    expect(() =>
      encodePcmFrame({ seq: 0, sampleRate: 100, samples: new Int16Array([1]) }),
    ).toThrow(FrameValidationError);

    expect(() =>
      encodePcmFrame({ seq: 0, sampleRate: 24000, channels: 2, samples: new Int16Array([1]) }),
    ).toThrow(FrameValidationError);
  });
});

describe("levels and normalization", () => {
  it("computes silence and full-scale levels accurately", () => {
    const silence = computeLevels(new Int16Array(100));
    expect(silence.rms).toBe(0);
    expect(silence.vu).toBe(0);
    expect(silence.clipping).toBe(false);

    const hot = computeLevels(new Int16Array([32767, -32768, 32767, -32768]));
    expect(hot.clipping).toBe(true);
    expect(hot.vu).toBeGreaterThan(0.95);
  });

  it("downmixes stereo to mono and converts float32 to int16", () => {
    const mono = downmixToMonoInt16(new Int16Array([1000, 3000, -2000, 0]), 2);
    expect(Array.from(mono)).toEqual([2000, -1000]);

    const converted = float32ToInt16(new Float32Array([-1, 0, 1]));
    expect(Array.from(converted)).toEqual([-32768, 0, 32767]);
  });
});

describe("CaptureController", () => {
  it("handles permissions, start/stop, frame callbacks, ring buffer, and WAV export", async () => {
    const startSource = vi.fn(async () => {});
    const stopSource = vi.fn(async () => {});
    const frames: number[] = [];

    const ctrl = new CaptureController({
      sampleRate: 24000,
      ringBufferSeconds: 2,
      permissions: {
        getPermission: async () => "undetermined",
        requestPermission: async () => "granted",
      },
      source: { start: startSource, stop: stopSource },
      onFrame: (f) => frames.push(f.seq),
    });

    await ctrl.start();
    expect(ctrl.state).toBe("capturing");
    expect(ctrl.permission).toBe("granted");
    expect(startSource).toHaveBeenCalledOnce();

    const buf = int16ToLeBytes(new Int16Array([500, -500, 1000, -1000]));
    const frame = ctrl.pushBuffer({
      data: buf.slice().buffer as ArrayBuffer,
      sampleRate: 24000,
      channels: 1,
      encoding: "int16",
    });

    expect(frame.seq).toBe(0);
    expect(frames).toEqual([0]);
    expect(ctrl.bufferedSamples).toBe(4);

    const wav = ctrl.exportWav();
    const header = parseWavHeader(wav);
    expect(header.sampleRate).toBe(24000);
    expect(header.dataByteLength).toBe(8);

    await ctrl.stop();
    expect(ctrl.state).toBe("idle");
    expect(stopSource).toHaveBeenCalledOnce();
  });

  it("refuses to start when permission is denied", async () => {
    const ctrl = new CaptureController({
      permissions: {
        getPermission: async () => "denied",
        requestPermission: async () => "denied",
      },
    });
    await expect(ctrl.start()).rejects.toThrow(/permission/i);
    expect(ctrl.state).toBe("error");
  });
});
