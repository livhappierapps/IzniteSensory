import Fastify, { type FastifyInstance } from "fastify";
import type { Config } from "./config.js";

export function buildApp(config: Config): FastifyInstance {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      redact: ["req.headers.authorization", "req.headers.cookie"],
    },
  });

  app.get("/healthz", async () => ({
    ok: true,
    service: "ais-and-ears-api",
    uptimeS: Math.round(process.uptime()),
  }));

  // Phase 1 will authenticate the user, check entitlement, and mint a short-lived
  // xAI realtime client secret (POST https://api.x.ai/v1/realtime/client_secrets).
  // The long-lived XAI_API_KEY never leaves this server.
  app.post("/v1/realtime/token", async (_req, reply) => {
    return reply.code(501).send({
      error: "not_implemented",
      message: "Realtime token minting arrives in Phase 1.",
      xaiKeyConfigured: Boolean(config.xaiApiKey),
    });
  });

  return app;
}
