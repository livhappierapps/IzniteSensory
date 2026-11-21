import test from "node:test";
import assert from "node:assert/strict";
import { violations } from "../scripts/check-pairs.mjs";
import { readFileSync } from "node:fs";

const tokens = JSON.parse(readFileSync(new URL("../src/tokens.json", import.meta.url), "utf8"));

test("palette has the required neon colors", () => {
  for (const k of ["background", "neonPink", "turquoise", "gold", "purple"]) assert.ok(tokens.color[k], k);
});

test("pink without turquoise fails", () => {
  assert.deepEqual(violations("color: colors.neonPink"), ["pink without turquoise"]);
  assert.deepEqual(violations("border: #FF2BD6"), ["pink without turquoise"]);
});

test("pink with turquoise passes", () => {
  assert.deepEqual(violations("colors.neonPink; colors.turquoise"), []);
});

test("purple without gold fails, with gold passes", () => {
  assert.deepEqual(violations("colors.purple"), ["purple without gold"]);
  assert.deepEqual(violations("colors.purple colors.gold"), []);
});

test("gold or turquoise alone is fine", () => {
  assert.deepEqual(violations("colors.gold"), []);
  assert.deepEqual(violations("#19F2E0"), []);
});
