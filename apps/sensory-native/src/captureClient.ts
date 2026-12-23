import {
  encodePcmFrame,
  type CaptureServerMessage,
  type PcmFrame,
} from "@iznite-sensory/capture";

export interface SavedCapture {
  captureId: string;
  durationSeconds: number;
  totalFrames: number;
}

export type CaptureOutcome =
  | { saved: true; capture: SavedCapture }
  | { saved: false; code: string; message: string };

export interface CaptureClientOptions {
  url: string;
  sessionId: string;
  /** The engine accepted the session and is recording. */
  onStarted?: (captureId: string) => void;
  onAck?: (receivedFrames: number) => void;
  /** How many agents or users are hearing this capture live. */
  onListeners?: (count: number) => void;
  /** Called once, however the capture ends. */
  onEnd?: (outcome: CaptureOutcome) => void;
  createSocket?: (url: string) => WebSocket;
}

/** Audio held while a sleeping engine wakes up: 90 s of 24 kHz mono PCM16. */
const MAX_PENDING_BYTES = 90 * 24_000 * 2;
const CONNECT_TIMEOUT_MS = 90_000;

/** One capture over one engine WebSocket. */
export class CaptureClient {
  private readonly ws: WebSocket;
  private pending: PcmFrame[] = [];
  private pendingBytes = 0;
  private startSent = false;
  private stopping = false;
  private finishTimeoutMs = 10_000;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private outcome: CaptureOutcome | null = null;
  private resolveEnd!: (outcome: CaptureOutcome) => void;
  private readonly ended = new Promise<CaptureOutcome>((r) => (this.resolveEnd = r));

  constructor(private readonly options: CaptureClientOptions) {
    this.ws = (options.createSocket ?? ((url) => new WebSocket(url)))(options.url);
    this.timer = setTimeout(
      () => this.fail("connect_timeout", "The engine did not answer"),
      CONNECT_TIMEOUT_MS,
    );
    this.ws.onopen = () => {
      clearTimeout(this.timer);
      this.flush();
      if (this.stopping) this.sendStop();
    };
    this.ws.onmessage = (event) => this.receive(String(event.data));
    this.ws.onerror = () => this.fail("connection_failed", "Could not reach the engine");
    this.ws.onclose = () => this.fail("connection_closed", "The engine connection closed");
  }

  send(frame: PcmFrame): void {
    if (this.outcome || this.stopping) return;
    this.pending.push(frame);
    this.pendingBytes += frame.pcmBytes.byteLength;
    if (this.pendingBytes > MAX_PENDING_BYTES) {
      this.fail("connect_timeout", "The engine took too long to connect");
      return;
    }
    if (this.ws.readyState === 1) this.flush();
  }

  /** Stop, then wait until the engine confirms the recording is saved. */
  finish(timeoutMs = 10_000): Promise<CaptureOutcome> {
    if (!this.outcome && !this.stopping) {
      this.stopping = true;
      this.finishTimeoutMs = timeoutMs;
      if (this.ws.readyState === 1) this.sendStop();
    }
    return this.ended;
  }

  private flush(): void {
    for (const frame of this.pending) {
      if (!this.startSent) {
        this.startSent = true;
        this.ws.send(
          JSON.stringify({
            type: "capture.start",
            sessionId: this.options.sessionId,
            sampleRate: frame.sampleRate,
            channels: 1,
            encoding: "pcm_s16le",
          }),
        );
      }
      this.ws.send(
        encodePcmFrame({
          seq: frame.seq,
          sampleRate: frame.sampleRate,
          channels: 1,
          pcmBytes: frame.pcmBytes,
        }),
      );
    }
    this.pending = [];
    this.pendingBytes = 0;
  }

  private sendStop(): void {
    if (!this.startSent) {
      this.fail("no_audio", "No audio was captured");
      return;
    }
    this.ws.send(JSON.stringify({ type: "capture.stop" }));
    this.timer = setTimeout(
      () => this.fail("save_unconfirmed", "The engine did not confirm the save"),
      this.finishTimeoutMs,
    );
  }

  private receive(text: string): void {
    let msg: CaptureServerMessage;
    try {
      msg = JSON.parse(text) as CaptureServerMessage;
    } catch {
      return;
    }
    switch (msg.type) {
      case "capture.started":
        this.options.onStarted?.(msg.captureId);
        this.options.onListeners?.(msg.listeners);
        break;
      case "capture.ack":
        this.options.onAck?.(msg.receivedFrames);
        break;
      case "capture.listeners":
        this.options.onListeners?.(msg.count);
        break;
      case "capture.finalized":
        this.end({
          saved: true,
          capture: {
            captureId: msg.captureId,
            durationSeconds: msg.durationSeconds,
            totalFrames: msg.totalFrames,
          },
        });
        break;
      case "capture.error":
        // The engine finalizes right after this one, so wait for that reply.
        if (msg.code !== "session_limit_exceeded") this.fail(msg.code, msg.message);
        break;
    }
  }

  private fail(code: string, message: string): void {
    this.end({ saved: false, code, message });
  }

  private end(outcome: CaptureOutcome): void {
    if (this.outcome) return;
    this.outcome = outcome;
    clearTimeout(this.timer);
    this.pending = [];
    try {
      this.ws.close();
    } catch {
      // already closed
    }
    this.resolveEnd(outcome);
    this.options.onEnd?.(outcome);
  }
}
