import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";

const cfg = { port: 0, host: "127.0.0.1", xaiApiKey: undefined };

test("GET /healthz returns ok", async () => {
  const app = buildApp(cfg);
  const res = await app.inject({ method: "GET", url: "/healthz" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
  await app.close();
});

test("POST /v1/realtime/token is a 501 stub and never leaks the key", async () => {
  const app = buildApp({ ...cfg, xaiApiKey: "xai-secret-should-not-leak" });
  const res = await app.inject({ method: "POST", url: "/v1/realtime/token" });
  assert.equal(res.statusCode, 501);
  assert.equal(res.json().xaiKeyConfigured, true);
  assert.ok(!res.body.includes("xai-secret-should-not-leak"));
  await app.close();
});
