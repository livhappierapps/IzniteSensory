import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";
import app from "./app";
import { logger } from "./lib/logger";

describe("request handling", () => {
  let server: Server, base: string;
  beforeAll(async () => {
    server = await new Promise<Server>((r) => {
      const s = app.listen(0, "127.0.0.1", () => r(s));
    });
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("answers the root and /healthz with JSON status", async () => {
    for (const p of ["/", "/healthz"]) {
      const r = await fetch(base + p);
      expect(r.status).toBe(200);
      expect(((await r.json()) as { status: string }).status).toBe("ok");
    }
  });

  it("answers unknown paths with JSON 404", async () => {
    const r = await fetch(base + "/api/does-not-exist");
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).toMatch(/json/);
    expect(await r.json()).toEqual({ error: "Not found" });
  });

  it("returns 400, not 500, for POST routes with no body", async () => {
    for (const p of ["/api/checkout", "/api/grok-vision", "/api/music-analyze"]) {
      const r = await fetch(base + p, { method: "POST" });
      expect(r.status, p).toBe(400);
    }
    const t = await fetch(base + "/api/checkout", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "tier=x",
    });
    expect(t.status).toBe(400);
  });

  it("does not serialize a rejected request body into logs", () => {
    const err = Object.assign(new SyntaxError("bad json"), { body: "marker-body-value", status: 400 });
    const out = JSON.stringify((logger as unknown as Record<symbol, { err?: (e: unknown) => unknown }>)[Symbol.for("pino.serializers")]?.err?.(err) ?? err);
    expect(out.includes("marker-body-value")).toBe(false);
  });
});
