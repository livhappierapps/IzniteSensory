import { jwtOrDevAuthenticator, type Authenticator } from "./auth.js";
import { corsHeaders, parseOrigins } from "./cors.js";
import type { Env } from "./env.js";
import { REALTIME_URL, VOICE_MODEL, XaiError, clampTtl, mintClientSecret } from "./xai.js";

export type { Env } from "./env.js";

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}

export function createHandler(authenticate: Authenticator = jwtOrDevAuthenticator) {
  return async function handle(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const cors = corsHeaders(req, parseOrigins(env.ALLOWED_ORIGINS));
    if (cors === null) return json(403, { error: "origin_not_allowed" });

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    if (url.pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
      return json(200, { ok: true, service: "ais-and-ears-api", runtime: "cloudflare-workers" }, cors);
    }

    if (url.pathname === "/v1/realtime/token") {
      if (req.method !== "POST") return json(405, { error: "method_not_allowed" }, { ...cors, Allow: "POST, OPTIONS" });

      if (env.TOKEN_RATE_LIMITER) {
        const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
        const { success } = await env.TOKEN_RATE_LIMITER.limit({ key: `token:${ip}` });
        if (!success) return json(429, { error: "rate_limited" }, { ...cors, "Retry-After": "60" });
      }

      const auth = await authenticate(req, env);
      if (!auth.ok) {
        const extra: Record<string, string> = auth.status === 401 ? { "WWW-Authenticate": "Bearer" } : {};
        return json(auth.status, { error: auth.error }, { ...cors, ...extra });
      }

      if (!env.XAI_API_KEY) return json(503, { error: "xai_key_not_configured" }, cors);

      try {
        const secret = await mintClientSecret(env.XAI_API_KEY, clampTtl(env.TOKEN_TTL_SECONDS));
        return json(
          200,
          {
            token: secret.value,
            expiresAt: secret.expiresAt,
            expiresAtIso: new Date(secret.expiresAt * 1000).toISOString(),
            model: VOICE_MODEL,
            realtimeUrl: REALTIME_URL,
          },
          cors,
        );
      } catch (err) {
        const upstream = err instanceof XaiError ? err.upstreamStatus : 0;
        console.error(JSON.stringify({ msg: "xai_mint_failed", upstream }));
        return json(upstream === 429 ? 503 : 502, { error: "upstream_error" }, cors);
      }
    }

    return json(404, { error: "not_found" }, cors);
  };
}

const handle = createHandler();

export default {
  fetch: (req: Request, env: Env) => handle(req, env),
};
