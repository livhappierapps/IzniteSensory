import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import { decodePcmFrame, encodePcmFrame } from "@iznite-sensory/capture";
import { captureAuthFailures } from "../lib/captureAccess";
import { captureHub, listCaptureRecords, sweepCaptureDir } from "../lib/captureStore";
import { runHearingPipeline } from "../lib/hearingPipeline";
import { createCapturesRouter } from "../routes/captures";
import { storage } from "../storage";
import { attachCaptureListenServer } from "./captureListen";
import { attachCaptureStreamServer, type CaptureStreamOptions } from "./captureStream";
import { attachGrokRealtimeProxy } from "./grokRealtime";

const BRIDGE = "bridge-key-for-tests";
let dir: string;
let server: Server;
let port: number;
let sockets: WebSocket[];
let count = 0;

async function newSession(prefix: string, expiresAt: Date | null = null): Promise<string> {
  const s = await storage.createSession({
    id: randomUUID(),
    stripeSessionId: `${prefix}${count++}`,
    tier: "full-monthly",
    expiresAt,
  });
  return s.id;
}

async function boot(options: CaptureStreamOptions = {}) {
  const app = express();
  app.use("/api", createCapturesRouter({ outputDir: dir }));
  server = createServer(app);
  attachGrokRealtimeProxy(server, { destroyUnknownPaths: false });
  attachCaptureStreamServer(server, { outputDir: dir, destroyUnknownPaths: false, ...options });
  attachCaptureListenServer(server, { destroyUnknownPaths: false });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
}

/** Socket that records everything it receives. */
async function client(pathname: string, credential?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {
    headers: credential ? { Authorization: `Bearer ${credential}` } : {},
  });
  sockets.push(ws);
  const json: any[] = [];
  const frames: Buffer[] = [];
  let closeCode = 0;
  let status = 0;
  ws.on("message", (d, bin) => (bin ? frames.push(d as Buffer) : json.push(JSON.parse(String(d)))));
  ws.on("close", (c) => (closeCode = c));
  ws.on("error", () => {});
  await new Promise<void>((r) => {
    ws.once("open", () => r());
    ws.once("unexpected-response", (_q, res) => {
      status = res.statusCode ?? 0;
      res.resume();
      r();
    });
  });
  const got = (type: string) => json.filter((m) => m.type === type);
  return {
    ws, json, frames, got,
    status: () => status,
    closeCode: () => closeCode,
    waitFor: (type: string, n = 1) => vi.waitFor(() => {
      if (got(type).length < n) throw new Error(`waiting for ${type}: ${JSON.stringify(json)}`);
      return got(type)[n - 1];
    }),
    start: (sessionId?: string) =>
      ws.send(JSON.stringify({ type: "capture.start", sessionId, sampleRate: 24000, channels: 1, encoding: "pcm_s16le" })),
    stop: () => ws.send(JSON.stringify({ type: "capture.stop" })),
    frame: (seq: number) =>
      ws.send(encodePcmFrame({ seq, sampleRate: 24000, samples: new Int16Array(240).fill(seq + 1) })),
  };
}

const get = (p: string, credential?: string) =>
  fetch(`http://127.0.0.1:${port}${p}`, {
    headers: credential ? { Authorization: `Bearer ${credential}` } : {},
  });

