export function parseOrigins(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
}

/**
 * CORS for browser callers listed in ALLOWED_ORIGINS. Native apps (Expo) send no Origin header,
 * so CORS doesn't apply to them. Returns null when the Origin is present but not allowed.
 */
export function corsHeaders(req: Request, allowed: string[]): Record<string, string> | null {
  const origin = req.headers.get("origin");
  if (!origin) return {};
  if (!allowed.includes(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}
