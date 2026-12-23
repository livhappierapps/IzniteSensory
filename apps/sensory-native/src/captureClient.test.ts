import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signIn } from "./api";
import { CaptureClient, type CaptureOutcome } from "./captureClient";

class FakeSocket {
  readyState = 0;
  sent: unknown[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  send(data: unknown) {
    this.sent.push(typeof data === "string" ? JSON.parse(data) : data);
  }
  close = vi.fn(() => {
    this.readyState = 3;
  });
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  reply(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const frame = (seq: number) => ({
  seq,
  timestampMs: 0,
  sampleRate: 24000,
  channels: 1 as const,
  samples: new Int16Array(4),
  pcmBytes: new Uint8Array(8),
  levels: { rms: 0, peak: 0, dbfs: -100, vu: 0, clipping: false },
});
const finalized = { type: "capture.finalized", captureId: "c1", durationSeconds: 1, totalFrames: 2 };

let socket: FakeSocket;
let ends: CaptureOutcome[];
const make = () => {
  socket = new FakeSocket();
  ends = [];
  return new CaptureClient({
    url: "ws://x",
    sessionId: "s1",
    createSocket: () => socket as unknown as WebSocket,
    onEnd: (o) => ends.push(o),
  });
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("CaptureClient", () => {
  it("keeps audio recorded before the socket opens and sends the session first", () => {
    const c = make();
    c.send(frame(0));
    c.send(frame(1));
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(socket.sent[0]).toMatchObject({ type: "capture.start", sessionId: "s1", sampleRate: 24000 });
    expect(socket.sent).toHaveLength(3);
  });

  it("reports saved only after the engine confirms", async () => {
    const c = make();
    socket.open();
    c.send(frame(0));
    const done = c.finish();
    expect(socket.close).not.toHaveBeenCalled();
    expect(ends).toEqual([]);
    socket.reply(finalized);
    expect(await done).toMatchObject({ saved: true, capture: { captureId: "c1" } });
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("does not claim a save when the engine never confirms", async () => {
    const c = make();
    socket.open();
    c.send(frame(0));
    const done = c.finish(1000);
    vi.advanceTimersByTime(1000);
    expect(await done).toMatchObject({ saved: false, code: "save_unconfirmed" });
    socket.reply(finalized);
    expect(ends).toHaveLength(1);
  });

  it("finishes a capture stopped before the engine woke up", async () => {
    const c = make();
    c.send(frame(0));
    const done = c.finish();
    socket.open();
    expect(socket.sent.at(-1)).toEqual({ type: "capture.stop" });
    socket.reply(finalized);
    expect((await done).saved).toBe(true);
  });

  it("surfaces engine errors and lost connections", async () => {
    const c = make();
    socket.open();
    socket.reply({ type: "capture.error", code: "session_expired", message: "Session expired" });
    expect(await c.finish()).toMatchObject({ saved: false, code: "session_expired" });

    make();
    socket.onclose?.();
    expect(ends).toMatchObject([{ saved: false, code: "connection_closed" }]);
  });

  it("still reports a save when the engine ends the capture at its size limit", () => {
    make();
    socket.open();
    socket.reply({ type: "capture.error", code: "session_limit_exceeded", message: "" });
    socket.reply(finalized);
    expect(ends).toMatchObject([{ saved: true }]);
  });
});

describe("signIn", () => {
  const respond = (status: number, body: unknown) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it("trades the pass for a session", async () => {
    respond(200, { sessionId: "s1" });
    expect(await signIn(" pass ")).toBe("s1");
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ code: "pass" });
  });

  it("uses a session ID as it is", async () => {
    respond(500, {});
    const id = "2ad6e718-9e68-4cba-bc91-c3e02e571dde";
    expect(await signIn(id)).toBe(id);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows why a sign-in failed", async () => {
    respond(401, { error: "That code didn't work." });
    await expect(signIn("nope")).rejects.toThrow("That code didn't work.");
  });
});
