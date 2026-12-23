/**
 * captureListen.ts — live raw audio for AI agents and users.
 *
 * Path: /api/listen  (optional ?captureId=<id> to hear only that capture)
 * Auth: Authorization: Bearer <credential>, checked before the upgrade completes.
 *
 * An agent can stay connected with nothing recording. When a capture starts it
 * receives the audio with no action from the user.
 *
 * Server to client JSON:
 *   { type: "listen.ready", captures }        captures already recording
 *   { type: "capture.started", capture }
 *   { type: "listen.following", captureId }   binary frames after this belong to captureId
 *   { type: "capture.stopped", capture }      the WAV can be downloaded now
 * Binary messages are the device's IZP1 frames, unchanged. One capture is
 * followed at a time, so frames from two captures never mix.
 */

import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { authorizeListener, canHear, type CaptureAccess } from "../lib/captureAccess";
import { captureHub, publicCapture, type CaptureRecord } from "../lib/captureStore";
import { logger } from "../lib/logger";

export const LISTEN_PATH = "/api/listen";
const MAX_LISTENERS = 20;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const PING_INTERVAL_MS = 25_000;

function reject(socket: Duplex, status: number, code: string, retryAfter?: number): void {
  const body = JSON.stringify({ code });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Error"}\r\n` +
      "Connection: close\r\nContent-Type: application/json\r\n" +
      (retryAfter ? `Retry-After: ${retryAfter}\r\n` : "") +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export function attachCaptureListenServer(
  server: Server,
  options: { destroyUnknownPaths?: boolean; maxListeners?: number; pingIntervalMs?: number } = {},
) {
  const maxListeners = options.maxListeners ?? MAX_LISTENERS;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    const [pathname, query] = (req.url ?? "").split("?");
    if (pathname !== LISTEN_PATH) {
      if (options.destroyUnknownPaths ?? true) socket.destroy();
      return;
    }
    socket.on("error", () => socket.destroy());
    void (async () => {
      const access = await authorizeListener(req);
      if (!access.ok) return reject(socket, access.status, access.code, access.retryAfter);
      if (wss.clients.size >= maxListeners) return reject(socket, 503, "too_many_listeners");
      if (socket.destroyed) return;
      const only = new URLSearchParams(query ?? "").get("captureId");
      wss.handleUpgrade(req, socket, head, (ws) => serve(ws, access, only));
    })().catch((err) => {
      logger.error({ err }, "Listener connection failed");
      if (!socket.destroyed) reject(socket, 500, "server_error");
    });
  });

  function serve(ws: WebSocket, access: CaptureAccess, only: string | null): void {
    let following: string | null = null;
    let alive = true;

    const send = (msg: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };
    const wanted = (r: CaptureRecord) =>
      canHear(access, r) && (!only || r.captureId === only);
    const follow = (r: CaptureRecord | undefined) => {
      following = r?.captureId ?? null;
      if (!r) return;
      send({ type: "listen.following", captureId: r.captureId });
      captureHub.addListener(r.captureId, 1);
    };
    const current = () => [...captureHub.active.values()].filter(wanted);

    const unsubscribe = captureHub.subscribe({
      start: (r) => {
        if (!wanted(r)) return;
        send({ type: "capture.started", capture: publicCapture(r, true) });
        if (!following) follow(r);
      },
      frame: (captureId, packet) => {
        if (captureId !== following || ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
          // Close rather than silently drop audio. The full WAV is still available.
          ws.close(1013, "Listener too slow");
          return;
        }
        ws.send(packet, { binary: true });
      },
      stop: (r) => {
        if (!wanted(r)) return;
        send({ type: "capture.stopped", capture: publicCapture(r, false) });
        if (following === r.captureId) follow(current()[0]);
      },
    });

    const ping = setInterval(() => {
      if (access.expiresAt && new Date() > access.expiresAt) {
        ws.close(4003, "Session expired");
        return;
      }
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, options.pingIntervalMs ?? PING_INTERVAL_MS);
    ping.unref();

    ws.on("pong", () => {
      alive = true;
    });
    ws.on("error", (err) => logger.warn({ err: err.message }, "Listener socket error"));
    ws.on("close", () => {
      clearInterval(ping);
      unsubscribe();
      if (following) captureHub.addListener(following, -1);
      logger.info({ role: access.role }, "Capture listener disconnected");
    });

    logger.info({ role: access.role }, "Capture listener connected");
    send({ type: "listen.ready", captures: current().map((r) => publicCapture(r, true)) });
    follow(current()[0]);
  }

  return wss;
}
