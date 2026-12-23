/**
 * captureStream.ts — WebSocket endpoint for raw PCM16 live audio capture.
 *
 * Path: /api/capture-stream
 *
 * Protocol:
 *   1. Client sends JSON: { type: "capture.start", sessionId, sampleRate, channels: 1, encoding: "pcm_s16le" }
 *      Server responds:   { type: "capture.started", sessionId, sampleRate, channels: 1, encoding: "pcm_s16le" }
 *   2. Client sends binary IZP1 frames (16-byte LE header + raw PCM16 mono payload).
 *      Server validates each frame, appends PCM bytes to the session WAV file, and responds:
 *      { type: "capture.ack", seq, receivedFrames, receivedBytes }
 *   3. Client sends JSON: { type: "capture.stop" } (or disconnects).
 *      Server patches the 44-byte RIFF/WAVE header with final byte length, closes the file, and responds:
 *      { type: "capture.finalized", sessionId, wavFileName, totalFrames, totalBytes, durationSeconds, sampleRate }
 *
 * capture.start needs a valid engine session. Every recording gets a new captureId,
 * so one recording can never overwrite another. { type: "capture.listeners", count }
 * is sent whenever the number of live listeners changes.
 *
 * No external AI/paid API calls are made here.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  DEFAULT_SAMPLE_RATE,
  FrameValidationError,
  decodePcmFrame,
  encodeWavHeader,
  isValidSampleRate,
  type CaptureServerMessage,
} from "@iznite-sensory/capture";
import { logger } from "../lib/logger";
import { authorizeSession, requestIp } from "../lib/captureAccess";
import { captureWavFileName } from "../lib/captureFiles";
import {
  captureDir,
  captureHub,
  captureWavPath,
  saveCaptureRecord,
  sweepCaptureDir,
  type CaptureRecord,
} from "../lib/captureStore";

export const CAPTURE_STREAM_PATH = "/api/capture-stream";
const DEFAULT_MAX_SESSION_BYTES = 50 * 1024 * 1024; // 50 MB (~17 min @ 24 kHz mono)

const DEFAULT_MAX_DIR_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_DURATION_MS = 20 * 60 * 1000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_START_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONNECTIONS = 20;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 5;

export interface CaptureStreamOptions {
  /** Most bytes the capture folder may hold, counting space reserved for live captures. */
  maxDirBytes?: number;
  /** Longest a single capture may run. */
  maxDurationMs?: number;
  /** Finish a capture when no message arrives for this long. */
  idleTimeoutMs?: number;
  /** Close a connection that has no capture running for this long. */
  startTimeoutMs?: number;
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  /** Directory where per-session WAV files are written. */
  outputDir?: string;
  /** Maximum PCM payload bytes accepted per session. */
  maxSessionBytes?: number;
  /** Whether to destroy upgrade sockets for non-matching paths. Default: true. */
  destroyUnknownPaths?: boolean;
  /** Optional hook invoked after a non-empty capture session WAV is finalized. */
  onSessionFinalized?: (info: {
    sessionId: string;
    wavFilePath: string;
    durationSeconds: number;
    sampleRate: number;
  }) => void | Promise<void>;
}

interface ActiveCaptureSession {
  sessionId: string;
  record: CaptureRecord;
  sampleRate: number;
  channels: 1;
  wavFileName: string;
  wavFilePath: string;
  fileHandle: FileHandle;
  receivedFrames: number;
  receivedBytes: number;
  finalized: boolean;
}

