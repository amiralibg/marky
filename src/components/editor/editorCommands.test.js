import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createExtensions } from "./extensions";
import { flipDirection, indentListOrTab, tidyPersianText, toggleFormat } from "./editorCommands";

let view;
const open = (doc, anchor = 0, head = anchor) => {
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor, head },
      extensions: createExtensions({ enableLivePreview: true, enableLineNumbers: false }),
    }),
    parent: document.body,
  });
  return view;
};
const text = () => view.state.doc.toString();
const dirs = () => [...view.dom.querySelectorAll(".cm-line")].map((el) => el.getAttribute("dir"));
afterEach(() => view?.destroy());

describe("toggleFormat", () => {
  const bold = { before: "**", after: "**", placeholder: "bold text" };
  const italic = { before: "*", after: "*", placeholder: "italic text" };

  it("puts formatting on and takes it off again", () => {
    open("one two", 4, 7);
    toggleFormat(view, bold);
    expect(text()).toBe("one **two**");
    toggleFormat(view, bold);
    expect(text()).toBe("one two");
  });

  it("does not mistake bold for italic", () => {
    open("one **two**", 6, 9);
    toggleFormat(view, italic);
    expect(text()).toBe("one ***two***");
  });
});

describe("flipDirection", () => {
  it("turns a paragraph around, and back", () => {
    open("Hello there\n\nنوشته فارسی", 3);
    flipDirection(view);
    expect(text().startsWith("‏Hello")).toBe(true);
    expect(dirs()[0]).toBe("rtl");
    flipDirection(view);
    expect(text()).toBe("Hello there\n\nنوشته فارسی");
  });

  it("turns a whole list from any of its items", () => {
    open("- one\n- two\n- three", 9);
    flipDirection(view);
    expect(text()).toBe("- ‏one\n- two\n- three");
    expect(dirs()).toEqual(["rtl", "rtl", "rtl"]);
  });
});

describe("tidyPersianText and Tab", () => {
  it("tidies as one step that undoes", () => {
    open("كتاب ها\n\n`كد ها`", 0);
    expect(tidyPersianText(view)).toBe(true);
    expect(text()).toBe("کتاب‌ها\n\n`كد ها`");
    expect(tidyPersianText(view)).toBe(false);
  });

  it("tidies text whose lines ended the Windows way", () => {
    open("سلام\r\nدوم\r\nمي خواهم بروم\r\n\r\nپایان متن", 0);
    tidyPersianText(view);
    expect(text()).toBe("سلام\nدوم\nمی\u200Cخواهم بروم\n\nپایان متن");
  });

  it("nests a list item with Tab", () => {
    open("- one\n- two", 9);
    indentListOrTab(view);
    expect(text()).toBe("- one\n  - two");
  });
});
