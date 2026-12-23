import pino from "pino";

const isProduction = process.env.NODE_ENV === "production";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: [
    "req.headers.authorization",
    "req.headers.cookie",
    "res.headers['set-cookie']",
  ],
  serializers: {
    // Never write a rejected request body to the logs.
    err(err: unknown) {
      const serialized = pino.stdSerializers.err(err as Error) as Record<string, unknown>;
      if (serialized && typeof serialized === "object") delete serialized.body;
      return serialized;
    },
  },
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true },
        },
      }),
});
