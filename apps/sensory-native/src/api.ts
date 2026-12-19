// API base URL comes from EXPO_PUBLIC_API_URL (inlined at build time by Expo).
// Set per build profile in eas.json, or in apps/mobile/.env for `expo start`.
// Default for local dev: the Worker under `wrangler dev` (port 8787).
const DEFAULT_DEV_URL = "http://localhost:8787";

export const API_URL: string = (process.env.EXPO_PUBLIC_API_URL || DEFAULT_DEV_URL).replace(/\/+$/, "");

export interface RealtimeToken {
  token: string;
  /** Unix seconds. */
  expiresAt: number;
  expiresAtIso: string;
  model: string;
  /** e.g. wss://api.x.ai/v1/realtime?model=grok-voice-3.0 — connect with `Authorization: Bearer <token>`. */
  realtimeUrl: string;
}

export async function healthz(): Promise<boolean> {
  try {
    const res = await fetch(`${API_URL}/healthz`);
    return res.ok;
  } catch {
    return false;
  }
}

/** Mint a short-lived xAI realtime token. `authToken` is the signed-in user's JWT (Clerk/Supabase). */
export async function fetchRealtimeToken(authToken?: string): Promise<RealtimeToken> {
  const res = await fetch(`${API_URL}/v1/realtime/token`, {
    method: "POST",
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
  });
  if (!res.ok) throw new Error(`token request failed: ${res.status}`);
  return (await res.json()) as RealtimeToken;
}
