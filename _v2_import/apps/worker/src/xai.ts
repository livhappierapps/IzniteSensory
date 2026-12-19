/**
 * xAI ephemeral realtime tokens.
 * Docs: https://docs.x.ai/developers/model-capabilities/audio/ephemeral-tokens
 *   POST https://api.x.ai/v1/realtime/client_secrets
 *   body  {"expires_after":{"seconds":N}}   (default 600, max 3600; "session" and "anchor" are NOT supported)
 *   reply {"value":"xai-realtime-client-secret-...","expires_at":<unix seconds>}
 * Because the secret can't carry a session/model, the model is pinned on the WebSocket URL
 * (`?model=grok-voice-3.0`), which we hand to the client alongside the token.
 */
export const XAI_CLIENT_SECRETS_URL = "https://api.x.ai/v1/realtime/client_secrets";
export const VOICE_MODEL = "grok-voice-3.0";
export const REALTIME_URL = `wss://api.x.ai/v1/realtime?model=${VOICE_MODEL}`;
export const MIN_TTL_S = 10;
export const MAX_TTL_S = 3600;
export const DEFAULT_TTL_S = 300;

export interface ClientSecret {
  value: string;
  expiresAt: number; // unix seconds
}

export class XaiError extends Error {
  constructor(message: string, readonly upstreamStatus: number) {
    super(message);
  }
}

export function clampTtl(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TTL_S;
  return Math.min(MAX_TTL_S, Math.max(MIN_TTL_S, Math.floor(n)));
}

export async function mintClientSecret(apiKey: string, ttlSeconds: number): Promise<ClientSecret> {
  const res = await fetch(XAI_CLIENT_SECRETS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ expires_after: { seconds: ttlSeconds } }),
  });
  if (!res.ok) throw new XaiError(`xAI client_secrets returned ${res.status}`, res.status);

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  // Documented shape is flat; also accept an OpenAI-style nested client_secret defensively.
  const src = (data && typeof data.client_secret === "object" && data.client_secret
    ? (data.client_secret as Record<string, unknown>)
    : data) ?? {};
  const value = typeof src.value === "string" ? src.value : undefined;
  const expiresAt = Number(src.expires_at);
  if (!value || !Number.isFinite(expiresAt)) throw new XaiError("xAI client_secrets response malformed", 502);
  return { value, expiresAt };
}