function sendJson(ws: WebSocket, msg: CaptureServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function sendError(ws: WebSocket, code: string, message: string): void {
  sendJson(ws, { type: "capture.error", code, message });
}

function toUint8Array(data: WebSocket.RawData): Uint8Array {
  if (Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    const buf = Buffer.concat(data);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return new Uint8Array(data);
}

export function attachCaptureStreamServer(
  server: Server,
  options: CaptureStreamOptions = {},
) {
  const outputDir = captureDir(options.outputDir);
  const maxDirBytes = options.maxDirBytes ?? DEFAULT_MAX_DIR_BYTES;
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxPerIp = options.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP;
  const connectionsByIp = new Map<string, number>();
  /** Sessions with a capture running or starting: one at a time each. */
  const busySessions = new Set<string>();
  const maxSessionBytes = options.maxSessionBytes ?? DEFAULT_MAX_SESSION_BYTES;
  const destroyUnknownPaths = options.destroyUnknownPaths ?? true;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    const pathname = req.url?.split("?")[0];
    if (pathname !== CAPTURE_STREAM_PATH) {
      if (destroyUnknownPaths) socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    // Must come first: an unhandled socket error would end the process.
    ws.on("error", (err) => logger.warn({ err: err.message }, "Capture socket error"));

    const ip = requestIp(req);
    const ipCount = connectionsByIp.get(ip) ?? 0;
    if (wss.clients.size > maxConnections || ipCount >= maxPerIp) {
      sendError(ws, "too_many_connections", "Too many capture connections. Try again later.");
      ws.close(1013, "Too many connections");
      return;
    }
    connectionsByIp.set(ip, ipCount + 1);

    let timer: NodeJS.Timeout | undefined;
    let durationTimer: NodeJS.Timeout | undefined;
    const endWith = (code: number, reason: string) => {
      queue = queue
        .then(() => finalizeSession(true))
        .catch((err) => logger.error({ err }, "Capture timeout cleanup error"))
        .then(() => ws.close(code, reason));
    };
    const armTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => endWith(4008, "Capture timed out"),
        session ? idleTimeoutMs : startTimeoutMs,
      );
    };
    const unsubscribe = captureHub.subscribe({
      listeners: (captureId, count) => {
        if (session?.record.captureId === captureId) {
          sendJson(ws, { type: "capture.listeners", count });
        }
      },
    });

    let session: ActiveCaptureSession | null = null;
    // Serialize all async file I/O per connection so frames stay ordered and
    // finalization waits for pending writes.
    let queue: Promise<void> = Promise.resolve();

    const finalizeSession = async (notifyClient: boolean): Promise<void> => {
      if (!session || session.finalized) return;
      session.finalized = true;
      const current = session;
      session = null;
      clearTimeout(durationTimer);

      const durationSeconds = Number(
        (current.receivedBytes / (current.sampleRate * 2 * current.channels)).toFixed(3),
      );
      const record: CaptureRecord = {
        ...current.record,
        endedAt: new Date().toISOString(),
        totalFrames: current.receivedFrames,
        totalBytes: current.receivedBytes,
        durationSeconds,
      };
      let saved = false;
      try {
        const finalHeader = encodeWavHeader(
          current.receivedBytes,
          current.sampleRate,
          current.channels,
          16,
        );
        await current.fileHandle.write(finalHeader, 0, finalHeader.byteLength, 0);
        await saveCaptureRecord(outputDir, record);
        saved = true;
      } catch (err) {
        logger.error({ err, captureId: record.captureId }, "Failed to finalize capture");
      } finally {
        try {
          await current.fileHandle.close();
        } catch {
          // ignore close errors
        }
        busySessions.delete(record.sessionKey);
        captureHub.stop(record);
      }
      if (!saved) {
        if (notifyClient) sendError(ws, "finalize_failed", "The recording could not be saved");
        return;
      }

      logger.info(
        {
          captureId: record.captureId,
          totalFrames: current.receivedFrames,
          totalBytes: current.receivedBytes,
          sampleRate: current.sampleRate,
        },
        "Capture session finalized",
      );

      if (notifyClient) {
        sendJson(ws, {
          type: "capture.finalized",
          sessionId: current.sessionId,
          captureId: record.captureId,
          wavFileName: current.wavFileName,
          totalFrames: current.receivedFrames,
          totalBytes: current.receivedBytes,
          durationSeconds,
          sampleRate: current.sampleRate,
        });
      }

      if (options.onSessionFinalized && current.receivedBytes > 0) {
        try {
          await options.onSessionFinalized({
            sessionId: current.sessionId,
            wavFilePath: current.wavFilePath,
            durationSeconds,
            sampleRate: current.sampleRate,
          });
        } catch (err) {
          logger.error({ err, captureId: record.captureId }, "onSessionFinalized hook failed");
        }
      }
    };

    const handleControlMessage = async (rawText: string): Promise<void> => {
      let parsed: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(rawText);
        if (!value || typeof value !== "object") throw new Error("not an object");
        parsed = value as Record<string, unknown>;
      } catch {
        sendError(ws, "invalid_json", "Control message must be a JSON object");
        return;
      }

      if (parsed.type === "capture.start") {
        if (session) {
          sendError(ws, "session_already_active", "Capture session is already active");
          return;
        }

        const sampleRate =
          parsed.sampleRate === undefined ? DEFAULT_SAMPLE_RATE : Number(parsed.sampleRate);
        const channels = parsed.channels === undefined ? 1 : Number(parsed.channels);
        const encoding = parsed.encoding === undefined ? "pcm_s16le" : parsed.encoding;

        if (!isValidSampleRate(sampleRate)) {
          sendError(ws, "invalid_sample_rate", `Unsupported sampleRate: ${String(parsed.sampleRate)}`);
          return;
        }
        if (channels !== 1) {
          sendError(ws, "invalid_channels", "Only mono (1 channel) PCM is supported");
          return;
        }
        if (encoding !== "pcm_s16le") {
          sendError(ws, "invalid_encoding", "Only pcm_s16le encoding is supported");
          return;
        }

        const access = await authorizeSession(parsed.sessionId, ip);
        if (!access.ok) {
          sendError(ws, access.code, access.message);
          ws.close(4003, "Not authorized");
          return;
        }
        if (busySessions.has(access.sessionKey)) {
          sendError(ws, "capture_in_progress", "This session is already recording");
          ws.close(4009, "Already recording");
          return;
        }

        const sessionId = String(parsed.sessionId);
        const captureId = randomUUID();
        const wavFileName = captureWavFileName(captureId);
        const wavFilePath = captureWavPath(outputDir, captureId);
        let fileHandle: FileHandle | undefined;
        busySessions.add(access.sessionKey);
        try {
          await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
          const used = await sweepCaptureDir(outputDir, captureHub);
          // Reserve a full recording for each capture running or starting.
          if (used + busySessions.size * maxSessionBytes > maxDirBytes) {
            busySessions.delete(access.sessionKey);
            sendError(ws, "storage_full", "Recording storage is full. Try again later.");
            ws.close(1013, "Storage full");
            return;
          }
          fileHandle = await fs.open(wavFilePath, "wx", 0o600);
          const placeholderHeader = encodeWavHeader(0, sampleRate, 1, 16);
          await fileHandle.write(placeholderHeader, 0, placeholderHeader.byteLength, 0);
        } catch (err) {
          busySessions.delete(access.sessionKey);
          await fileHandle?.close().catch(() => {});
          throw err;
        }

        const record: CaptureRecord = {
          captureId,
          sampleRate,
          channels: 1,
          encoding: "pcm_s16le",
          startedAt: new Date().toISOString(),
          sessionKey: access.sessionKey,
          kind: access.kind,
          endedAt: null,
          totalFrames: 0,
          totalBytes: 0,
          durationSeconds: 0,
        };
        session = {
          sessionId,
          record,
          sampleRate,
          channels: 1,
          wavFileName,
          wavFilePath,
          fileHandle,
          receivedFrames: 0,
          receivedBytes: 0,
          finalized: false,
        };

        durationTimer = setTimeout(() => endWith(1000, "Capture time limit reached"), maxDurationMs);
        armTimer();
        logger.info({ captureId, sampleRate }, "Capture session started");
        captureHub.start(record);
        sendJson(ws, {
          type: "capture.started",
          sessionId,
          captureId,
          listeners: captureHub.listeners(captureId),
          sampleRate,
          channels: 1,
          encoding: "pcm_s16le",
        });
        return;
      }

      if (parsed.type === "capture.stop") {
        if (!session) {
          sendError(ws, "no_active_session", "No active capture session to stop");
          return;
        }
        await finalizeSession(true);
        return;
      }

      sendError(ws, "unknown_message_type", `Unknown message type: ${String(parsed.type)}`);
    };

    const handleBinaryFrame = async (bytes: Uint8Array): Promise<void> => {
      if (!session) {
        sendError(ws, "session_not_started", "Send capture.start before audio frames");
        return;
      }

      let frame;
      try {
        frame = decodePcmFrame(bytes);
      } catch (err) {
        const code = err instanceof FrameValidationError ? err.code : "invalid_frame";
        const message = err instanceof Error ? err.message : "Invalid PCM frame";
        sendError(ws, code, message);
        return;
      }

      if (frame.sampleRate !== session.sampleRate) {
        sendError(
          ws,
          "sample_rate_mismatch",
          `Frame sampleRate ${frame.sampleRate} does not match session sampleRate ${session.sampleRate}`,
        );
        return;
      }

      if (session.receivedBytes + frame.pcmBytes.byteLength > maxSessionBytes) {
        sendError(ws, "session_limit_exceeded", "Maximum capture session size reached");
        await finalizeSession(true);
        ws.close(1009, "Session size limit reached");
        return;
      }

      const writeOffset = 44 + session.receivedBytes;
      await session.fileHandle.write(
        frame.pcmBytes,
        0,
        frame.pcmBytes.byteLength,
        writeOffset,
      );

      session.receivedFrames += 1;
      session.receivedBytes += frame.pcmBytes.byteLength;
      captureHub.frame(session.record.captureId, bytes);

      sendJson(ws, {
        type: "capture.ack",
        seq: frame.seq,
        receivedFrames: session.receivedFrames,
        receivedBytes: session.receivedBytes,
      });
    };

    armTimer();
    ws.on("message", (data, isBinary) => {
      // Before a capture starts, messages do not extend the deadline.
      if (session) armTimer();
      queue = queue
        .then(async () => {
          if (ws.readyState !== WebSocket.OPEN && !session) return;
          if (isBinary) {
            await handleBinaryFrame(toUint8Array(data));
          } else {
            await handleControlMessage(String(data));
          }
        })
        .catch((err) => {
          logger.error({ err }, "Capture stream message error");
          sendError(ws, "internal_error", "Failed to process capture message");
        });
    });

    ws.on("close", () => {
      clearTimeout(timer);
      const left = (connectionsByIp.get(ip) ?? 1) - 1;
      if (left > 0) connectionsByIp.set(ip, left);
      else connectionsByIp.delete(ip);
      queue = queue
        .then(() => finalizeSession(false))
        .catch((err) => logger.error({ err }, "Capture stream close cleanup error"))
        .finally(() => {
          clearTimeout(durationTimer);
          unsubscribe();
        });
    });
  });

  return wss;
}
