/**
 * geminiEars.ts — Native audio description client using Google's Gemini API.
 *
 * Uses inline base64 audio via the generateContent REST endpoint (recommended by
 * Google for total request sizes <= 20 MB). Sends at most ONE request per call
 * with an explicit timeout and size cap — never retries automatically so free-tier
 * quota is never burned in a loop.
 *
 * API key is read from process.env.GEMINI_API_KEY (or options.apiKey) and sent
 * via the x-goog-api-key header (never in URLs or logs).
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
export const DEFAULT_GEMINI_TIMEOUT_MS = 30_000;
/** 10 MB raw WAV (~13.3 MB base64), safely under Gemini's 20 MB inline request limit. */
export const DEFAULT_MAX_AUDIO_BYTES = 10 * 1024 * 1024;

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
  model: string;
  description: string;
}

export interface GeminiDescribeOptions {
  apiKey?: string;
  model?: string;
  mimeType?: string;
  prompt?: string;
  timeoutMs?: number;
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

  const model = (options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
  const mimeType = options.mimeType ?? "audio/wav";
  const prompt = options.prompt ?? HEARING_PROMPT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? fetch;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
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

  // Single request only — no retry loops that could burn quota.
  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });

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
    throw new Error(`Gemini request failed (${detail})`);
  }

  const data = (await response.json()) as GeminiGenerateResponse;
  const textParts =
    data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text)
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0) ?? [];

  if (textParts.length === 0) {
    const finish = data.candidates?.[0]?.finishReason;
    throw new Error(
      finish
        ? `Gemini returned no text description (finishReason: ${finish})`
        : "Gemini returned an empty response",
    );
  }

  return {
    model,
    description: textParts.join("\n").trim(),
  };
}