beforeEach(async () => {
  vi.stubEnv("BRIDGE_API_KEY", BRIDGE);
  captureAuthFailures.clear();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "iznite-listen-test-"));
  sockets = [];
});
afterEach(async () => {
  for (const ws of sockets) ws.terminate();
  await vi.waitFor(() => expect(captureHub.active.size).toBe(0));
  await new Promise<void>((r) => server.close(() => r()));
  await fs.rm(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("AI and user listeners", () => {
  it("relays a capture to a waiting agent, which then downloads the same audio", async () => {
    await boot();
    const session = await newSession("owner_comp_");
    const ai = await client("/api/listen", BRIDGE);
    expect((await ai.waitFor("listen.ready")).captures).toEqual([]);

    const phone = await client("/api/capture-stream");
    phone.start(session);
    const started = await phone.waitFor("capture.started");
    expect(started.listeners).toBe(1);
    for (let i = 0; i < 5; i++) phone.frame(i);
    phone.stop();
    const finalized = await phone.waitFor("capture.finalized");
    const stopped = await ai.waitFor("capture.stopped");

    expect((await ai.waitFor("capture.started")).capture).toMatchObject({
      captureId: started.captureId,
      sampleRate: 24000,
    });
    expect(JSON.stringify(ai.json)).not.toContain(session);
    const live = Buffer.concat(ai.frames.map((f) => Buffer.from(decodePcmFrame(f).pcmBytes)));
    expect(live.length).toBe(finalized.totalBytes);
    expect(stopped.capture.totalBytes).toBe(live.length);

    const list = await get("/api/captures", BRIDGE);
    expect(((await list.json()) as any).captures).toHaveLength(1);
    const wav = await get(stopped.capture.audioUrl, BRIDGE);
    expect(wav.headers.get("content-type")).toContain("audio/wav");
    expect(Buffer.from(await wav.arrayBuffer()).subarray(44).equals(live)).toBe(true);
    // The recording session itself can pull by its own session ID.
    expect((await get(`/api/captures/${session}/audio`, session)).status).toBe(200);
  });

  it("joins a capture already in progress and tells the phone who is listening", async () => {
    await boot();
    const session = await newSession("owner_comp_");
    const phone = await client("/api/capture-stream");
    phone.start(session);
    const { captureId } = await phone.waitFor("capture.started");
    const busy = await get(`/api/captures/${captureId}/audio`, session);
    expect(busy.status).toBe(409);

    const user = await client("/api/listen", session);
    expect((await user.waitFor("listen.following")).captureId).toBe(captureId);
    expect((await phone.waitFor("capture.listeners")).count).toBe(1);
    phone.frame(0);
    await vi.waitFor(() => expect(user.frames).toHaveLength(1));
    user.ws.close();
    expect((await phone.waitFor("capture.listeners", 2)).count).toBe(0);
  });

  it("keeps member captures private from the agent and the owner", async () => {
    await boot();
    const [member, other, owner] = [
      await newSession("mem_"), await newSession("mem_"), await newSession("owner_comp_"),
    ];
    const listeners = await Promise.all([BRIDGE, owner, other].map((c) => client("/api/listen", c)));
    const phone = await client("/api/capture-stream");
    phone.start(member);
    const { captureId } = await phone.waitFor("capture.started");
    phone.frame(0);
    phone.stop();
    await phone.waitFor("capture.finalized");
    for (const l of listeners) {
      expect(l.frames).toHaveLength(0);
      expect(l.got("capture.started")).toHaveLength(0);
    }
    for (const c of [BRIDGE, owner, other]) {
      expect(((await (await get("/api/captures", c)).json()) as any).captures).toEqual([]);
      expect((await get(`/api/captures/${captureId}/audio`, c)).status).toBe(404);
    }
    expect((await get(`/api/captures/${captureId}/audio`, member)).status).toBe(200);
  });

  it("refuses missing, wrong and expired credentials, and bad ids", async () => {
    await boot();
    const expired = await newSession("owner_comp_", new Date(Date.now() - 1000));
    expect((await client("/api/listen")).status()).toBe(401);
    expect((await client("/api/listen", "wrong!key")).status()).toBe(401);
    expect((await client("/api/listen", expired)).status()).toBe(403);
    expect((await get("/api/captures")).status).toBe(401);
    expect((await get("/api/captures/..%2F..%2Fetc%2Fpasswd/audio", BRIDGE)).status).toBe(400);
    for (let i = 0; i < 20; i++) await get("/api/captures", "nope-" + i);
    const limited = await get("/api/captures", "nope");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });
});

describe("capture limits", () => {
  it("requires a live session to record", async () => {
    await boot();
    const expired = await newSession("owner_comp_", new Date(Date.now() - 1000));
    for (const [id, code] of [
      [undefined, "session_required"], ["unknown", "invalid_session"], [expired, "session_expired"],
    ] as const) {
      const c = await client("/api/capture-stream");
      c.start(id);
      expect((await c.waitFor("capture.error")).code).toBe(code);
      await vi.waitFor(() => expect(c.closeCode()).toBe(4003));
    }
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("allows one capture at a time per session and never overwrites the last one", async () => {
    await boot();
    const session = await newSession("owner_comp_");
    const a = await client("/api/capture-stream");
    a.start(session);
    await a.waitFor("capture.started");
    const b = await client("/api/capture-stream");
    b.start(session);
    expect((await b.waitFor("capture.error")).code).toBe("capture_in_progress");
    a.frame(0);
    a.stop();
    await a.waitFor("capture.finalized");
    a.start(session);
    await a.waitFor("capture.started", 2);
    a.frame(0);
    a.frame(1);
    a.stop();
    const second = await a.waitFor("capture.finalized", 2);
    const records = await listCaptureRecords(dir);
    expect(records).toHaveLength(2);
    // Hearing uses the newest recording and works without an AI key.
    vi.stubEnv("GEMINI_API_KEY", "");
    const packet = await runHearingPipeline(session, { outputDir: dir });
    expect(packet.features.durationSeconds).toBeCloseTo(second.durationSeconds, 2);
  });

  it("caps connections, storage, duration and idle time", async () => {
    await boot({ maxConnectionsPerIp: 1, maxSessionBytes: 1000, maxDirBytes: 1500, maxDurationMs: 150 });
    const session = await newSession("owner_comp_");
    const a = await client("/api/capture-stream");
    const b = await client("/api/capture-stream");
    expect((await b.waitFor("capture.error")).code).toBe("too_many_connections");
    a.start(session);
    a.frame(0);
    expect((await a.waitFor("capture.finalized")).totalFrames).toBe(1);
    await vi.waitFor(() => expect(a.closeCode()).toBe(1000));

    const c = await client("/api/capture-stream");
    c.start(session);
    expect((await c.waitFor("capture.error")).code).toBe("storage_full");
  });

  it("finishes an idle capture and drops a socket that never starts", async () => {
    await boot({ idleTimeoutMs: 80, startTimeoutMs: 80 });
    const idle = await client("/api/capture-stream");
    idle.start(await newSession("owner_comp_"));
    await idle.waitFor("capture.finalized");
    const silent = await client("/api/capture-stream");
    await vi.waitFor(() => expect(silent.closeCode()).toBe(4008));
  });

  it("deletes recordings past retention but keeps live ones", async () => {
    await boot();
    await fs.writeFile(path.join(dir, "old.wav"), "x");
    expect(await sweepCaptureDir(dir, captureHub)).toBe(1);
    expect(await sweepCaptureDir(dir, captureHub, 1000, Date.now() + 5000)).toBe(0);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

describe("malformed socket input", () => {
  const upgrade = (pathname: string, host = "x") =>
    `GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
    "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";

  it.each([
    ["capture bad frame", "/api/capture-stream", "x"],
    ["voice bad frame", "/api/grok-live", "x"],
    ["voice bad host", "/api/grok-live", "[bad host"],
    ["voice bad path", "/api/grok-live?sessionId=%", "x"],
  ])("survives: %s", async (_name, pathname, host) => {
    await boot();
    const errors: unknown[] = [];
    const onError = (e: unknown) => errors.push(e);
    process.on("uncaughtException", onError);
    process.on("unhandledRejection", onError);
    try {
      await new Promise<void>((resolve) => {
        const raw = connect(port, "127.0.0.1", () => raw.write(upgrade(pathname, host)));
        raw.once("data", () => raw.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff])));
        raw.on("error", () => {});
        raw.on("close", () => resolve());
        setTimeout(() => raw.destroy(), 300);
      });
      expect(errors).toEqual([]);
      expect((await get("/api/captures")).status).toBe(401);
    } finally {
      process.off("uncaughtException", onError);
      process.off("unhandledRejection", onError);
    }
  });

  it("survives an oversized message", async () => {
    await boot();
    const c = await client("/api/capture-stream");
    c.ws.send(Buffer.alloc(600 * 1024));
    await vi.waitFor(() => expect(c.closeCode()).toBe(1009));
    expect((await get("/api/captures")).status).toBe(401);
  });
});
