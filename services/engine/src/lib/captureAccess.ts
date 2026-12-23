/**
 * captureAccess.ts — who may record, and who may hear a recording.
 *
 * Listeners send `Authorization: Bearer <credential>`:
 *   - the bridge key: an AI agent. Hears owner and bridge captures.
 *   - an owner session ID: hears the same captures.
 *   - any other session ID: hears only captures made with that session.
 * A member's microphone is never exposed to anyone else's agent.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Request } from "express";
import { storage } from "../storage";
import { FailureLimiter, clientIp } from "./clientIp";
import {
  ownerKindOf,
  sessionKeyOf,
  type CaptureOwnerKind,
  type CaptureRecord,
} from "./captureStore";

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** 20 bad credentials per client per 15 minutes, then 429. */
export const captureAuthFailures = new FailureLimiter(20, 15 * 60 * 1000);

export interface AccessDenied {
  ok: false;
  status: 400 | 401 | 403 | 429;
  code: string;
  message: string;
  retryAfter?: number;
}

export interface SessionAccess {
  ok: true;
  role: "session";
  sessionKey: string;
  kind: CaptureOwnerKind;
  expiresAt: Date | null;
}

export type CaptureAccess = SessionAccess | { ok: true; role: "ai"; expiresAt: null };

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function denied(status: AccessDenied["status"], code: string, message: string): AccessDenied {
  return { ok: false, status, code, message };
}

export function requestIp(req: IncomingMessage): string {
  return clientIp(req as Request);
}

function lockedOut(ip: string): AccessDenied | null {
  const retryAfter = captureAuthFailures.retryAfter(ip);
  return retryAfter
    ? { ...denied(429, "rate_limited", "Too many failed attempts. Try again later."), retryAfter }
    : null;
}

/** Check a session ID. Used by capture.start and by listeners. */
export async function authorizeSession(
  sessionId: unknown,
  ip: string,
): Promise<SessionAccess | AccessDenied> {
  const locked = lockedOut(ip);
  if (locked) return locked;
  if (typeof sessionId !== "string" || sessionId === "") {
    return denied(401, "session_required", "A valid session is required");
  }
  if (!SESSION_ID_RE.test(sessionId)) {
    return denied(400, "invalid_session_id", "Invalid sessionId");
  }
  const session = await storage.getSession(sessionId);
  if (!session) {
    captureAuthFailures.fail(ip);
    return denied(403, "invalid_session", "Invalid session");
  }
  const expiresAt = session.expiresAt ?? null;
  if (expiresAt && new Date() > expiresAt) {
    return denied(403, "session_expired", "Session expired. Create a new session.");
  }
  return {
    ok: true,
    role: "session",
    sessionKey: sessionKeyOf(sessionId),
    kind: ownerKindOf(session.stripeSessionId),
    expiresAt,
  };
}

/** Check the Authorization header of a listener request. */
export async function authorizeListener(
  req: IncomingMessage,
): Promise<CaptureAccess | AccessDenied> {
  const ip = requestIp(req);
  const locked = lockedOut(ip);
  if (locked) return locked;
  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!token) return denied(401, "auth_required", "Send Authorization: Bearer <credential>");

  const bridgeKey = process.env.BRIDGE_API_KEY;
  if (bridgeKey && timingSafeEqual(digest(token), digest(bridgeKey))) {
    return { ok: true, role: "ai", expiresAt: null };
  }
  if (!SESSION_ID_RE.test(token)) {
    captureAuthFailures.fail(ip);
    return denied(401, "invalid_credential", "Invalid credential");
  }
  return authorizeSession(token, ip);
}

export function canHear(access: CaptureAccess, record: CaptureRecord): boolean {
  if (access.role === "session" && access.sessionKey === record.sessionKey) return true;
  if (access.role === "ai" || access.kind === "owner") return record.kind !== "member";
  return false;
}
