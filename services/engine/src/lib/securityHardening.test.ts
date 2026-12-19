/** Regression tests for the 2026-12-07 security sweep fixes. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { createHmac } from "node:crypto";
import { FailureLimiter } from "./clientIp";

describe("FailureLimiter", () => {
  it("locks a key after N failures and unlocks after the window", () => {
    const l = new FailureLimiter(3, 1000);
    for (let i = 0; i < 3; i++) l.fail("a", 0);
    expect(l.retryAfter("a", 10)).toBe(1);
    expect(l.retryAfter("b", 10)).toBe(0);
    expect(l.retryAfter("a", 1001)).toBe(0);
  });
  it("resets on success", () => {
    const l = new FailureLimiter(2, 1000);
    l.fail("a", 0);
    l.succeed("a");
    l.fail("a", 0);
    expect(l.retryAfter("a", 1)).toBe(0);
  });
  it("keeps memory bounded", () => {
    const l = new FailureLimiter(1, 60_000, 100);
    for (let i = 0; i < 1000; i++) l.fail(`ip${i}`, 0);
    expect((l as unknown as { entries: Map<string, unknown> }).entries.size).toBeLessThanOrEqual(100);
  });
});

describe("app hardening (headers, CORS, webhook, ip keying)", () => {
  let server: Server, base: string;
  beforeAll(async () => {
    vi.stubEnv("ALLOWED_ORIGINS", "https://app.example");
    vi.stubEnv("OWNER_PASS", "owner-pass-for-tests-0123456789abcdef");
    vi.stubEnv("WHOP_WEBHOOK_SECRET", "");
    vi.resetModules();
    const { default: app } = await import("../app");
    server = await new Promise<Server>((r) => {
      const s = app.listen(0, "127.0.0.1", () => r(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    vi.unstubAllEnvs();
  });

  it("sends security headers and hides Express", async () => {
    const r = await fetch(base + "/api/healthz");
    expect(r.headers.get("x-powered-by")).toBeNull();
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("strict-transport-security")).toMatch(/max-age=/);
  });

  it("rejects a disallowed origin with 403, not 500", async () => {
    const r = await fetch(base + "/api/healthz", { headers: { Origin: "https://evil.example" } });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "Origin not permitted" });
  });

  it("refuses unsigned webhooks when no secret is configured", async () => {
    const r = await fetch(base + "/api/whop/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "whop-signature": "bogus" },
      body: JSON.stringify({ action: "membership.went_valid" }),
    });
    expect(r.status).toBe(400);
  });

  it("refuses webhooks with a bad Standard Webhooks signature", async () => {
    vi.stubEnv("WHOP_WEBHOOK_SECRET", "test_secret_value");
    vi.stubEnv("WHOP_API_KEY", "test_api_key");
    const ts = Math.floor(Date.now() / 1000).toString();
    const body = JSON.stringify({ type: "payment.succeeded" });
    const bad = createHmac("sha256", "wrong").update(`msg_1.${ts}.${body}`).digest("base64");
    const r = await fetch(base + "/api/whop/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "webhook-id": "msg_1",
        "webhook-timestamp": ts,
        "webhook-signature": `v1,${bad}`,
      },
      body,
    });
    expect(r.status).toBe(400);
    // and a correctly signed one is accepted
    const key = Buffer.from("test_secret_value", "utf8");
    const good = createHmac("sha256", key).update(`msg_2.${ts}.${body}`).digest("base64");
    const ok = await fetch(base + "/api/whop/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "webhook-id": "msg_2",
        "webhook-timestamp": ts,
        "webhook-signature": `v1,${good}`,
      },
      body,
    });
    expect(ok.status).toBe(200);
    vi.stubEnv("WHOP_WEBHOOK_SECRET", "");
  });

  it("rate-limits owner-pass by CF-Connecting-IP even when req.ip varies", async () => {
    const attempt = (n: number) =>
      fetch(base + "/api/owner-pass", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.23",
          "X-Forwarded-For": `10.0.0.${n}`, // Render's per-request internal hop
        },
        body: JSON.stringify({ code: "wrong-code" }),
      });
    const codes: number[] = [];
    for (let i = 1; i <= 6; i++) codes.push((await attempt(i)).status);
    expect(codes.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(codes[5]).toBe(429);
  });
});
