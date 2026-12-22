/**
 * geminiEars.ts — Native audio description client using Google's Gemini API.
 *
 * Uses inline base64 audio via the generateContent REST endpoint (recommended by
 * Google for total request sizes <= 20 MB). Sends at most TWO requests per call:
 * the first attempt, plus exactly one retry when that attempt fails in a way that
 * may succeed later (timeout/abort, network error, HTTP 429/500/502/503/504).
 * Client errors such as 400/401/403/404 are never retried, and there is never a
 * third call, so free-tier quota is not burned in a loop.
 *
 * Model selection: GEMINI_MODEL may be a single model or "primary,backup".
 * The first attempt uses the primary; the retry uses the backup when one is
 * given, otherwise the same model. When GEMINI_MODEL is unset, the built-in
 * defaults below are used.
 *
 * API key is read from process.env.GEMINI_API_KEY (or options.apiKey) and sent
 * via the x-goog-api-key header (never in URLs or logs).
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
/** 10 MB raw WAV (~13.3 MB base64), safely under Gemini's 20 MB inline request limit. */
export const DEFAULT_MAX_AUDIO_BYTES = 10 * 1024 * 1024;
/** Built-in backup used for the single retry when GEMINI_MODEL is unset. */
export const DEFAULT_GEMINI_BACKUP_MODEL = "gemini-3.7-flash";
export const DEFAULT_GEMINI_TIMEOUT_MS = 30_000;
/**
 * First attempt is capped slightly lower than the per-attempt timeout so that a
 * first timeout plus a 30 s retry (plus local ffmpeg work) stays well under
 * typical proxy request limits (~100 s).
 */
export const DEFAULT_GEMINI_FIRST_ATTEMPT_TIMEOUT_MS = 25_000;
/** Hard cap on Gemini calls per describeAudioWithGemini invocation. */
export const MAX_GEMINI_ATTEMPTS = 2;

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

export const HEARING_PROMPT = [
  "Listen carefully to this audio clip and describe what it sounds like so another AI can understand the raw audio without relying on a transcript.",
  "Cover:",
  "1. Speech presence and vocal delivery: whether voices are present, approximate count, tone, emotion, pacing, and vocal energy — DO NOT transcribe or quote the spoken words.",
  "2. Music: genre, instruments, approximate tempo/feel, key or harmony if audible, and overall mood.",
  "3. Ambience and environment: room acoustics, background noise, outdoor/indoor cues, and atmosphere.",
  "4. Notable events: sound effects, abrupt transitions, clipping, distortion, or silence.",
  "Keep the description concise, vivid, and factual. Explicitly do NOT transcribe speech.",
].join("\n");

export interface GeminiDescription {
  /** Model that produced the description. */
  model: string;
  description: string;
  /** Number of Gemini calls made for this description (1 or 2). */
  attempts: number;
}

export interface GeminiDescribeOptions {
  apiKey?: string;
  /** Single model or "primary,backup". Defaults to GEMINI_MODEL, then built-in defaults. */
  model?: string;
  mimeType?: string;
  prompt?: string;
  timeoutMs?: number;
  firstAttemptTimeoutMs?: number;
  maxAudioBytes?: number;
  fetchImpl?: typeof fetch;
}

interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
      }>;
    };
    finishReason?: string;
  }>;
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

/**
 * Resolve the primary and retry models from an explicit option or GEMINI_MODEL.
 * Accepts "primary" or "primary,backup" (extra entries beyond the second are ignored).
 */
export function resolveGeminiModels(
  explicit?: string,
  envValue: string | undefined = process.env.GEMINI_MODEL,
): { primary: string; retry: string } {
  const raw = (explicit ?? envValue ?? "").trim();
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (parts.length === 0) {
    return { primary: DEFAULT_GEMINI_MODEL, retry: DEFAULT_GEMINI_BACKUP_MODEL };
  }
  const primary = parts[0];
  const retry = parts.length > 1 ? parts[1] : primary;
  return { primary, retry };
}

