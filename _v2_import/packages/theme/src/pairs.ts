import tokens from "./tokens.json" with { type: "json" };

export type ColorName = keyof typeof tokens.color;
export type Family = keyof typeof tokens.families;

/** Map a color token name to its family (pink/turquoise/gold/purple), if any. */
export function familyOf(color: string): Family | undefined {
  for (const [fam, names] of Object.entries(tokens.families) as [Family, string[]][]) {
    if (names.includes(color)) return fam;
  }
  return undefined;
}

/**
 * Locked-pair rule: purple never without gold, pink never without turquoise.
 * Returns the list of violations for a set of color tokens used together
 * (one screen, one component, one asset).
 */
export function pairViolations(colorsUsed: Iterable<string>): string[] {
  const fams = new Set<string>();
  for (const c of colorsUsed) {
    const f = familyOf(c);
    if (f) fams.add(f);
  }
  return tokens.lockedPairs
    .filter((p) => fams.has(p.if) && !fams.has(p.requires))
    .map((p) => `${p.if} used without ${p.requires}`);
}

/** Throws if a palette breaks a locked pair. Use in components that pick colors dynamically. */
export function assertPairs(colorsUsed: Iterable<string>): void {
  const v = pairViolations(colorsUsed);
  if (v.length) throw new Error(`Theme locked-pair violation: ${v.join("; ")}`);
}
