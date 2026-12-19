import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@iznite-sensory/api-zod";
import { storage } from "../storage";
import { ffmpegAvailable } from "../lib/audioFormat";

const router: IRouter = Router();

// Liveness only — Render's health check. Must never depend on the database,
// or a DB outage would fail every deploy.
router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
});

const startedAt = Date.now();
const DB_PING_TIMEOUT_MS = 8_000;
let decoderCheck: Promise<boolean> | undefined;

/**
 * Readiness for bridge clients (Middleman). Cheap, unauthenticated, no secrets.
 * Call it first: on Render's free tier the first request wakes the instance
 * (25–50 s), and this tells the client whether creating a session will work.
 *   200 { ready: true,  db: "ok" | "memory", decoder, uptimeSeconds, serverTime }
 *   503 { ready: false, db: "unreachable", ... }  → session create would fail
 */
router.get("/warmup", async (_req, res) => {
  decoderCheck ??= ffmpegAvailable();
  let db: "ok" | "memory" | "unreachable";
  try {
    db = await Promise.race([
      storage.ping(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), DB_PING_TIMEOUT_MS).unref(),
      ),
    ]);
  } catch {
    db = "unreachable";
  }
  const ready = db !== "unreachable";
  res.setHeader("Cache-Control", "no-store");
  res.status(ready ? 200 : 503).json({
    ready,
    db,
    decoder: await decoderCheck,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    serverTime: new Date().toISOString(),
  });
});

export default router;
