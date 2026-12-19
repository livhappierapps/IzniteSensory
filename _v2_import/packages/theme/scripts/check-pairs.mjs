#!/usr/bin/env node
// Locked-pair lint: scans source files and fails if a file uses a color from a
// gated family without its required partner (purple→gold, pink→turquoise).
// Detects token references (colors.neonPink, "turquoise") and raw hex values
// that match the theme palette. File-level granularity: one file = one usage set.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tokens = JSON.parse(readFileSync(join(here, "../src/tokens.json"), "utf8"));

const famOfName = {};
for (const [fam, names] of Object.entries(tokens.families)) for (const n of names) famOfName[n] = fam;
const famOfHex = {};
for (const [name, hex] of Object.entries(tokens.color)) if (famOfName[name]) famOfHex[hex.toLowerCase()] = famOfName[name];

export function familiesIn(text) {
  const fams = new Set();
  for (const name of Object.keys(famOfName)) {
    if (new RegExp(`\\b${name}\\b`).test(text)) fams.add(famOfName[name]);
  }
  for (const m of text.matchAll(/#[0-9a-fA-F]{6}\b/g)) {
    const f = famOfHex[m[0].toLowerCase()];
    if (f) fams.add(f);
  }
  return fams;
}

export function violations(text) {
  const fams = familiesIn(text);
  return tokens.lockedPairs.filter((p) => fams.has(p.if) && !fams.has(p.requires)).map((p) => `${p.if} without ${p.requires}`);
}

const EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".json", ".css", ".svg"]);
// Files that DEFINE the palette (rather than use it) are exempt.
const EXEMPT = /(tokens\.json|pairs\.ts|check-pairs\.mjs|index\.ts$)/;

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e.startsWith(".")) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXT.has(extname(p))) out.push(p);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const roots = process.argv.slice(2).filter(existsSync);
  let bad = 0;
  for (const root of roots) {
    for (const f of walk(root)) {
      if (EXEMPT.test(f) && f.includes("packages/theme")) continue;
      const v = violations(readFileSync(f, "utf8"));
      if (v.length) { bad++; console.error(`✗ ${f}: ${v.join(", ")}`); }
    }
  }
  if (bad) { console.error(`Locked-pair check failed in ${bad} file(s).`); process.exit(1); }
  console.log(`Locked-pair check passed (${roots.join(", ") || "nothing to scan"}).`);
}
