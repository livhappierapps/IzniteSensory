#!/usr/bin/env node
// Repo hygiene gate (runs in CI):
//  1. The name of the old hosting platform must not appear anywhere (case-insensitive),
//     in file contents or file paths. The new stack has zero dependency on it.
//  2. No legacy AIs & Ears image may be present: every tracked image is hashed
//     (git blob SHA-1) and compared to scripts/legacy-image-blobs.txt, the blob IDs of
//     all images in the old repo at commit 97197b0.
//  3. Images may only live in approved art folders (placeholder now, final art in Phase 0.5).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

// Built from parts so this file does not match its own check.
const FORBIDDEN = new RegExp(["re", "pl", "it"].join(""), "i");
const IMAGE = /\.(png|jpe?g|gif|webp|svg|ico|icns|heic|heif|bmp|tiff?)$/i;
const ALLOWED_IMAGE_DIRS = ["apps/sensory-native/assets/placeholder/", "apps/sensory-native/assets/art/"];
const legacy = new Set(
  readFileSync(new URL("./legacy-image-blobs.txt", import.meta.url), "utf8").split(/\s+/).filter(Boolean),
);

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf8" })
  .split("\0")
  .filter(Boolean);

const blobSha = (buf) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
const problems = [];

for (const f of files) {
  let buf;
  try { buf = readFileSync(f); } catch { continue; } // deleted in working tree
  if (FORBIDDEN.test(f)) problems.push(`forbidden platform name in path: ${f}`);
  if (IMAGE.test(f)) {
    if (legacy.has(blobSha(buf))) problems.push(`LEGACY IMAGE (old repo blob) present: ${f}`);
    if (!ALLOWED_IMAGE_DIRS.some((d) => f.startsWith(d))) problems.push(`image outside approved art folders: ${f}`);
    continue;
  }
  if (f === "scripts/legacy-image-blobs.txt") continue;
  const text = buf.toString("utf8");
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (FORBIDDEN.test(line)) problems.push(`forbidden platform name: ${f}:${i + 1}`);
  });
}

if (problems.length) {
  console.error(problems.join("\n"));
  console.error(`\nClean check FAILED (${problems.length} problem(s)).`);
  process.exit(1);
}
console.log(`Clean check passed: ${files.length} files scanned, no forbidden platform name, no legacy images.`);
