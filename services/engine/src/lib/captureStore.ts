/**
 * captureStore.ts — on-disk recordings plus the in-process live capture hub.
 *
 * Each recording gets its own random captureId (a UUID), used for its file name
 * and in every listing. Session IDs grant access, so they are never written to
 * disk, listed, or relayed: only a hash is kept to match a recording to its session.
 */

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { captureWavFileName } from "./captureFiles";

export const CAPTURE_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CAPTURE_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Who started a recording. Decides which listeners may hear it. */
export type CaptureOwnerKind = "owner" | "bridge" | "member";

export interface CaptureInfo {
  captureId: string;
  sampleRate: number;
  channels: 1;
  encoding: "pcm_s16le";
  startedAt: string;
}

export interface CaptureRecord extends CaptureInfo {
  sessionKey: string;
  kind: CaptureOwnerKind;
  endedAt: string | null;
  totalFrames: number;
  /** PCM payload bytes (the WAV file is 44 bytes larger). */
  totalBytes: number;
  durationSeconds: number;
}

export function sessionKeyOf(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

export function ownerKindOf(paymentId: string): CaptureOwnerKind {
  if (paymentId.startsWith("owner_comp_")) return "owner";
  if (paymentId.startsWith("bridge_")) return "bridge";
  return "member";
}

/** Public view of a recording: no session hash. */
export function publicCapture(record: CaptureRecord, active: boolean) {
  const { sessionKey: _key, kind: _kind, ...rest } = record;
  return {
    ...rest,
    active,
    audioUrl: active ? null : `/api/captures/${record.captureId}/audio`,
  };
}

export function captureDir(override?: string): string {
  return override || process.env.CAPTURE_OUTPUT_DIR || path.join(os.tmpdir(), "iznite-capture");
}

function recordPath(dir: string, captureId: string): string {
  return path.join(dir, `capture-${captureId}.json`);
}

export function captureWavPath(dir: string, captureId: string): string {
  if (!CAPTURE_ID_RE.test(captureId)) throw new Error("Invalid captureId");
  return path.join(dir, captureWavFileName(captureId));
}

export async function saveCaptureRecord(dir: string, record: CaptureRecord): Promise<void> {
  const target = recordPath(dir, record.captureId);
  await fs.writeFile(target + ".tmp", JSON.stringify(record), { mode: 0o600 });
  await fs.rename(target + ".tmp", target);
}

/** Finished recordings, newest first. */
export async function listCaptureRecords(dir: string): Promise<CaptureRecord[]> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const records: CaptureRecord[] = [];
  for (const name of names) {
    const id = /^capture-(.+)\.json$/.exec(name)?.[1];
    if (!id || !CAPTURE_ID_RE.test(id)) continue;
    try {
      records.push(JSON.parse(await fs.readFile(path.join(dir, name), "utf8")) as CaptureRecord);
    } catch {
      // Removed or unreadable: leave it out of the listing.
    }
  }
  return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Most recent finished recording made with a session. */
export async function latestCaptureForSession(
  dir: string,
  sessionId: string,
): Promise<CaptureRecord | null> {
  const key = sessionKeyOf(sessionId);
  return (await listCaptureRecords(dir)).find((r) => r.sessionKey === key) ?? null;
}

/**
 * Delete expired files and return the bytes still in use. Recordings that are
 * still being written are kept whatever their age.
 */
export async function sweepCaptureDir(
  dir: string,
  hub: CaptureHub,
  retentionMs = CAPTURE_RETENTION_MS,
  now = Date.now(),
): Promise<number> {
  let total = 0;
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    const file = path.join(dir, name);
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) continue;
      const id = /^capture-(.+)\.wav$/.exec(name)?.[1];
      if (now - stat.mtimeMs > retentionMs && !(id && hub.active.has(id))) {
        await fs.rm(file, { force: true });
      } else {
        total += stat.size;
      }
    } catch {
      // The file disappeared between readdir and stat.
    }
  }
  return total;
}

/** Relays live captures from the capture socket to AI and user listeners. */
export class CaptureHub {
  readonly active = new Map<string, CaptureRecord>();
  private readonly listenerCounts = new Map<string, number>();
  private readonly events = new EventEmitter().setMaxListeners(0);

  start(record: CaptureRecord): void {
    this.active.set(record.captureId, record);
    this.events.emit("start", record);
  }
  frame(captureId: string, packet: Uint8Array): void {
    this.events.emit("frame", captureId, packet);
  }
  stop(record: CaptureRecord): void {
    this.active.delete(record.captureId);
    this.events.emit("stop", record);
    this.listenerCounts.delete(record.captureId);
  }

  listeners(captureId: string): number {
    return this.listenerCounts.get(captureId) ?? 0;
  }
  addListener(captureId: string, delta: 1 | -1): void {
    if (!this.active.has(captureId)) return;
    const count = Math.max(0, this.listeners(captureId) + delta);
    this.listenerCounts.set(captureId, count);
    this.events.emit("listeners", captureId, count);
  }

  /** Subscribe to hub events. Returns an unsubscribe function. */
  subscribe(handlers: {
    start?: (record: CaptureRecord) => void;
    frame?: (captureId: string, packet: Uint8Array) => void;
    stop?: (record: CaptureRecord) => void;
    listeners?: (captureId: string, count: number) => void;
  }): () => void {
    const entries = Object.entries(handlers) as [string, (...args: never[]) => void][];
    for (const [name, fn] of entries) this.events.on(name, fn as (...args: unknown[]) => void);
    return () => {
      for (const [name, fn] of entries) this.events.off(name, fn as (...args: unknown[]) => void);
    };
  }
}

export const captureHub = new CaptureHub();
