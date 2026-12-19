import { normalizeApiOrigin } from "@iznite-sensory/audio-core";
/**
 * bridge.ts — Trusted external app session creation (Middleman / Middlemain)
 *
 * Allows a bridge app (e.g. a Leo testing harness or a sibling AI project)
 * to create a paid session without going through the payment system. Gated behind a
 * shared secret key (BRIDGE_API_KEY env var).
 *
 * Endpoints (all JSON; see INTEGRATION.md in the handoff for the full contract):
 *   POST /api/bridge/session              { apiKey, tier?, durationMinutes? }
 *     → 201 { sessionId, tier, expiresAt, expiresInSeconds, serverTime,
 *             durationMinutes, wsUrl, visionUrl, analyzeUrl, renewUrl, warmupUrl }
 *   POST /api/bridge/session/:id/renew    { apiKey, durationMinutes? }
 *     → 200 { sessionId, expiresAt, expiresInSeconds, serverTime, durationMinutes }
 *     → 410 { code: "session_expired" } once expired: mint a new session instead
 *
 * Errors always carry a machine-readable `code`:
 *   400 invalid_request · 401 invalid_api_key · 404 not_found / unknown_session
 *   403 not_bridge_session · 410 session_expired · 500 db_unavailable
 *
 * Security notes:
 *   - Only active if BRIDGE_API_KEY is set in env (404 otherwise)
 *   - Key should be kept server-side in the bridge app — never expose to clients
 *   - Sessions created here are tracked in paid_sessions same as Whop sessions
 *   - Only bridge-created sessions can be renewed through the bridge key
 */

import { createHash, timingSafeEqual } from "crypto";
import { Router, type Request, type Response } from "express";
import { storage } from "../storage";
import { logger } from "../lib/logger";
import { FailureLimiter, clientIp } from "../lib/clientIp";

/** 10 wrong keys per client per 15 min, then 429 (the key itself is 256-bit). */
export const bridgeKeyFailures = new FailureLimiter(10, 15 * 60 * 1000);

const router = Router();

const VALID_TIERS = new Set([
  "audio-monthly",
  "full-monthly",
  "audio-session",
  "full-session",
]);

const BRIDGE_PREFIX = "bridge_";

/** Validate the bridge key. Writes the error response and returns false on failure. */
function checkBridgeKey(req: Request, res: Response): boolean {
  const bridgeKey = process.env.BRIDGE_API_KEY;
  // If BRIDGE_API_KEY is not configured, these endpoints don't exist
  if (!bridgeKey) {
    res.status(404).json({ error: "Not found", code: "not_found" });
    return false;
  }
  const ip = clientIp(req);
  const retryAfter = bridgeKeyFailures.retryAfter(ip);
  if (retryAfter) {
    res.setHeader("Retry-After", String(retryAfter));
    res.status(429).json({ error: "Too many invalid API keys. Try again later.", code: "rate_limited" });
    return false;
  }
  const { apiKey } = (req.body ?? {}) as { apiKey?: unknown };
  if (typeof apiKey !== "string" || !apiKey) {
    res.status(400).json({ error: "apiKey is required", code: "invalid_request" });
    return false;
  }
  // Timing-safe comparison on fixed-length digests (no length leak either).
  const safeEqual = timingSafeEqual(
    createHash("sha256").update(apiKey).digest(),
    createHash("sha256").update(bridgeKey).digest(),
  );
  if (!safeEqual) {
    bridgeKeyFailures.fail(ip);
    logger.warn({ ip }, "Bridge session: invalid API key");
    res.status(401).json({ error: "Invalid API key", code: "invalid_api_key" });
    return false;
  }
  bridgeKeyFailures.succeed(ip);
  return true;
}

function resolveDuration(value: unknown): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= 480
    ? Math.floor(value)
    : 30;
}

function timing(expiresAt: Date) {
  const now = Date.now();
  return {
    expiresAt: expiresAt.toISOString(),
    expiresInSeconds: Math.max(0, Math.floor((expiresAt.getTime() - now) / 1000)),
    // Lets clients correct for device clock skew when checking expiry locally.
    serverTime: new Date(now).toISOString(),
  };
}

