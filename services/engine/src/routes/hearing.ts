/**
 * hearing.ts — REST endpoints for building and retrieving audio hearing packets.
 *
 * Protected the same way as the engine's other private session routes
 * (grokVision.ts, musicAnalyze.ts): requires a valid, non-expired session in storage.
 *
 *   POST /api/hearing/:sessionId              Run features + spectrogram + optional Gemini ears
 *   GET  /api/hearing/:sessionId              Retrieve saved hearing packet JSON
 *   GET  /api/hearing/:sessionId/spectrogram  Retrieve generated spectrogram PNG
 */

import * as fs from "node:fs/promises";
import { Router, type IRouter, type Request, type Response } from "express";
import { storage } from "../storage";
import { logger } from "../lib/logger";
import {
  CaptureNotFoundError,
  HEARING_SESSION_ID_RE,
  readHearingPacket,
  resolveSessionArtifactPaths,
  runHearingPipeline,
  type HearingPipelineOptions,
} from "../lib/hearingPipeline";

async function requireValidSession(
  sessionId: string,
  res: Response,
): Promise<boolean> {
  if (!HEARING_SESSION_ID_RE.test(sessionId)) {
    res.status(400).json({ error: "Invalid sessionId", code: "invalid_session_id" });
    return false;
  }

  const session = await storage.getSession(sessionId);
  if (!session) {
    res.status(403).json({ error: "Invalid session", code: "invalid_session" });
    return false;
  }
  if (session.expiresAt && new Date() > session.expiresAt) {
    res.status(403).json({
      error: "Session expired. Create a new session.",
      code: "session_expired",
      expiresAt: session.expiresAt.toISOString(),
    });
    return false;
  }

  return true;
}

export function createHearingRouter(
  pipelineOptions: HearingPipelineOptions = {},
): IRouter {
  const router: IRouter = Router();

  router.post("/hearing/:sessionId", async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params.sessionId ?? "");
    try {
      if (!(await requireValidSession(sessionId, res))) return;

      const packet = await runHearingPipeline(sessionId, pipelineOptions);
      res.status(200).json(packet);
    } catch (err) {
      if (err instanceof CaptureNotFoundError) {
        res.status(404).json({ error: err.message, code: "capture_not_found" });
        return;
      }
      logger.error({ err, sessionId }, "Failed to build hearing packet");
      res.status(500).json({ error: "Failed to build hearing packet" });
    }
  });

  router.get("/hearing/:sessionId", async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params.sessionId ?? "");
    try {
      if (!(await requireValidSession(sessionId, res))) return;

      const packet = await readHearingPacket(sessionId, {
        outputDir: pipelineOptions.outputDir,
      });
      if (!packet) {
        res.status(404).json({
          error: "Hearing packet not found for session",
          code: "hearing_not_found",
        });
        return;
      }
      res.status(200).json(packet);
    } catch (err) {
      logger.error({ err, sessionId }, "Failed to read hearing packet");
      res.status(500).json({ error: "Failed to read hearing packet" });
    }
  });

  router.get(
    "/hearing/:sessionId/spectrogram",
    async (req: Request, res: Response): Promise<void> => {
      const sessionId = String(req.params.sessionId ?? "");
      try {
        if (!(await requireValidSession(sessionId, res))) return;

        const { spectrogramPath } = resolveSessionArtifactPaths(
          sessionId,
          pipelineOptions.outputDir,
        );
        try {
          const png = await fs.readFile(spectrogramPath);
          res.setHeader("Content-Type", "image/png");
          res.status(200).send(png);
        } catch (readErr: unknown) {
          if ((readErr as NodeJS.ErrnoException)?.code === "ENOENT") {
            res.status(404).json({
              error: "Spectrogram not found for session",
              code: "spectrogram_not_found",
            });
            return;
          }
          throw readErr;
        }
      } catch (err) {
        logger.error({ err, sessionId }, "Failed to read spectrogram");
        res.status(500).json({ error: "Failed to read spectrogram" });
      }
    },
  );

  return router;
}

export default createHearingRouter();
