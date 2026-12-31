import { describe, expect, it } from "vitest";
import {
  getNoteProperties,
  mergeNoteProperties,
  parseFrontmatter,
  writeFrontmatter,
  patchFrontmatterBlock,
} from "./frontmatter";

describe("frontmatter utilities", () => {
  it("parses scalar values and YAML lists", () => {
    const content = [
      "---",
      "aliases:",
      "  - Draft",
      "  - Working title",
      "status: active",
      "type: project",
      "tags: [writing, idea]",
      "---",
      "# Body",
    ].join("\n");

    expect(getNoteProperties(content)).toMatchObject({
      aliases: ["Draft", "Working title"],
      status: "active",
      type: "project",
      tags: ["writing", "idea"],
      hasFrontmatter: true,
    });
  });

  it("keeps body content while writing frontmatter", () => {
    const content = "# Body\n\nText";
    const next = writeFrontmatter(content, {
      aliases: ["Body note"],
      status: "draft",
      type: "reference",
      tags: ["docs"],
    });

    expect(next).toContain("aliases:\n  - Body note");
    expect(next).toContain("status: draft");
    expect(next).toContain("type: reference");
    expect(next).toContain("tags:\n  - docs");
    expect(parseFrontmatter(next).body).toBe("# Body\n\nText");
  });

  it("merges editable note properties with existing attributes", () => {
    const content = "---\ncreated: 2026-05-25\nstatus: draft\n---\n# Body";
    const next = mergeNoteProperties(content, {
      aliases: ["Main"],
      status: "active",
      type: "project",
      tags: ["work", "planning"],
    });

    expect(next).toContain("created: 2026-05-25");
    expect(next).toContain("status: active");
    expect(next).toContain("aliases:\n  - Main");
    expect(next).toContain("tags:\n  - work\n  - planning");
    expect(parseFrontmatter(next).body).toBe("# Body");
  });

  it("preserves Obsidian camelCase keys, Persian keys, and comments when merging properties", () => {
    const content = [
      "---",
      "# obsidian metadata",
      "cssClasses: wide-page",
      "عنوان: یادداشت تست",
      "tags: #پروژه work/v2",
      "dir: rtl",
      "---",
      "متن فارسی",
    ].join("\n");

    const props = getNoteProperties(content);
    expect(props.attributes.cssClasses).toBe("wide-page");
    expect(props.attributes["عنوان"]).toBe("یادداشت تست");
    expect(props.tags).toEqual(["پروژه", "work/v2"]);
    expect(props.dir).toBe("rtl");

    const merged = mergeNoteProperties(content, { status: "active" });
    expect(merged).toContain("# obsidian metadata");
    expect(merged).toContain("cssClasses: wide-page");
    expect(merged).toContain("عنوان: یادداشت تست");
    expect(merged).toContain("status: active");
  });
});

describe("patchFrontmatterBlock", () => {
  it("replaces a list that stands at the margin, whole", () => {
    const block = "---\ntitle: x\ntags:\n- a\n- b\n# note\nother: 1\n---";
    expect(patchFrontmatterBlock(block, { tags: ["z", "b"] })).toMatch(
      /^---\ntitle: x\ntags:\n {2}- z\n {2}- b\n# note\nother: 1\n---$/
    );
    expect(patchFrontmatterBlock(block, { tags: "" })).toBe("---\ntitle: x\n# note\nother: 1\n---");
  });
});