function dbUnavailable(res: Response, err: unknown, what: string) {
  logger.error({ err }, `Bridge ${what}: session store unavailable`);
  // 500 kept for compatibility with existing runbooks ("500 = DB unreachable").
  res.status(500).json({
    error: "Session database is unreachable. Try again shortly.",
    code: "db_unavailable",
  });
}

router.post("/session", async (req: Request, res: Response): Promise<void> => {
  if (!checkBridgeKey(req, res)) return;

  const { tier = "full-session", durationMinutes = 30 } = (req.body ?? {}) as {
    tier?: unknown;
    durationMinutes?: unknown;
  };

  const resolvedTier = typeof tier === "string" ? tier : "full-session";
  if (!VALID_TIERS.has(resolvedTier)) {
    res.status(400).json({
      error: `Invalid tier. Valid options: ${[...VALID_TIERS].join(", ")}`,
      code: "invalid_request",
    });
    return;
  }

  const resolvedDuration = resolveDuration(durationMinutes);
  const expiresAt = new Date(Date.now() + resolvedDuration * 60 * 1000);

  // APP_BASE_URL belongs to the WEB checkout return host, not necessarily this API.
  const requestHost = req.get("host") ?? "";
  const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(requestHost);
  let base: string;
  try {
    base = normalizeApiOrigin(
      process.env.API_PUBLIC_BASE_URL ||
        process.env.RENDER_EXTERNAL_URL ||
        `${local ? "http" : "https"}://${requestHost}`,
    );
  } catch {
    res.status(503).json({
      error: "API public origin is invalid; configure API_PUBLIC_BASE_URL",
      code: "misconfigured",
    });
    return;
  }
  const wsBase = base.replace(/^https:/, "wss:").replace(/^http:/, "ws:");

  let session;
  try {
    session = await storage.createSession({
      id: crypto.randomUUID(),
      stripeSessionId: `${BRIDGE_PREFIX}${Date.now()}_${crypto.randomUUID().slice(0, 8)}`, // DB column kept as-is
      tier: resolvedTier,
      expiresAt,
    });
  } catch (err) {
    dbUnavailable(res, err, "session create");
    return;
  }

  logger.info(
    {
      sessionId: session.id,
      tier: resolvedTier,
      durationMinutes: resolvedDuration,
    },
    "Bridge session created",
  );

  res.status(201).json({
    sessionId: session.id,
    tier: resolvedTier,
    ...timing(expiresAt),
    durationMinutes: resolvedDuration,
    // Plug these directly into your bridge app
    wsUrl: `${wsBase}/api/grok-live?sessionId=${session.id}`,
    visionUrl: `${base}/api/grok-vision`,
    analyzeUrl: `${base}/api/music-analyze`,
    renewUrl: `${base}/api/bridge/session/${session.id}/renew`,
    warmupUrl: `${base}/api/warmup`,
  });
});

router.post(
  "/session/:id/renew",
  async (req: Request, res: Response): Promise<void> => {
    if (!checkBridgeKey(req, res)) return;
    const id = String(req.params.id ?? "");
    const resolvedDuration = resolveDuration(
      (req.body as { durationMinutes?: unknown })?.durationMinutes,
    );

    try {
      const existing = await storage.getSession(id);
      if (!existing) {
        res.status(404).json({ error: "Unknown session", code: "unknown_session" });
        return;
      }
      if (!existing.stripeSessionId?.startsWith(BRIDGE_PREFIX)) {
        res.status(403).json({
          error: "Only bridge-created sessions can be renewed with the bridge key",
          code: "not_bridge_session",
        });
        return;
      }
      if (existing.expiresAt && existing.expiresAt.getTime() <= Date.now()) {
        res.status(410).json({
          error: "Session already expired. Create a new session.",
          code: "session_expired",
          expiresAt: existing.expiresAt.toISOString(),
        });
        return;
      }
      const expiresAt = new Date(Date.now() + resolvedDuration * 60 * 1000);
      const updated = await storage.extendSession(id, expiresAt);
      if (!updated) {
        res.status(404).json({ error: "Unknown session", code: "unknown_session" });
        return;
      }
      logger.info(
        { sessionId: id, durationMinutes: resolvedDuration },
        "Bridge session renewed",
      );
      res.json({
        sessionId: id,
        ...timing(expiresAt),
        durationMinutes: resolvedDuration,
      });
    } catch (err) {
      dbUnavailable(res, err, "session renew");
    }
  },
);

export default router;
