/**
 * captures.ts — list recordings and download their raw WAV files.
 *
 *   GET /api/captures             Active and finished captures the caller may hear
 *   GET /api/captures/:id/audio   Raw WAV, exactly as captured
 *
 * :id is a captureId. A session ID also works, meaning that session's latest
 * recording. Auth: see lib/captureAccess.ts.
 */

import * as fs from "node:fs/promises";
import { Router, type IRouter, type Request, type Response } from "express";
import {
  authorizeListener,
  canHear,
  type CaptureAccess,
} from "../lib/captureAccess";
import {
  CAPTURE_ID_RE,
  captureDir,
  captureHub,
  captureWavPath,
  listCaptureRecords,
  publicCapture,
  sessionKeyOf,
} from "../lib/captureStore";
import { logger } from "../lib/logger";

async function requireListener(req: Request, res: Response): Promise<CaptureAccess | null> {
  const access = await authorizeListener(req);
  if (access.ok) return access;
  if (access.retryAfter) res.setHeader("Retry-After", String(access.retryAfter));
  res.status(access.status).json({ error: access.message, code: access.code });
  return null;
}

export function createCapturesRouter(options: { outputDir?: string } = {}): IRouter {
  const router: IRouter = Router();

  router.get("/captures", async (req: Request, res: Response): Promise<void> => {
    try {
      const access = await requireListener(req, res);
      if (!access) return;
      const active = [...captureHub.active.values()].filter((r) => canHear(access, r));
      const finished = (await listCaptureRecords(captureDir(options.outputDir))).filter(
        (r) => canHear(access, r) && !captureHub.active.has(r.captureId),
      );
      res.setHeader("Cache-Control", "no-store");
      res.json({
        captures: [
          ...active.map((r) => publicCapture(r, true)),
          ...finished.map((r) => publicCapture(r, false)),
        ],
      });
    } catch (err) {
      logger.error({ err }, "Failed to list captures");
      res.status(500).json({ error: "Failed to list captures" });
    }
  });

  router.get("/captures/:id/audio", async (req: Request, res: Response): Promise<void> => {
    try {
      const access = await requireListener(req, res);
      if (!access) return;
      const id = String(req.params.id ?? "").toLowerCase();
      if (!CAPTURE_ID_RE.test(id)) {
        res.status(400).json({ error: "Invalid capture id", code: "invalid_capture_id" });
        return;
      }
      const dir = captureDir(options.outputDir);
      const active = captureHub.active.get(id);
      if (active && canHear(access, active)) {
        res.status(409).json({ error: "Capture is still recording", code: "capture_active" });
        return;
      }
      const key = sessionKeyOf(id);
      // Unknown and not-permitted look the same to the caller.
      const record = (await listCaptureRecords(dir)).find(
        (r) => (r.captureId === id || r.sessionKey === key) && canHear(access, r),
      );
      const wav = record
        ? await fs.readFile(captureWavPath(dir, record.captureId)).catch(() => null)
        : null;
      if (!record || !wav) {
        res.status(404).json({ error: "Capture not found", code: "capture_not_found" });
        return;
      }
      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Capture-Id", record.captureId);
      res.status(200).send(wav);
    } catch (err) {
      logger.error({ err }, "Failed to read capture audio");
      res.status(500).json({ error: "Failed to read capture audio" });
    }
  });

  return router;
}

export default createCapturesRouter();
