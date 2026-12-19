import type { IncomingHttpHeaders } from "node:http";
import { logger } from "./lib/logger";
import { getWhopClient } from "./whopClient";

/**
 * Whop signs webhooks with Standard Webhooks (webhook-id / webhook-timestamp /
 * webhook-signature). Every request is verified; with no WHOP_WEBHOOK_SECRET
 * configured, every request is rejected (fail closed).
 */
export class WebhookHandlers {
  static async processWhopWebhook(
    payload: Buffer,
    headers: IncomingHttpHeaders,
  ): Promise<void> {
    if (!Buffer.isBuffer(payload)) {
      throw new Error(
        "WHOP WEBHOOK ERROR: Payload must be a Buffer. " +
          "FIX: Ensure webhook route is registered BEFORE app.use(express.json()).",
      );
    }

    const secret = process.env.WHOP_WEBHOOK_SECRET;
    if (!secret) throw new Error("WHOP_WEBHOOK_SECRET not set; refusing unsigned webhook");

    const flat: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers))
      if (typeof v === "string") flat[k] = v;
      else if (Array.isArray(v) && v[0]) flat[k] = v[0];
    if (!flat["webhook-signature"] || !flat["webhook-id"] || !flat["webhook-timestamp"])
      throw new Error("Missing Standard Webhooks signature headers");

    // Whop secrets are raw; Standard Webhooks expects base64 (or whsec_ prefixed).
    const key = secret.startsWith("whsec_")
      ? secret
      : Buffer.from(secret, "utf8").toString("base64");
    const whop = await getWhopClient();
    const body = whop.webhooks.unwrap(payload.toString("utf8"), { headers: flat, key }) as {
      action?: string;
      type?: string;
    };
    logger.info({ type: body.type ?? body.action }, "Whop webhook received (verified)");
    // Future: handle membership.activated, payment.succeeded, etc.
  }
}
