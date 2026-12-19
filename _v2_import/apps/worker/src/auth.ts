import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Env } from "./env.js";

export type AuthResult =
  | { ok: true; subject: string; method: "jwt" | "anonymous-dev" }
  | { ok: false; status: 401 | 503; error: string };

/**
 * Pluggable auth: anything that turns a request into an AuthResult.
 * Today: bearer JWT checked against AUTH_JWKS_URL (Clerk/Supabase both publish JWKS).
 * Swap in an entitlement-aware authenticator in Phase 6 without touching the handler.
 */
export type Authenticator = (req: Request, env: Env) => Promise<AuthResult>;

const jwksCache = new Map<string, JWTVerifyGetKey>();
function jwksFor(url: string): JWTVerifyGetKey {
  let jwks = jwksCache.get(url);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(url), { cooldownDuration: 30_000, cacheMaxAge: 600_000 });
    jwksCache.set(url, jwks);
  }
  return jwks;
}

/** Test hook: forget cached key sets. */
export function resetJwksCache(): void {
  jwksCache.clear();
}

function bearer(req: Request): string | undefined {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1]?.trim() || undefined;
}

export const jwtOrDevAuthenticator: Authenticator = async (req, env) => {
  const jwksUrl = env.AUTH_JWKS_URL?.trim();
  const token = bearer(req);

  if (jwksUrl) {
    if (!token) return { ok: false, status: 401, error: "missing_bearer_token" };
    try {
      const { payload } = await jwtVerify(token, jwksFor(jwksUrl), {
        issuer: env.AUTH_ISSUER?.trim() || undefined,
        audience: env.AUTH_AUDIENCE?.trim() || undefined,
        clockTolerance: 30,
      });
      if (!payload.sub) return { ok: false, status: 401, error: "token_missing_sub" };
      return { ok: true, subject: payload.sub, method: "jwt" };
    } catch {
      return { ok: false, status: 401, error: "invalid_token" };
    }
  }

  if (env.DEV_ALLOW_ANON === "true") return { ok: true, subject: "anonymous", method: "anonymous-dev" };
  return { ok: false, status: 503, error: "auth_not_configured" };
};
