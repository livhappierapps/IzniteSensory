// API base URL comes from EXPO_PUBLIC_API_URL (inlined at build time by Expo).
// Set per build profile in eas.json, or in apps/sensory-native/.env for expo start.
const DEFAULT_DEV_URL = "http://localhost:3000";

export const API_URL: string = (process.env.EXPO_PUBLIC_API_URL || DEFAULT_DEV_URL).replace(/\/+$/, "");

/**
 * Derive the WebSocket URL for the raw PCM16 capture endpoint (/api/capture-stream).
 * Override directly with EXPO_PUBLIC_CAPTURE_WS_URL if the engine runs on another host.
 */
export function getCaptureWsUrl(baseUrl = API_URL): string {
  const override = process.env.EXPO_PUBLIC_CAPTURE_WS_URL?.trim();
  if (override) return override;
  const wsBase = baseUrl
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://")
    .replace(/\/+$/, "");
  return wsBase + "/api/capture-stream";
}

export interface RealtimeToken {
  token: string;
  /** Unix seconds. */
  expiresAt: number;
  expiresAtIso: string;
  model: string;
  realtimeUrl: string;
}

export async function healthz(): Promise<boolean> {
  try {
    const res = await fetch(API_URL + "/api/healthz");
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchRealtimeToken(authToken?: string): Promise<RealtimeToken> {
  const res = await fetch(API_URL + "/v1/realtime/token", {
    method: "POST",
    headers: authToken ? { Authorization: "Bearer " + authToken } : {},
  });
  if (!res.ok) throw new Error("token request failed: " + res.status);
  return (await res.json()) as RealtimeToken;
}

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Trade the owner pass for a session ID. A session ID is accepted as it is. */
export async function signIn(credential: string): Promise<string> {
  const code = credential.trim();
  if (SESSION_ID.test(code)) return code;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 90_000);
  let res: Response;
  try {
    res = await fetch(API_URL + "/api/owner-pass", {
      signal: abort.signal,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
  } catch {
    throw new Error("Could not reach the engine. Check your connection and try again.");
  } finally {
    clearTimeout(timer);
  }
  const body = (await res.json().catch(() => ({}))) as { sessionId?: string; error?: string };
  if (!res.ok || !body.sessionId) {
    throw new Error(body.error ?? `Sign-in failed (${res.status})`);
  }
  return body.sessionId;
}
