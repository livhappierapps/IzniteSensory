import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import { storage } from "../storage";
import { captureHub, listCaptureRecords } from "../lib/captureStore";
import {
  WAV_HEADER_BYTES,
  encodePcmFrame,
  leBytesToInt16,
  parseWavHeader,
  type CaptureServerMessage,
} from "@iznite-sensory/capture";
import {
  CAPTURE_STREAM_PATH,
  attachCaptureStreamServer,
} from "./captureStream";

function nextMessage(ws: WebSocket): Promise<CaptureServerMessage> {
  return new Promise((resolve, reject) => {
    const onMsg = (data: WebSocket.RawData) => {
      cleanup();
      resolve(JSON.parse(String(data)) as CaptureServerMessage);
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off("message", onMsg);
      ws.off("error", onErr);
    };
    ws.on("message", onMsg);
    ws.on("error", onErr);
  });
}

function openSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

describe("captureStream WebSocket endpoint", () => {
  let server: Server;
  let wsUrl: string;
  let tmpDir: string;

  beforeAll(async () => {
    for (const id of ["test-session-1", "test-session-2"]) {
      await storage.createSession({ id, stripeSessionId: "owner_comp_" + id, tier: "full-monthly" });
    }
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "iznite-capture-test-"));
    server = createServer();
    attachCaptureStreamServer(server, { outputDir: tmpDir });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    wsUrl = `ws://127.0.0.1:${addr.port}${CAPTURE_STREAM_PATH}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await vi.waitFor(() => expect(captureHub.active.size).toBe(0));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("streams raw PCM16 frames and writes a valid finalized WAV per session", async () => {
    const ws = await openSocket(wsUrl);

    const startedPromise = nextMessage(ws);
    ws.send(
      JSON.stringify({
        type: "capture.start",
        sessionId: "test-session-1",
        sampleRate: 24000,
        channels: 1,
        encoding: "pcm_s16le",
      }),
    );
    const started = await startedPromise;
    expect(started).toEqual({
      type: "capture.started",
      sessionId: "test-session-1",
      captureId: expect.any(String),
      listeners: 0,
      sampleRate: 24000,
      channels: 1,
      encoding: "pcm_s16le",
    });

    const frame0Samples = new Int16Array([0, 1200, -1200, 2400]);
    const frame1Samples = new Int16Array([-2400, 3600, -3600, 0]);

    const ack0Promise = nextMessage(ws);
    ws.send(encodePcmFrame({ seq: 0, sampleRate: 24000, samples: frame0Samples }));
    expect(await ack0Promise).toEqual({
      type: "capture.ack",
      seq: 0,
      receivedFrames: 1,
      receivedBytes: 8,
    });

    const ack1Promise = nextMessage(ws);
    ws.send(encodePcmFrame({ seq: 1, sampleRate: 24000, samples: frame1Samples }));
    expect(await ack1Promise).toEqual({
      type: "capture.ack",
      seq: 1,
      receivedFrames: 2,
      receivedBytes: 16,
    });

    const finalizedPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: "capture.stop" }));
    const finalized = await finalizedPromise;
    expect(finalized.type).toBe("capture.finalized");
    if (finalized.type === "capture.finalized") {
      expect(finalized.sessionId).toBe("test-session-1");
      expect(finalized.wavFileName).toBe(`capture-${finalized.captureId}.wav`);
      expect(finalized.totalFrames).toBe(2);
      expect(finalized.totalBytes).toBe(16);
      expect(finalized.sampleRate).toBe(24000);
    }

    ws.close();

    const [saved] = await listCaptureRecords(tmpDir);
    expect(JSON.stringify(saved)).not.toContain("test-session-1");
    const wavBytes = await fs.readFile(path.join(tmpDir, `capture-${saved.captureId}.wav`));
    const header = parseWavHeader(new Uint8Array(wavBytes));
    expect(header.sampleRate).toBe(24000);
    expect(header.channels).toBe(1);
    expect(header.bitsPerSample).toBe(16);
    expect(header.dataByteLength).toBe(16);

    const pcm = leBytesToInt16(new Uint8Array(wavBytes.subarray(WAV_HEADER_BYTES)));
    expect(Array.from(pcm)).toEqual([
      ...Array.from(frame0Samples),
      ...Array.from(frame1Samples),
    ]);
  });

  it("rejects invalid sessionId, frames before start, and sample rate mismatches", async () => {
    const ws = await openSocket(wsUrl);

    // Binary frame before start
    const errBeforeStart = nextMessage(ws);
    ws.send(encodePcmFrame({ seq: 0, sampleRate: 24000, samples: new Int16Array([1, 2]) }));
    const res1 = await errBeforeStart;
    expect(res1.type).toBe("capture.error");
    if (res1.type === "capture.error") expect(res1.code).toBe("session_not_started");

    // Path traversal sessionId is refused and the connection closed
    const badWs = await openSocket(wsUrl);
    const errTraversal = nextMessage(badWs);
    badWs.send(
      JSON.stringify({
        type: "capture.start",
        sessionId: "../escape",
        sampleRate: 24000,
        channels: 1,
        encoding: "pcm_s16le",
      }),
    );
    const res2 = await errTraversal;
    expect(res2.type).toBe("capture.error");
    if (res2.type === "capture.error") expect(res2.code).toBe("invalid_session_id");

    // Valid start at 16000 Hz, then mismatched frame at 24000 Hz
    const started = nextMessage(ws);
    ws.send(
      JSON.stringify({
        type: "capture.start",
        sessionId: "test-session-2",
        sampleRate: 16000,
        channels: 1,
        encoding: "pcm_s16le",
      }),
    );
    expect((await started).type).toBe("capture.started");

    const errMismatch = nextMessage(ws);
    ws.send(encodePcmFrame({ seq: 0, sampleRate: 24000, samples: new Int16Array([1, 2]) }));
    const res3 = await errMismatch;
    expect(res3.type).toBe("capture.error");
    if (res3.type === "capture.error") expect(res3.code).toBe("sample_rate_mismatch");

    ws.close();
  });
});
