/**
 * grokRealtime.ts — WebSocket proxy: browser ↔ xAI Voice Agent API
 *
 * HOW IT WORKS (for devs reading this):
 *
 * The xAI Realtime API is a persistent WebSocket connection, not a REST call.
 * We cannot open it from the browser directly — the API key would be exposed.
 * Instead, this server acts as a transparent bidirectional proxy:
 *
 *   Browser ──ws──▶ /api/grok-live (this file) ──ws──▶ wss://api.x.ai/v1/realtime
 *
 * Message flow (each direction just passes raw bytes through unchanged):
 *   - Browser sends PCM16 audio chunks as base64 JSON events
 *   - xAI sends back transcribed text deltas and PCM16 audio response chunks
 *   - We add one extra step on open: send a session.update to configure Leo's
 *     voice, personality, and VAD (voice activity detection) settings
 *
 * Why server_vad?
 *   xAI's server-side VAD means xAI itself decides when the user has stopped
 *   speaking and generates a response — no need for us to manage turn detection.
 *
 * BYOK (Bring Your Own Key):
 *   If the client passes ?userKey=<xai_api_key> in the WS URL, we use that
 *   instead of our server-side XAI_API_KEY. The user's key never touches our DB —
 *   it only lives in this connection's scope, and the user's payment still validates
 *   the session. This lets power users bypass xAI's per-account rate limits.
 */

import { WebSocket, WebSocketServer } from "ws";
import type { IncomingMessage } from "http";
import type { Server } from "http";
import { storage } from "../storage";
import { logger } from "../lib/logger";
import {
  defaultAudioConfig,
  handleClientFrame,
  translateUpstreamFrame,
} from "./realtimeProtocol";
import { AudioFormatError, transcodeToPcm16 } from "../lib/audioFormat";

// xAI Realtime API endpoint — model is passed as a query param
// XAI_REALTIME_URL override exists only for local end-to-end tests against a
// fake upstream; leave it unset in production.
const XAI_REALTIME_URL =
  process.env.XAI_REALTIME_URL || "wss://api.x.ai/v1/realtime";

// The voice model. "grok-voice-latest" tracks xAI's current speech-to-speech
// model (grok-voice-3.0 as of Nov 2026). Override with XAI_VOICE_MODEL to pin.
// Do NOT substitute a text model like grok-4 here — it will reject the WS upgrade.
const VOICE_MODEL = process.env.XAI_VOICE_MODEL || "grok-voice-latest";
// Lowercase voice id (ara, eve, leo, rex, sal). Override with XAI_VOICE.
const VOICE = (process.env.XAI_VOICE || "ara").toLowerCase();
// Cap on client frames buffered while the upstream xAI socket is still opening.
const MAX_PENDING_FRAMES = 200;
// Warn the client this long before its session expires (session.expiring).
const EXPIRY_WARNING_MS = 60_000;

/**
 * Send a structured error frame, then close. Render's proxy (and many mobile
 * WebSocket stacks) replace custom close codes/reasons with 1005/1006, so the
 * JSON frame — which arrives before the close frame — is the reliable signal.
 *
 * `retryable: false` means "do not reconnect with this wsUrl"; the client must
 * mint (or renew) a session first.
 */
export function sendErrorAndClose(
  ws: WebSocket,
  closeCode: number,
  error: {
    code: string;
    message: string;
    retryable: boolean;
    expiresAt?: string;
  },
) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(
        JSON.stringify({
          type: "error",
          error: { type: "bridge_error", fatal: true, ...error },
        }),
      );
    } catch {
      // socket died between the check and the send; closing is all that's left
    }
  }
  ws.close(closeCode, error.message.slice(0, 120));
}

