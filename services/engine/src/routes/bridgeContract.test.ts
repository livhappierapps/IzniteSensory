/**
 * The contract Middleman relies on: session timing fields, renew, warmup,
 * coded DB errors, and AAC accepted by music-analyze regardless of its name.
 */
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { execFileSync } from "node:child_process";
import type { Server } from "http";
import type { AddressInfo } from "net";
vi.mock("../storage", () => ({
  storage: {
    getSession: vi.fn(),
    createSession: vi.fn(),
    extendSession: vi.fn(),
    ping: vi.fn(),
  },
}));
import { storage } from "../storage";
import { ffmpegPath } from "../lib/audioFormat";
import music from "./musicAnalyze";
import bridge from "./bridge";
import health from "./health";

let server: Server, base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use("/api", health);
  app.use("/api", music);
  app.use("/api/bridge", bridge);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.stubEnv("BRIDGE_API_KEY", "test-key");
  vi.stubEnv("API_PUBLIC_BASE_URL", "");
  vi.stubEnv("RENDER_EXTERNAL_URL", "");
  vi.mocked(storage.getSession).mockReset();
  vi.mocked(storage.createSession).mockReset();
  vi.mocked(storage.extendSession).mockReset();
  vi.mocked(storage.ping).mockReset();
  vi.mocked(storage.createSession).mockImplementation(
    async (d) => ({ ...d, id: "sess-1" }) as never,
  );
});
const post = (path: string, body: unknown) =>
  fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

describe("POST /api/bridge/session", () => {
  it("returns expiry timing and every URL Middleman needs", async () => {
    const res = await post("/api/bridge/session", {
      apiKey: "test-key",
      durationMinutes: 15,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      sessionId: "sess-1",
      durationMinutes: 15,
      wsUrl: `${base.replace("http", "ws")}/api/grok-live?sessionId=sess-1`,
      analyzeUrl: `${base}/api/music-analyze`,
      renewUrl: `${base}/api/bridge/session/sess-1/renew`,
      warmupUrl: `${base}/api/warmup`,
    });
    expect(body.expiresInSeconds).toBeGreaterThan(15 * 60 - 5);
    expect(Date.parse(body.expiresAt as string)).toBeGreaterThan(Date.now());
    expect(typeof body.serverTime).toBe("string");
  });

  it("answers 500 db_unavailable (no internals leaked) when the DB is down", async () => {
    vi.mocked(storage.createSession).mockRejectedValue(
      new Error("connect ECONNREFUSED 10.0.0.1:5432 password=hunter2"),
    );
    const res = await post("/api/bridge/session", { apiKey: "test-key" });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text).code).toBe("db_unavailable");
    expect(text).not.toContain("hunter2");
  });

  it("codes a wrong key as 401 invalid_api_key", async () => {
    const res = await post("/api/bridge/session", { apiKey: "nope" });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_api_key");
  });
});

describe("POST /api/bridge/session/:id/renew", () => {
  const renew = (id = "sess-1", apiKey = "test-key") =>
    post(`/api/bridge/session/${id}/renew`, { apiKey, durationMinutes: 30 });

  it("extends a live bridge session", async () => {
    vi.mocked(storage.getSession).mockResolvedValue({
      id: "sess-1",
      stripeSessionId: "bridge_1_abc",
      expiresAt: new Date(Date.now() + 30_000),
    } as never);
    vi.mocked(storage.extendSession).mockImplementation(
      async (id, expiresAt) => ({ id, expiresAt }) as never,
    );
    const res = await renew();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { expiresInSeconds: number };
    expect(body.expiresInSeconds).toBeGreaterThan(29 * 60);
    expect(storage.extendSession).toHaveBeenCalledOnce();
  });

  it("refuses to resurrect an expired session (410 session_expired)", async () => {
    vi.mocked(storage.getSession).mockResolvedValue({
      stripeSessionId: "bridge_1_abc",
      expiresAt: new Date(Date.now() - 1_000),
    } as never);
    const res = await renew();
    expect(res.status).toBe(410);
    expect(((await res.json()) as { code: string }).code).toBe("session_expired");
    expect(storage.extendSession).not.toHaveBeenCalled();
  });

  it("will not extend paid (non-bridge) sessions", async () => {
    vi.mocked(storage.getSession).mockResolvedValue({
      stripeSessionId: "whop_pay_123",
      expiresAt: new Date(Date.now() + 60_000),
    } as never);
    expect((await renew()).status).toBe(403);
  });

  it("404s unknown sessions and 401s bad keys", async () => {
    vi.mocked(storage.getSession).mockResolvedValue(null);
    expect((await renew("missing")).status).toBe(404);
    expect((await renew("sess-1", "bad")).status).toBe(401);
  });
});

describe("GET /api/warmup", () => {
  it("is ready (200) when the session store answers", async () => {
    vi.mocked(storage.ping).mockResolvedValue("ok");
    const res = await fetch(`${base}/api/warmup`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ready: true, db: "ok", decoder: true });
  });
  it("is 503 db:unreachable when the DB is down, while /healthz stays 200", async () => {
    vi.mocked(storage.ping).mockRejectedValue(new Error("down"));
    const res = await fetch(`${base}/api/warmup`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ready: false, db: "unreachable" });
    expect((await fetch(`${base}/api/healthz`)).status).toBe(200);
  });
});

describe("music-analyze accepts the Android recording as-is", () => {
  const m4a = () =>
    execFileSync(ffmpegPath(), [
      "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:a", "aac", "-ar", "44100", "-ac", "1", "-f", "mp4",
      "-movflags", "frag_keyframe+empty_moov", "pipe:1",
    ]);
  beforeEach(() => {
    vi.mocked(storage.getSession).mockResolvedValue({ expiresAt: null } as never);
  });
  it.each([undefined, "wav", "m4a"])(
    "decodes AAC/M4A with format hint %s (bytes win over the label)",
    async (format) => {
      const res = await post("/api/music-analyze", {
        sessionId: "s",
        audioData: m4a().toString("base64"),
        ...(format ? { format } : {}),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { type: string; energy: number };
      expect(["music", "speech"]).toContain(body.type);
      // lavfi sine is amplitude 1/8 → RMS ≈ 0.088; garbage-as-PCM or silence would not match
      expect(body.energy).toBeGreaterThan(0.07);
      expect(body.energy).toBeLessThan(0.11);
    },
  );
  it("explains expired sessions with a code", async () => {
    vi.mocked(storage.getSession).mockResolvedValue({
      expiresAt: new Date(Date.now() - 1000),
    } as never);
    const res = await post("/api/music-analyze", {
      sessionId: "s",
      audioData: Buffer.alloc(4800).toString("base64"),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("session_expired");
  });
});
