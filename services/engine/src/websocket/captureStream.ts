/**
 * captureStream.ts — WebSocket endpoint for raw PCM16 live audio capture.
 *
 * Path: /api/capture-stream
 *
 * Protocol:
 *   1. Client sends JSON: { type: "capture.start", sessionId?, sampleRate, channels: 1, encoding: "pcm_s16le" }
 *      Server responds:   { type: "capture.started", sessionId, sampleRate, channels: 1, encoding: "pcm_s16le" }
 *   2. Client sends binary IZP1 frames (16-byte LE header + raw PCM16 mono payload).
 *      Server validates each frame, appends PCM bytes to the session WAV file, and responds:
 *      { type: "capture.ack", seq, receivedFrames, receivedBytes }
 *   3. Client sends JSON: { type: "capture.stop" } (or disconnects).
 *      Server patches the 44-byte RIFF/WAVE header with final byte length, closes the file, and responds:
 *      { type: "capture.finalized", sessionId, wavFileName, totalFrames, totalBytes, durationSeconds, sampleRate }
 *
 * No external AI/paid API calls are made here.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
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
import { captureWavFileName } from "../lib/captureFiles";

export const CAPTURE_STREAM_PATH = "/api/capture-stream";
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_MAX_SESSION_BYTES = 50 * 1024 * 1024; // 50 MB (~17 min @ 24 kHz mono)

export interface CaptureStreamOptions {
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
  const outputDir =
    options.outputDir ||
    process.env.CAPTURE_OUTPUT_DIR ||
    path.join(os.tmpdir(), "iznite-capture");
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

  wss.on("connection", (ws: WebSocket) => {
    let session: ActiveCaptureSession | null = null;
    // Serialize all async file I/O per connection so frames stay ordered and
    // finalization waits for pending writes.
    let queue: Promise<void> = Promise.resolve();

    const finalizeSession = async (notifyClient: boolean): Promise<void> => {
      if (!session || session.finalized) return;
      session.finalized = true;
      const current = session;
      session = null;

      try {
        const finalHeader = encodeWavHeader(
          current.receivedBytes,
          current.sampleRate,
          current.channels,
          16,
        );
        await current.fileHandle.write(finalHeader, 0, finalHeader.byteLength, 0);
      } catch (err) {
        logger.error({ err, sessionId: current.sessionId }, "Failed to finalize WAV header");
      } finally {
        try {
          await current.fileHandle.close();
        } catch {
          // ignore close errors
        }
      }

      const durationSeconds =
        current.sampleRate > 0
          ? current.receivedBytes / (current.sampleRate * 2 * current.channels)
          : 0;

      logger.info(
        {
          sessionId: current.sessionId,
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
          wavFileName: current.wavFileName,
          totalFrames: current.receivedFrames,
          totalBytes: current.receivedBytes,
          durationSeconds: Number(durationSeconds.toFixed(3)),
          sampleRate: current.sampleRate,
        });
      }

      if (options.onSessionFinalized && current.receivedBytes > 0) {
        try {
          await options.onSessionFinalized({
            sessionId: current.sessionId,
            wavFilePath: current.wavFilePath,
            durationSeconds: Number(durationSeconds.toFixed(3)),
            sampleRate: current.sampleRate,
          });
        } catch (err) {
          logger.error({ err, sessionId: current.sessionId }, "onSessionFinalized hook failed");
        }
      }
    };

    const handleControlMessage = async (rawText: string): Promise<void> => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        sendError(ws, "invalid_json", "Control message must be valid JSON");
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

        let sessionId: string;
        if (parsed.sessionId === undefined || parsed.sessionId === "") {
          sessionId = randomUUID();
        } else if (typeof parsed.sessionId === "string" && SESSION_ID_RE.test(parsed.sessionId)) {
          sessionId = parsed.sessionId;
        } else {
          sendError(ws, "invalid_session_id", "sessionId must match [a-zA-Z0-9_-]{1,64}");
          return;
        }

        await fs.mkdir(outputDir, { recursive: true });
        const wavFileName = captureWavFileName(sessionId);
        const wavFilePath = path.join(outputDir, wavFileName);
        const fileHandle = await fs.open(wavFilePath, "w+", 0o600);
        const placeholderHeader = encodeWavHeader(0, sampleRate, 1, 16);
        await fileHandle.write(placeholderHeader, 0, placeholderHeader.byteLength, 0);

        session = {
          sessionId,
          sampleRate,
          channels: 1,
          wavFileName,
          wavFilePath,
          fileHandle,
          receivedFrames: 0,
          receivedBytes: 0,
          finalized: false,
        };

        logger.info({ sessionId, sampleRate }, "Capture session started");
        sendJson(ws, {
          type: "capture.started",
          sessionId,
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

      sendJson(ws, {
        type: "capture.ack",
        seq: frame.seq,
        receivedFrames: session.receivedFrames,
        receivedBytes: session.receivedBytes,
      });
    };

    ws.on("message", (data, isBinary) => {
      queue = queue
        .then(async () => {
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
      queue = queue
        .then(() => finalizeSession(false))
        .catch((err) => logger.error({ err }, "Capture stream close cleanup error"));
    });
  });

  return wss;
}
