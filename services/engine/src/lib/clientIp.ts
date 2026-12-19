import { isIP } from "node:net";
import type { Request } from "express";

/**
 * Best-effort real client IP for rate limiting.
 *
 * On Render every request passes Cloudflare, which overwrites CF-Connecting-IP
 * with the address that connected to it (clients cannot spoof it: Cloudflare
 * rejects requests that try). `req.ip` (trust proxy) is the fallback: on Render
 * it resolves to an internal 10.x load-balancer hop that changes per request,
 * which silently disabled per-IP limits (security sweep 2026-12-07).
 */
export function clientIp(req: Request): string {
  const cf = req.headers["cf-connecting-ip"];
  const value = Array.isArray(cf) ? cf[0] : cf;
  if (value && isIP(value.trim())) return value.trim();
  return req.ip || req.socket.remoteAddress || "unknown";
}

/** Fixed-window failure counter per key, with bounded memory. */
export class FailureLimiter {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();
  constructor(
    readonly maxFailures: number,
    readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Seconds until retry when `key` is locked out, else 0. */
  retryAfter(key: string, now = Date.now()): number {
    const e = this.entries.get(key);
    if (!e) return 0;
    if (e.resetAt <= now) {
      this.entries.delete(key);
      return 0;
    }
    return e.count >= this.maxFailures ? Math.ceil((e.resetAt - now) / 1000) : 0;
  }

  fail(key: string, now = Date.now()): void {
    if (!this.entries.has(key) && this.entries.size >= this.maxKeys) this.prune(now);
    const e = this.entries.get(key);
    if (e && e.resetAt > now) e.count += 1;
    else this.entries.set(key, { count: 1, resetAt: now + this.windowMs });
  }

  succeed(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(now: number): void {
    for (const [k, e] of this.entries) if (e.resetAt <= now) this.entries.delete(k);
    // Still full: drop the oldest entries (Map keeps insertion order).
    for (const k of this.entries.keys()) {
      if (this.entries.size < this.maxKeys) break;
      this.entries.delete(k);
    }
  }
}
