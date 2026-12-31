// The app's own text-direction engine: src/utils/bidi.js at the repo root,
// copied because the site is built from this folder alone. A test in the app
// (src/utils/bidiSite.test.js) fails when the two drift apart.
export type Direction = "rtl" | "ltr";
export function resolveTextDirection(text: string, context?: Direction | null): Direction | null;
export function findIsolateRuns(
  text: string,
  base?: Direction
): Array<{ start: number; end: number }>;
export const RTL_CHAR: RegExp;
