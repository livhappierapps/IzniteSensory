import express, { type Express, type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import { randomUUID } from "crypto";
import router from "./routes";
import { logger } from "./lib/logger";
import { WebhookHandlers } from "./webhookHandlers";
import { applyTrustProxy } from "./lib/trustProxy";

const app: Express = express();
app.disable("x-powered-by");

// Baseline security headers (JSON API; no HTML is served).
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  next();
});

// Real client IPs behind Render's proxy (needed for per-client rate limits).
applyTrustProxy(app);

app.use(
  pinoHttp({
    logger,
    // Assign a unique request ID to every request for log correlation
    genReqId: () => randomUUID(),
    serializers: {
      // pino-http installs its own error serializer on req.log, so strip here too.
      err(err) {
        const { body: _body, ...rest } = err as Record<string, unknown>;
        return rest;
      },
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
    // Log errors at error level, 4xx at warn, 5xx at error
    customLogLevel(_req, res, err) {
      if (err || res.statusCode >= 500) return "error";
      if (res.statusCode >= 400) return "warn";
      return "info";
    },
  }),
);

// Whop webhook must be registered BEFORE express.json() so it receives the raw Buffer
app.post(
  "/api/whop/webhook",
  express.raw({ type: "application/json" }),
  async (req, res): Promise<void> => {
    try {
      await WebhookHandlers.processWhopWebhook(req.body as Buffer, req.headers);
      res.status(200).json({ received: true });
    } catch (err: any) {
      logger.error({ err }, "Webhook error");
      res.status(400).json({ error: "Webhook processing error" });
    }
  },
);

// CORS — allow origins listed in ALLOWED_ORIGINS (comma-separated, no trailing slash).
// If ALLOWED_ORIGINS is unset or empty, all origins are allowed (local/dev).
//
// Example: ALLOWED_ORIGINS=https://ais-and-ears.pages.dev,https://yourdomain.com
const allowedOrigins: string[] = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
  : [];

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (allowedOrigins.length === 0) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      callback(Object.assign(new Error("Origin not permitted"), { status: 403 }));
    },
    credentials: true,
  }),
);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// A POST with no JSON body leaves req.body undefined; routes expect an object.
app.use((req, _res, next) => {
  if (req.body === undefined || req.body === null) req.body = {};
  next();
});

// Status at the root, so opening the service URL shows it is up.
app.get(["/", "/healthz"], (_req, res) => {
  res.json({ status: "ok", service: "iznite-sensory-engine" });
});

app.use("/api", router);

// Unknown paths answer in JSON like every other route.
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

// ── Global error handler ───────────────────────────────────────────────────
// Catches any error passed to next(err) or thrown inside async route handlers
// that have been wrapped with express-async-errors or similar. Logs a
// structured error record and returns a JSON error response.
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  const status: number = typeof err.status === "number" ? err.status
    : typeof err.statusCode === "number" ? err.statusCode
    : 500;
  req.log?.error(
    { err, status, reqId: req.id },
    "Unhandled route error",
  );
  if (!res.headersSent) {
    // 4xx from body-parser/CORS are safe to echo; never echo internals on 5xx.
    res.status(status).json({
      error: status < 500 && err.expose !== false ? (err.message ?? "Bad request") : "Internal server error",
    });
  }
});

export default app;
