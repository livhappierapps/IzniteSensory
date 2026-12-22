/**
 * Shared capture artifact filenames. The capture stream writer and the hearing
 * pipeline reader both use these helpers so they always agree on names.
 */

/** Filename the capture stream writes for a session: capture-<sessionId>.wav */
export function captureWavFileName(sessionId: string): string {
  return `capture-${sessionId}.wav`;
}

/**
 * Candidate WAV filenames for a session, in lookup order:
 * the capture stream's name first, then the bare <sessionId>.wav fallback.
 */
export function captureWavFileNameCandidates(sessionId: string): string[] {
  return [captureWavFileName(sessionId), `${sessionId}.wav`];
}
