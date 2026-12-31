import { describe, expect, it } from "vitest";
import { dropTaskLines, markTaskLines, placeTaskLines, toggleTaskAt } from "./taskList";

const note = "---\nx: 1\n---\n- [ ] one\n```\n- [ ] example\n```\n> 1. [x] two";

describe("toggleTaskAt", () => {
  it("changes the named line and nothing else", () => {
    expect(toggleTaskAt(note, 4, true)).toBe(note.replace("- [ ] one", "- [x] one"));
    expect(toggleTaskAt(note, 8, false)).toBe(note.replace("[x] two", "[ ] two"));
  });

  it("refuses a line that is not a task", () => {
    expect(toggleTaskAt(note, 5, true)).toBe(note);
    expect(toggleTaskAt(note, 99, true)).toBe(note);
  });

  it("keeps Windows line endings", () => {
    expect(toggleTaskAt("- [ ] a\r\n- [ ] b\r\n", 2, true)).toBe("- [ ] a\r\n- [x] b\r\n");
  });
});

describe("task lines in rendered HTML", () => {
  it("moves a number onto its checkbox and drops the rest", () => {
    const marked = markTaskLines("- [ ] a");
    const text = marked.slice("- [ ] ".length, -1);
    expect(placeTaskLines(`<li><input type="checkbox"> ${text}a</li><p>${text}b</p>`)).toBe(
      '<li><input type="checkbox" data-task-line="1"> a</li><p>b</p>'
    );
    expect(dropTaskLines(markTaskLines(note))).toBe(note);
  });
});
