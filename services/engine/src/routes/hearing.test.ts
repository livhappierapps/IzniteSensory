import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("../storage", () => ({
  storage: { getSession: vi.fn() },
}));

import { storage } from "../storage";
import { createHearingRouter } from "./hearing";
import { describeAudioWithGemini } from "../lib/geminiEars";
import type { HearingPacket } from "../lib/hearingPipeline";

function createTestToneWav(sampleRate = 24_000, durationSeconds = 2): Buffer {
  const numSamples = Math.round(sampleRate * durationSeconds);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const sample = 0.35 * Math.sin(2 * Math.PI * 440 * t);
    buf.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }
  return buf;
}

describe("hearing routes and pipeline (mocked Gemini, no network)", () => {
  let tmpDir: string;
  let server: Server;
  let base: string;
  const mockFetch = vi.fn<typeof fetch>();

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "iznite-hearing-test-"));
    const app = express();
    app.use(express.json());
    app.use(
      "/api",
      createHearingRouter({
        outputDir: tmpDir,
        fetchImpl: mockFetch,
      }),
    );
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.mocked(storage.getSession).mockResolvedValue({ expiresAt: null } as never);
  });

  it("rejects invalid session IDs and unknown/expired sessions", async () => {
    const badId = await fetch(`${base}/api/hearing/bad!id`, { method: "POST" });
    expect(badId.status).toBe(400);

    vi.mocked(storage.getSession).mockResolvedValueOnce(null);
    const unknown = await fetch(`${base}/api/hearing/unknown_sess`, { method: "POST" });
    expect(unknown.status).toBe(403);

    vi.mocked(storage.getSession).mockResolvedValueOnce({
      expiresAt: new Date(Date.now() - 60_000),
    } as never);
    const expired = await fetch(`${base}/api/hearing/expired_sess`, { method: "GET" });
    expect(expired.status).toBe(403);
  });

  it("returns 404 when capture WAV or hearing packet does not exist", async () => {
    const postRes = await fetch(`${base}/api/hearing/missing_wav`, { method: "POST" });
    expect(postRes.status).toBe(404);

    const getRes = await fetch(`${base}/api/hearing/missing_wav`, { method: "GET" });
    expect(getRes.status).toBe(404);
  });

  it("builds, persists, and retrieves a full hearing packet with mocked Gemini", async () => {
    const sessionId = "sess_ok_01";
    // Named exactly as the capture stream writes it (capture-<sessionId>.wav)
    await fs.writeFile(path.join(tmpDir, `capture-${sessionId}.wav`), createTestToneWav());
    vi.stubEnv("GEMINI_API_KEY", "test-mock-key");

    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "A steady synthetic sine tone with no speech or percussion." }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const postRes = await fetch(`${base}/api/hearing/${sessionId}`, { method: "POST" });
    expect(postRes.status).toBe(200);
    const packet = (await postRes.json()) as HearingPacket;

    expect(packet.sessionId).toBe(sessionId);
    expect(packet.features.sampleRate).toBe(24_000);
    expect(packet.features.durationSeconds).toBeCloseTo(2, 1);
    expect(packet.gemini).toEqual({
      model: "gemini-3.8-flash",
      description: "A steady synthetic sine tone with no speech or percussion.",
      attempts: 1,
    });
    expect(packet.error).toBeUndefined();
    expect(packet.spectrogramPath).toBe(path.join(tmpDir, `${sessionId}.spectrogram.png`));
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // GET returns the saved packet
    const getRes = await fetch(`${base}/api/hearing/${sessionId}`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual(packet);

    // Spectrogram endpoint serves the PNG
    const pngRes = await fetch(`${base}/api/hearing/${sessionId}/spectrogram`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toContain("image/png");
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    expect(pngBuf.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  });

  it("still produces features and spectrogram when GEMINI_API_KEY is unset", async () => {
    const sessionId = "sess_no_key";
    await fs.writeFile(path.join(tmpDir, `${sessionId}.wav`), createTestToneWav());
    vi.stubEnv("GEMINI_API_KEY", "");

    const postRes = await fetch(`${base}/api/hearing/${sessionId}`, { method: "POST" });
    expect(postRes.status).toBe(200);
    const packet = (await postRes.json()) as HearingPacket;

    expect(packet.features.sampleRate).toBe(24_000);
    expect(packet.gemini).toBeNull();
    expect(packet.error).toContain("GEMINI_API_KEY");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("retries a 429 once on the backup model, then returns features + error if it fails too", async () => {
    const sessionId = "sess_gemini_429";
    await fs.writeFile(path.join(tmpDir, `${sessionId}.wav`), createTestToneWav());
    vi.stubEnv("GEMINI_API_KEY", "test-mock-key");

    const quota = () =>
      new Response(
        JSON.stringify({ error: { code: 429, message: "Quota exceeded" } }),
        { status: 429, headers: { "Content-Type": "application/json" } },
      );
    mockFetch.mockResolvedValueOnce(quota()).mockResolvedValueOnce(quota());

    const postRes = await fetch(`${base}/api/hearing/${sessionId}`, { method: "POST" });
    expect(postRes.status).toBe(200);
    const packet = (await postRes.json()) as HearingPacket;

    expect(packet.features.durationSeconds).toBeCloseTo(2, 1);
    expect(packet.gemini).toBeNull();
    expect(packet.error).toContain("429");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(String(mockFetch.mock.calls[1][0])).toContain("/models/gemini-3.7-flash:");
  });

  it("enforces audio payload size cap before calling Gemini", async () => {
    const oversized = Buffer.alloc(1024);
    await expect(
      describeAudioWithGemini(oversized, {
        apiKey: "test-mock-key",
        maxAudioBytes: 512,
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/exceeds maximum allowed size/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
