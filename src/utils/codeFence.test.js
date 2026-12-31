import { describe, expect, it } from "vitest";
import { parseFenceInfo, splitHighlightedLines } from "./codeFence";

describe("parseFenceInfo", () => {
  it("reads language, title, marked lines and line numbers", () => {
    const info = parseFenceInfo('js title="src/app.js" {2,4-6} showLineNumbers');
    expect(info.lang).toBe("js");
    expect(info.title).toBe("src/app.js");
    expect([...info.marked]).toEqual([2, 4, 5, 6]);
    expect(info.lineNumbers).toBe(true);
  });

  it("reads the short forms", () => {
    expect(parseFenceInfo("ts:src/index.ts")).toMatchObject({ lang: "ts", title: "src/index.ts" });
    expect(parseFenceInfo("{1}").lang).toBe("");
    expect(parseFenceInfo("Python").lang).toBe("python");
    expect(parseFenceInfo(undefined).lang).toBe("");
  });

  it("does not hang on an absurd range", () => {
    expect(parseFenceInfo("js {1-999999999}").marked.size).toBe(2000);
  });
});

describe("splitHighlightedLines", () => {
  it("closes and reopens a span that crosses lines", () => {
    expect(splitHighlightedLines('<span class="c">/* a\nb */</span> x')).toEqual([
      '<span class="c">/* a</span>',
      '<span class="c">b */</span> x',
    ]);
  });
});
