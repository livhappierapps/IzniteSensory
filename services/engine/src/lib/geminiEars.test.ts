import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GEMINI_BACKUP_MODEL,
  DEFAULT_GEMINI_MODEL,
  describeAudioWithGemini,
  resolveGeminiModels,
} from "./geminiEars";

const audio = Buffer.from("RIFF-fake-wav-bytes");

function ok(text: string): Response {
  return new Response(
    JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function fail(status: number, message = "failed"): Response {
  return new Response(JSON.stringify({ error: { code: status, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function modelOf(mock: ReturnType<typeof vi.fn>, call: number): string {
  const url = String(mock.mock.calls[call][0]);
  return url.split("/models/")[1].split(":")[0];
}

describe("geminiEars retry and backup model (mocked fetch)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("resolves model lists", () => {
    expect(resolveGeminiModels(undefined, undefined)).toEqual({
      primary: DEFAULT_GEMINI_MODEL,
      retry: DEFAULT_GEMINI_BACKUP_MODEL,
    });
    expect(resolveGeminiModels(undefined, "model-a")).toEqual({ primary: "model-a", retry: "model-a" });
    expect(resolveGeminiModels(undefined, " model-a , model-b ")).toEqual({
      primary: "model-a",
      retry: "model-b",
    });
    expect(resolveGeminiModels(undefined, "model-a,")).toEqual({ primary: "model-a", retry: "model-a" });
    expect(resolveGeminiModels("x,y", "model-a")).toEqual({ primary: "x", retry: "y" });
  });

  it("succeeds on the first try with one call", async () => {
    vi.stubEnv("GEMINI_MODEL", "");
    const f = vi.fn<typeof fetch>().mockResolvedValueOnce(ok("Soft piano."));
    const res = await describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f });
    expect(res).toEqual({ model: DEFAULT_GEMINI_MODEL, description: "Soft piano.", attempts: 1 });
    expect(f).toHaveBeenCalledTimes(1);
    expect(modelOf(f, 0)).toBe(DEFAULT_GEMINI_MODEL);
  });

  it("retries a 503 once on the built-in backup model", async () => {
    vi.stubEnv("GEMINI_MODEL", "");
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(fail(503, "high demand"))
      .mockResolvedValueOnce(ok("Backup heard drums."));
    const res = await describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f });
    expect(res).toEqual({ model: DEFAULT_GEMINI_BACKUP_MODEL, description: "Backup heard drums.", attempts: 2 });
    expect(f).toHaveBeenCalledTimes(2);
    expect(modelOf(f, 0)).toBe(DEFAULT_GEMINI_MODEL);
    expect(modelOf(f, 1)).toBe(DEFAULT_GEMINI_BACKUP_MODEL);
  });

  it("uses the backup from a comma-separated GEMINI_MODEL", async () => {
    vi.stubEnv("GEMINI_MODEL", "custom-primary,custom-backup");
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(fail(503))
      .mockResolvedValueOnce(ok("ok"));
    const res = await describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f });
    expect(res.model).toBe("custom-backup");
    expect(res.attempts).toBe(2);
    expect(modelOf(f, 0)).toBe("custom-primary");
    expect(modelOf(f, 1)).toBe("custom-backup");
  });

  it("retries the same model when GEMINI_MODEL names only one", async () => {
    vi.stubEnv("GEMINI_MODEL", "only-one");
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(fail(500))
      .mockResolvedValueOnce(ok("ok"));
    const res = await describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f });
    expect(res).toEqual({ model: "only-one", description: "ok", attempts: 2 });
    expect(modelOf(f, 1)).toBe("only-one");
  });

  it("retries once after a timeout", async () => {
    vi.stubEnv("GEMINI_MODEL", "");
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const f = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(ok("After timeout."));
    const res = await describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f });
    expect(res).toEqual({ model: DEFAULT_GEMINI_BACKUP_MODEL, description: "After timeout.", attempts: 2 });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("retries once after a network error", async () => {
    vi.stubEnv("GEMINI_MODEL", "");
    const f = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(ok("After network error."));
    const res = await describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f });
    expect(res.attempts).toBe(2);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 403, 404])("does not retry HTTP %i", async (status) => {
    vi.stubEnv("GEMINI_MODEL", "");
    const f = vi.fn<typeof fetch>().mockResolvedValue(fail(status, "bad request"));
    await expect(
      describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f }),
    ).rejects.toThrow(new RegExp(`HTTP ${status}`));
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("does not retry an empty successful response", async () => {
    vi.stubEnv("GEMINI_MODEL", "");
    const f = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ candidates: [] }), { status: 200 }));
    await expect(
      describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f }),
    ).rejects.toThrow(/empty response/);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("stops after two calls when both attempts fail and reports the error", async () => {
    vi.stubEnv("GEMINI_MODEL", "");
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(fail(503, "high demand"))
      .mockResolvedValueOnce(fail(503, "still high demand"))
      .mockResolvedValueOnce(ok("should never be reached"));
    await expect(
      describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f }),
    ).rejects.toThrow(/still high demand.*after 2 attempts/s);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("uses a shorter timeout on the first attempt than on the retry", async () => {
    vi.stubEnv("GEMINI_MODEL", "");
    const spy = vi.spyOn(AbortSignal, "timeout");
    try {
      const f = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(fail(503))
        .mockResolvedValueOnce(ok("ok"));
      await describeAudioWithGemini(audio, { apiKey: "k", fetchImpl: f });
      expect(spy.mock.calls.map((c) => c[0])).toEqual([25_000, 30_000]);
    } finally {
      spy.mockRestore();
    }
  });
});
