/** Normalize a configured API origin (optionally ending in /api).
 * Bare hostnames are HTTPS. HTTP is allowed only for explicit local development.
 * Credentials, queries and unexpected base paths are rejected, not silently lost.
 */
export function normalizeApiOrigin(value: string): string {
  const raw = value.trim();
  if (!raw)
    throw new Error(
      "API server is not configured. Set EXPO_PUBLIC_API_BASE_URL (or EXPO_PUBLIC_DOMAIN).",
    );
  const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error(
      "API server must use HTTPS (HTTP is allowed only on localhost).",
    );
  }
  if (url.username || url.password || url.search || url.hash)
    throw new Error(
      "API URL cannot include credentials, query parameters or fragments.",
    );
  if (!["", "/", "/api", "/api/"].includes(url.pathname))
    throw new Error("API URL must be an origin or end in /api.");
  return url.origin;
}

export * from "./audio";
