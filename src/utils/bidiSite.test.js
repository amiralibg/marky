import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// The website's direction playground says it runs Marky's engine, so it has to.
it("keeps the website's copy of the direction engine identical", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  expect(read("../../website/src/lib/bidi.js")).toBe(read("./bidi.js"));
});
