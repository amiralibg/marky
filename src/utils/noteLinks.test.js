import { describe, expect, it } from "vitest";
import { resolveNoteHref } from "./noteLinks";
import { toggleTask } from "./taskList";

const note = (filePath) => ({ id: filePath, type: "note", filePath });
const items = [
  note("/vault/Plans/Q3 plan.md"),
  note("/vault/Home.md"),
  note("/vault/Notes/کارها.md"),
];
const at = { notePath: "/vault/Notes/Today.md", rootFolderPath: "/vault", items };

describe("resolveNoteHref", () => {
  it("follows relative, vault-rooted and encoded paths", () => {
    expect(resolveNoteHref("../Plans/Q3%20plan.md", at)?.id).toBe("/vault/Plans/Q3 plan.md");
    expect(resolveNoteHref("/Home.md#top", at)?.id).toBe("/vault/Home.md");
    expect(resolveNoteHref("Home", at)?.id).toBe("/vault/Home.md");
    expect(resolveNoteHref("%DA%A9%D8%A7%D8%B1%D9%87%D8%A7.md", at)?.id).toBe(
      "/vault/Notes/کارها.md"
    );
  });

  it("leaves everything else alone", () => {
    expect(resolveNoteHref("https://example.com/Home.md", at)).toBe(null);
    expect(resolveNoteHref("Missing.md", at)).toBe(null);
    expect(resolveNoteHref("#heading", at)).toBe(null);
  });
});

describe("toggleTask", () => {
  const source = [
    "---",
    "x: 1",
    "---",
    "- [ ] one",
    "```",
    "- [ ] only an example",
    "```",
    "> 1. [x] two",
    "* [ ] کار سوم",
  ].join("\n");

  it("counts the tasks Read mode draws, and no others", () => {
    expect(toggleTask(source, 0)).toContain("- [x] one");
    expect(toggleTask(source, 1)).toContain("> 1. [ ] two");
    expect(toggleTask(source, 2)).toContain("* [x] کار سوم");
    for (let i = 0; i < 3; i++) expect(toggleTask(source, i)).toContain("- [ ] only an example");
    expect(toggleTask(source, 9)).toBe(source);
  });
});