class GeminiAttemptError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "GeminiAttemptError";
    this.retryable = retryable;
  }
}

function isAbortLike(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

async function callGeminiOnce(params: {
  model: string;
  apiKey: string;
  body: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
}): Promise<string> {
  const { model, apiKey, body, timeoutMs, fetchFn } = params;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (isAbortLike(err)) {
      throw new GeminiAttemptError(`Gemini request timed out after ${timeoutMs} ms`, true);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new GeminiAttemptError(`Gemini network error: ${msg}`, true);
  }

  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const errJson = (await response.json()) as GeminiGenerateResponse;
      if (errJson.error?.message) {
        detail = `HTTP ${response.status}: ${errJson.error.message}`;
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new GeminiAttemptError(
      `Gemini request failed (${detail})`,
      RETRYABLE_HTTP_STATUSES.has(response.status),
    );
  }

  let data: GeminiGenerateResponse;
  try {
    data = (await response.json()) as GeminiGenerateResponse;
  } catch (err) {
    if (isAbortLike(err)) {
      throw new GeminiAttemptError(`Gemini request timed out after ${timeoutMs} ms`, true);
    }
    throw new GeminiAttemptError("Gemini returned an unreadable response", false);
  }

  const textParts =
    data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text)
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0) ?? [];

  if (textParts.length === 0) {
    const finish = data.candidates?.[0]?.finishReason;
    throw new GeminiAttemptError(
      finish
        ? `Gemini returned no text description (finishReason: ${finish})`
        : "Gemini returned an empty response",
      false,
    );
  }

  return textParts.join("\n").trim();
}

export async function describeAudioWithGemini(
  audioBuffer: Buffer,
  options: GeminiDescribeOptions = {},
): Promise<GeminiDescription> {
  const apiKey = (options.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured");
  }

  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.byteLength === 0) {
    throw new Error("Audio buffer is empty");
  }

  const maxAudioBytes = options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
  if (audioBuffer.byteLength > maxAudioBytes) {
    throw new Error(
      `Audio payload (${audioBuffer.byteLength} bytes) exceeds maximum allowed size (${maxAudioBytes} bytes)`,
    );
  }

  const { primary, retry } = resolveGeminiModels(options.model);
  const mimeType = options.mimeType ?? "audio/wav";
  const prompt = options.prompt ?? HEARING_PROMPT;
  const attemptTimeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const firstTimeoutMs =
    options.firstAttemptTimeoutMs ??
    Math.min(attemptTimeoutMs, DEFAULT_GEMINI_FIRST_ATTEMPT_TIMEOUT_MS);
  const fetchFn = options.fetchImpl ?? fetch;

  const body = JSON.stringify({
    contents: [
      {
        parts: [
          { text: prompt },
          {
            inline_data: {
              mime_type: mimeType,
              data: audioBuffer.toString("base64"),
            },
          },
        ],
      },
    ],
  });

  const models = [primary, retry].slice(0, MAX_GEMINI_ATTEMPTS);
  let attempts = 0;
  let firstError: string | undefined;

  for (const model of models) {
    attempts += 1;
    try {
      const description = await callGeminiOnce({
        model,
        apiKey,
        body,
        timeoutMs: attempts === 1 ? firstTimeoutMs : attemptTimeoutMs,
        fetchFn,
      });
      return { model, description, attempts };
    } catch (err) {
      const attemptErr =
        err instanceof GeminiAttemptError
          ? err
          : new GeminiAttemptError(err instanceof Error ? err.message : String(err), false);
      if (attempts === 1) {
        if (!attemptErr.retryable) {
          throw new Error(attemptErr.message);
        }
        firstError = attemptErr.message;
        continue;
      }
      throw new Error(
        `${attemptErr.message} (after ${attempts} attempts; first attempt: ${firstError})`,
      );
    }
  }

  // Unreachable: the loop always returns or throws.
  throw new Error("Gemini request failed");
}
