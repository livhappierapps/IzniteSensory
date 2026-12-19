import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { createHandler, type Env } from "../src/index.js";
import { resetJwksCache } from "../src/auth.js";
import { REALTIME_URL, XAI_CLIENT_SECRETS_URL, clampTtl } from "../src/xai.js";

const KEY = "xai-secret-should-not-leak";
const JWKS_URL = "https://auth.example.test/.well-known/jwks.json";
const handle = createHandler();
const realFetch = globalThis.fetch;

type Call = { url: string; init?: RequestInit };
let calls: Call[] = [];
let xaiReply: () => Response;
let jwks: unknown = { keys: [] };

beforeEach(() => {
  calls = [];
  resetJwksCache();
  xaiReply = () => Response.json({ value: "xai-realtime-client-secret-abc", expires_at: 1_900_000_000 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    if (url === XAI_CLIENT_SECRETS_URL) return xaiReply();
    if (url === JWKS_URL) return Response.json(jwks);
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const req = (path: string, init: RequestInit = {}) => new Request(`https://w.test${path}`, init);
const post = (headers: Record<string, string> = {}) =>
  req("/v1/realtime/token", { method: "POST", headers: { "cf-connecting-ip": "203.0.113.7", ...headers } });
const devEnv: Env = { XAI_API_KEY: KEY, DEV_ALLOW_ANON: "true" };

test("GET /healthz is ok and makes no upstream calls", async () => {
  const res = await handle(req("/healthz"), {});
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { ok: boolean }).ok, true);
  assert.equal(calls.length, 0);
});

test("unknown route is 404; GET on token route is 405", async () => {
  assert.equal((await handle(req("/nope"), devEnv)).status, 404);
  assert.equal((await handle(req("/v1/realtime/token"), devEnv)).status, 405);
});

test("token: rejected when no auth is configured and DEV_ALLOW_ANON is not true", async () => {
  const res = await handle(post(), { XAI_API_KEY: KEY });
  assert.equal(res.status, 503);
  assert.equal(calls.length, 0);
});

test("token: DEV_ALLOW_ANON mints via xAI with the documented request shape", async () => {
  const res = await handle(post(), { ...devEnv, TOKEN_TTL_SECONDS: "120" });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(body, {
    token: "xai-realtime-client-secret-abc",
    expiresAt: 1_900_000_000,
    expiresAtIso: new Date(1_900_000_000_000).toISOString(),
    model: "grok-voice-3.0",
    realtimeUrl: "wss://api.x.ai/v1/realtime?model=grok-voice-3.0",
  });
  assert.equal(REALTIME_URL, body.realtimeUrl);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0]!;
  assert.equal(url, "https://api.x.ai/v1/realtime/client_secrets");
  assert.equal(init?.method, "POST");
  const h = new Headers(init?.headers);
  assert.equal(h.get("authorization"), `Bearer ${KEY}`);
  assert.equal(h.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(init?.body)), { expires_after: { seconds: 120 } });
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("token: upstream failure is 502 and never leaks the API key", async () => {
  xaiReply = () => new Response(`bad key ${KEY}`, { status: 401 });
  const res = await handle(post(), devEnv);
  assert.equal(res.status, 502);
  assert.ok(!(await res.text()).includes(KEY));
});

test("token: malformed upstream body is 502", async () => {
  xaiReply = () => Response.json({ nope: true });
  assert.equal((await handle(post(), devEnv)).status, 502);
});

test("token: missing XAI_API_KEY is 503", async () => {
  assert.equal((await handle(post(), { DEV_ALLOW_ANON: "true" })).status, 503);
});

test("token: JWT auth via JWKS (valid, missing, bad signature, wrong issuer)", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
  const env: Env = { XAI_API_KEY: KEY, AUTH_JWKS_URL: JWKS_URL, AUTH_ISSUER: "https://auth.example.test", DEV_ALLOW_ANON: "true" };
  const sign = (key: CryptoKey, iss = "https://auth.example.test") =>
    new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "k1" }).setSubject("user_123")
      .setIssuer(iss).setIssuedAt().setExpirationTime("5m").sign(key);

  const ok = await handle(post({ authorization: `Bearer ${await sign(privateKey)}` }), env);
  assert.equal(ok.status, 200);

  // With JWKS configured, DEV_ALLOW_ANON must NOT bypass auth.
  const missing = await handle(post(), env);
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("www-authenticate"), "Bearer");

  assert.equal((await handle(post({ authorization: `Bearer ${await sign(other.privateKey)}` }), env)).status, 401);
  assert.equal((await handle(post({ authorization: `Bearer ${await sign(privateKey, "https://evil.test")}` }), env)).status, 401);
  assert.equal(calls.filter((c) => c.url === XAI_CLIENT_SECRETS_URL).length, 1);
});

test("token: per-IP rate limiting returns 429 before any upstream call", async () => {
  const keys: string[] = [];
  const env: Env = {
    ...devEnv,
    TOKEN_RATE_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: keys.length <= 1 }) },
  };
  assert.equal((await handle(post(), env)).status, 200);
  const res = await handle(post(), env);
  assert.equal(res.status, 429);
  assert.deepEqual(keys, ["token:203.0.113.7", "token:203.0.113.7"]);
  assert.equal(calls.length, 1);
});

test("CORS: allowed origin gets headers, preflight works, other origins are 403", async () => {
  const env: Env = { ...devEnv, ALLOWED_ORIGINS: "https://app.example.test, https://x.example.test/" };
  const pre = await handle(req("/v1/realtime/token", { method: "OPTIONS", headers: { origin: "https://app.example.test" } }), env);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "https://app.example.test");
  assert.match(pre.headers.get("access-control-allow-headers") ?? "", /Authorization/);
  const ok = await handle(post({ origin: "https://x.example.test" }), env);
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://x.example.test");
  assert.equal((await handle(post({ origin: "https://evil.test" }), env)).status, 403);
  // Native app: no Origin header, no CORS headers, still served.
  const native = await handle(post(), env);
  assert.equal(native.status, 200);
  assert.equal(native.headers.get("access-control-allow-origin"), null);
});

test("TTL is clamped to xAI's limits", () => {
  assert.equal(clampTtl(undefined), 300);
  assert.equal(clampTtl("abc"), 300);
  assert.equal(clampTtl("1"), 10);
  assert.equal(clampTtl("99999"), 3600);
  assert.equal(clampTtl("600"), 600);
});
