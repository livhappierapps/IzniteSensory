import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Minimal environment for ffmpeg subprocesses so secrets in process.env
 * are never exposed to media decoders.
 */
export const FFMPEG_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
};

let cachedFfmpeg: string | undefined;

/** Resolve ffmpeg binary: FFMPEG_BIN -> ffmpeg-static -> ffmpeg on PATH. */
export function resolveFfmpegPath(): string {
  if (process.env.FFMPEG_BIN) return process.env.FFMPEG_BIN;
  if (cachedFfmpeg) return cachedFfmpeg;
  try {
    const req = createRequire(import.meta.url);
    const bin = req("ffmpeg-static") as string | null;
    if (bin && fs.existsSync(bin)) {
      cachedFfmpeg = bin;
      return bin;
    }
  } catch {
    // Fall through to PATH lookup
  }
  cachedFfmpeg = "ffmpeg";
  return cachedFfmpeg;
}

export async function runFfmpeg(
  args: string[],
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(resolveFfmpegPath(), args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: FFMPEG_ENV,
  });
  return {
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}
