import tokens from "./tokens.json" with { type: "json" };

export const colors = tokens.color;
export const radius = tokens.radius;
export const space = tokens.space;
export const glow = tokens.glow;
export const lockedPairs = tokens.lockedPairs;
export { familyOf, pairViolations, assertPairs } from "./pairs";
export type { ColorName, Family } from "./pairs";
export default tokens;
