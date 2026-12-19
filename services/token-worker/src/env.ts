/** Workers Rate Limiting binding (subset of the runtime type). */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  /** Secret: `wrangler secret put XAI_API_KEY`. Never returned or logged. */
  XAI_API_KEY?: string;
  AUTH_JWKS_URL?: string;
  AUTH_ISSUER?: string;
  AUTH_AUDIENCE?: string;
  ALLOWED_ORIGINS?: string;
  TOKEN_TTL_SECONDS?: string;
  DEV_ALLOW_ANON?: string;
  TOKEN_RATE_LIMITER?: RateLimiter;
}