export function attachGrokRealtimeProxy(
  server: Server,
  options: { destroyUnknownPaths?: boolean } = {},
) {
  const { destroyUnknownPaths = true } = options;
  // noServer: true means we handle the HTTP→WS upgrade ourselves (below),
  // which lets us share the same HTTP server with Express routes.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_048_576 });

  // Intercept HTTP upgrade requests and hand off only our path to this WSS.
  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    const pathname = req.url?.split("?")[0];
    if (pathname !== "/api/grok-live") {
      if (destroyUnknownPaths) socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", async (clientWs: WebSocket, req: IncomingMessage) => {
    // Must come first: an unhandled socket error would end the process.
    clientWs.on("error", (err) => {
      logger.warn({ err: err.message }, "Client WS error");
    });

    // Capture frames that arrive while we validate the session (async DB
    // lookup) — without this the client's first session.update is lost.
    let bufferedBytes = 0;
    const MAX_BUFFER_BYTES = 2_097_152;
    const earlyFrames: { data: unknown; isBinary: boolean }[] = [];
    const captureEarly = (data: unknown, isBinary: boolean) => {
      const size = Buffer.byteLength(String(data));
      if (
        earlyFrames.length >= MAX_PENDING_FRAMES ||
        bufferedBytes + size > MAX_BUFFER_BYTES
      ) {
        clientWs.close(1009, "Too much pending audio");
        return;
      }
      bufferedBytes += size;
      earlyFrames.push({ data, isBinary });
    };
    clientWs.on("message", captureEarly);

    let url: URL;
    try {
      // Fixed base: the Host header is client-controlled and may not parse.
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      clientWs.close(1008, "Invalid URL");
      return;
    }
    const sessionId = url.searchParams.get("sessionId");

    // BYOK: client may pass their own xAI API key as a query param.
    // We validate it's non-empty but never log or store it.
    const userProvidedKey = url.searchParams.get("userKey") ?? "";

    logger.info(
      { sessionId: sessionId ?? "(none)", usingUserKey: !!userProvidedKey },
      "Leo session connect",
    );

    if (!sessionId) {
      logger.warn(
        { event: "leo_connect_rejected", reason: "missing_session_id" },
        "Leo connect rejected: missing sessionId",
      );
      sendErrorAndClose(clientWs, 4001, {
        code: "missing_session_id",
        message: "Missing sessionId",
        retryable: false,
      });
      return;
    }

    try {
      // Gate every connection behind a paid session row in our DB.
      // No valid session = no xAI access, regardless of what key is used.
      const session = await storage.getSession(sessionId);
      if (clientWs.readyState !== WebSocket.OPEN) return;
      if (!session) {
        logger.warn(
          {
            sessionId,
            event: "leo_connect_rejected",
            reason: "invalid_session",
          },
          "Leo connect rejected: invalid session",
        );
        sendErrorAndClose(clientWs, 4003, {
          code: "invalid_session",
          message: "Invalid session",
          retryable: false,
        });
        return;
      }
      if (session.expiresAt && new Date() > session.expiresAt) {
        logger.warn(
          {
            sessionId,
            event: "leo_connect_rejected",
            reason: "session_expired",
            expiresAt: session.expiresAt,
          },
          "Leo connect rejected: session expired",
        );
        sendErrorAndClose(clientWs, 4003, {
          code: "session_expired",
          message: "Session expired. Create a new session.",
          retryable: false,
          expiresAt: session.expiresAt.toISOString(),
        });
        return;
      }

      let currentExpiry: Date | null = session.expiresAt ?? null;

      // Key resolution: user-supplied key wins over server key.
      // If neither exists, close with a clear error.
      const xaiKey = userProvidedKey || process.env.XAI_API_KEY;
      if (!xaiKey) {
        sendErrorAndClose(clientWs, 4503, {
          code: "provider_not_configured",
          message: "xAI API key not configured",
          retryable: false,
        });
        return;
      }

      const connectUrl = `${XAI_REALTIME_URL}?model=${encodeURIComponent(VOICE_MODEL)}`;
      logger.info(
        { sessionId, usingUserKey: !!userProvidedKey },
        "Opening xAI Realtime WebSocket",
      );

      // Open the upstream connection to xAI.
      // The Authorization header carries the API key (Bearer token scheme).
      const pendingFrames: (string | Buffer)[] = [];
      const xaiWs = new WebSocket(connectUrl, {
        headers: { Authorization: `Bearer ${xaiKey}` },
        handshakeTimeout: 45_000,
      });

      xaiWs.on("open", () => {
        if (clientWs.readyState !== WebSocket.OPEN) {
          xaiWs.close();
          return;
        }
        logger.info(
          { sessionId },
          "xAI Realtime connected — sending session config",
        );

        // session.update configures Leo's personality and audio settings
        // (current xAI schema: audio.input/output.format, lowercase voice).
        // Clients may send their own session.update afterwards; the proxy
        // normalizes those too (see realtimeProtocol.ts).
        xaiWs.send(
          JSON.stringify({
            type: "session.update",
            session: {
              voice: VOICE,
              audio: defaultAudioConfig(),
              turn_detection: {
                type: "server_vad",
                threshold: 0.5,
                prefix_padding_ms: 300,
                silence_duration_ms: 600,
              },
              instructions:
                "You are Leo, a warm, curious, and expressive AI. You are experiencing live audio and real-time vision through a user's device. React naturally and conversationally. Keep responses concise and human. You are talking directly with your closest friend.",
            },
          }),
        );

        // Flush anything the client sent while we were connecting upstream
        // (e.g. the Expo app's session.update, sent the moment its socket opens).
        for (const frame of pendingFrames.splice(0)) xaiWs.send(frame);

        // Tell the client the connection is ready.
        // ConversationFeed.tsx listens for this to switch status → "connected".
        if (clientWs.readyState === WebSocket.OPEN)
          clientWs.send(
            JSON.stringify({
              type: "connected",
              sessionId,
              expiresAt: currentExpiry?.toISOString() ?? null,
            }),
          );
      });

      xaiWs.on("error", (err) => {
        logger.error(
          { err, sessionId },
          "xAI Realtime error — closing client connection",
        );
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(
            JSON.stringify({
              type: "error",
              message: `xAI connection error: ${err.message}`,
            }),
          );
          clientWs.close(1011, "xAI connection error");
        }
      });

      // ── Transparent bidirectional proxy ───────────────────────────────────
      // We pass raw bytes in both directions without inspecting or modifying them.
      // xAI's event protocol (input_audio_buffer.append, response.audio.delta, etc.)
      // is documented at: https://docs.x.ai/docs/guides/live

      // xAI → client: relay all events, renaming current event names to the
      // legacy ones our clients listen for (response.audio.delta, etc.).
      xaiWs.on("message", (data, isBinary) => {
        if (clientWs.readyState !== WebSocket.OPEN) return;
        if (isBinary) {
          clientWs.send(data as Buffer);
          return;
        }
        clientWs.send(translateUpstreamFrame(data.toString()));
      });

      // client → xAI: answer keep-alive pings locally, normalize session.update
      // and WAV-wrapped audio, then relay. Frames that arrive before the
      // upstream socket is open are queued instead of silently dropped.
      const sendClientError = (code: string, message: string) => {
        if (clientWs.readyState === WebSocket.OPEN)
          clientWs.send(
            JSON.stringify({
              type: "error",
              error: { type: "invalid_request_error", code, message },
            }),
          );
      };
      // Frames are processed strictly in order; compressed audio is
      // transcoded asynchronously without letting later frames overtake it.
      let clientChain: Promise<void> = Promise.resolve();
      const onClientMessage = (data: unknown, isBinary: boolean) => {
        clientChain = clientChain
          .then(() => processClientMessage(data, isBinary))
          .catch((err) => {
            logger.error({ err, sessionId }, "Client frame processing failed");
          });
      };
      const processClientMessage = async (data: unknown, isBinary: boolean) => {
        if (clientWs.readyState !== WebSocket.OPEN) return;
        let payload: string | Buffer = data as Buffer;
        if (!isBinary) {
          const action = handleClientFrame(String(data));
          if (action.kind === "pong") {
            if (clientWs.readyState === WebSocket.OPEN)
              clientWs.send(JSON.stringify({ type: "pong" }));
            return;
          }
          if (action.kind === "drop") return;
          if (action.kind === "error") {
            sendClientError(action.code ?? "invalid_request", action.message);
            return;
          }
          if (action.kind === "transcode") {
            try {
              const pcm = await transcodeToPcm16(action.audio, action.container);
              action.message.audio = pcm.toString("base64");
              payload = JSON.stringify(action.message);
            } catch (err) {
              const code =
                err instanceof AudioFormatError ? err.code : "decode_failed";
              logger.warn(
                { sessionId, container: action.container, code },
                "Realtime audio transcode failed",
              );
              sendClientError(
                code,
                err instanceof Error ? err.message : "Could not decode audio",
              );
              return;
            }
            if (clientWs.readyState !== WebSocket.OPEN) return;
          } else {
            payload = action.payload;
          }
        }
        if (xaiWs.readyState === WebSocket.OPEN) {
          xaiWs.send(payload);
        } else if (
          xaiWs.readyState === WebSocket.CONNECTING &&
          pendingFrames.length < MAX_PENDING_FRAMES
        ) {
          if (bufferedBytes + Buffer.byteLength(payload) > MAX_BUFFER_BYTES) {
            clientWs.close(1009, "Too much pending audio");
            return;
          }
          bufferedBytes += Buffer.byteLength(payload);
          pendingFrames.push(payload);
        }
      };
      clientWs.off("message", captureEarly);
      clientWs.on("message", onClientMessage);
      bufferedBytes = 0;
      for (const f of earlyFrames.splice(0))
        onClientMessage(f.data, f.isBinary);

      // ── Expiry ────────────────────────────────────────────────────────────
      // 60 s before expiry: {type:"session.expiring"} so the client can renew.
      // At expiry: re-read the row (POST /api/bridge/session/:id/renew may have
      // extended it). Extended → {type:"session.renewed"} and keep going;
      // otherwise a fatal session_expired error frame, then close 4003.
      let expiryTimer: ReturnType<typeof setTimeout> | null = null;
      let warningTimer: ReturnType<typeof setTimeout> | null = null;
      const clearExpiryTimers = () => {
        if (expiryTimer) clearTimeout(expiryTimer);
        if (warningTimer) clearTimeout(warningTimer);
        expiryTimer = warningTimer = null;
      };
      const expireNow = (expiresAt: Date) => {
        sendErrorAndClose(clientWs, 4003, {
          code: "session_expired",
          message: "Session expired. Create a new session.",
          retryable: false,
          expiresAt: expiresAt.toISOString(),
        });
        if (xaiWs.readyState < WebSocket.CLOSING) xaiWs.close();
      };
      const scheduleExpiry = (expiresAt: Date) => {
        clearExpiryTimers();
        const ms = expiresAt.getTime() - Date.now();
        const clamp = (n: number) => Math.max(0, Math.min(2_147_483_647, n));
        if (ms > EXPIRY_WARNING_MS) {
          warningTimer = setTimeout(() => {
            if (clientWs.readyState === WebSocket.OPEN)
              clientWs.send(
                JSON.stringify({
                  type: "session.expiring",
                  sessionId,
                  expiresAt: expiresAt.toISOString(),
                  secondsRemaining: Math.max(
                    0,
                    Math.round((expiresAt.getTime() - Date.now()) / 1000),
                  ),
                }),
              );
          }, clamp(ms - EXPIRY_WARNING_MS));
          warningTimer.unref();
        }
        expiryTimer = setTimeout(async () => {
          let latest: Date | null | undefined = expiresAt;
          try {
            latest = (await storage.getSession(sessionId))?.expiresAt;
          } catch (err) {
            logger.warn({ err, sessionId }, "Expiry re-check failed; expiring");
          }
          if (clientWs.readyState !== WebSocket.OPEN) return;
          if (latest && latest.getTime() > Date.now() + 1_000) {
            currentExpiry = latest;
            clientWs.send(
              JSON.stringify({
                type: "session.renewed",
                sessionId,
                expiresAt: latest.toISOString(),
              }),
            );
            scheduleExpiry(latest);
            return;
          }
          if (latest === null) {
            // Row now has no expiry (e.g. converted to a monthly plan).
            currentExpiry = null;
            return;
          }
          expireNow(latest ?? expiresAt);
        }, clamp(ms));
        expiryTimer.unref();
      };
      if (currentExpiry) scheduleExpiry(currentExpiry);

      // ── Teardown ──────────────────────────────────────────────────────────
      // When either side closes, close the other. Code 1000 = clean close.

      xaiWs.on("close", (code, reason) => {
        logger.info(
          { code, reason: reason.toString(), sessionId },
          "xAI Realtime closed",
        );
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
      });

      clientWs.on("close", (code, reason) => {
        clearExpiryTimers();
        pendingFrames.length = 0;
        const clean = code === 1000;
        if (!clean) {
          logger.warn(
            {
              sessionId,
              code,
              reason: reason.toString(),
              event: "leo_client_disconnect_abnormal",
            },
            "Leo client disconnected abnormally",
          );
        } else {
          logger.info(
            { sessionId, code, event: "leo_client_disconnect" },
            "Leo client disconnected cleanly",
          );
        }
        if (xaiWs.readyState < WebSocket.CLOSING) xaiWs.close();
      });

      clientWs.on("error", () => {
        if (xaiWs.readyState < WebSocket.CLOSING) xaiWs.close();
      });
    } catch (err: any) {
      logger.error({ err }, "Realtime proxy setup error");
      // Usually the session database is unreachable — worth retrying later.
      sendErrorAndClose(clientWs, 4500, {
        code: "server_unavailable",
        message: "Session setup failed (database unreachable?). Retry shortly.",
        retryable: true,
      });
    }
  });

  logger.info("Grok Realtime WebSocket proxy ready at /api/grok-live");
}
