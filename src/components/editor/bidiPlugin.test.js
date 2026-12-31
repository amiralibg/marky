import { describe, it, expect, afterEach } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { forceParsing } from "@codemirror/language";
import { createExtensions } from "./extensions";

const views = [];

function createTestView(doc, options = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: createExtensions({
        enableLineNumbers: false,
        enableWikiLinkAutocomplete: false,
        ...options,
      }),
    }),
    parent: host,
  });
  views.push({ view, host });
  // The parser works against the clock, and a busy machine leaves it halfway.
  forceParsing(view, doc.length, 1e9);
  return view;
}

afterEach(() => {
  while (views.length) {
    const { view, host } = views.pop();
    view.destroy();
    host.remove();
  }
});

describe("CodeMirror Farsi BiDi plugin (Source & Live Preview)", () => {
  it("keeps every Farsi line dir='rtl' in Live Preview even with links, wikilinks, inline code, callouts, and tables", () => {
    const doc = [
      "# راهنمای کامل ویرایش فارسی و Markdown",
      "",
      "تابع console.log(x) و متد array[0] و نوع Map<string, number> باید سالم بمانند.",
      "این [لینک گوگل](https://google.com/search?q=test) و این [React Docs](https://react.dev/learn) هستند.",
      'کد خطی: دستور `console.log("سلام")` و `const x = arr[0]` را اجرا کن.',
      "ویکی‌لینک [[یادداشت روزانه]] و ==هایلایت مهم== و #برنامه‌نویسی.",
      "- [x] تسک انجام شده فارسی",
      "> [!NOTE] نکته مهم فارسی",
      ">",
      "> خط دوم داخل کال‌اوت.",
      "[^fn1]: توضیح پانویس فارسی.",
    ].join("\n");

    const view = createTestView(doc, { enableLivePreview: true, textDirection: "auto" });
    const lines = [...view.dom.querySelectorAll(".cm-line")];
    expect(lines.length).toBeGreaterThanOrEqual(11);

    // Every Farsi line — including empty lines following Farsi and bare `>` inside RTL callout — stays RTL.
    for (const line of lines) {
      expect(line.getAttribute("dir")).toBe("rtl");
      expect(line.classList.contains("cm-rtl-line")).toBe(true);
    }

    // Bare bracket syntax like `array[0]` and `[^fn1]` must not have its brackets stripped.
    expect(lines[2].textContent).toContain("array[0]");
    // The callout's tag is drawn as its icon.
    expect(lines[7].querySelector(".cm-lp-callout-tag svg")).not.toBeNull();
    expect(lines[7].textContent).toBe("نکته مهم فارسی");
    expect(lines[10].textContent).toContain("[^fn1]");
  });

  it("isolates inline code, callout tags, footnote markers, and balanced calls cleanly in Source mode", () => {
    const doc = [
      'دستور `console.log("سلام")` و `const x = arr[0]` را اجرا کن.',
      "> [!NOTE] نکته مهم فارسی",
      "[^fn1]: توضیح پانویس فارسی.",
      "تابع console.log(x) و array[0] و [React Docs](https://react.dev/learn) هستند.",
    ].join("\n");

    const view = createTestView(doc, { enableLivePreview: false, textDirection: "auto" });
    const lines = [...view.dom.querySelectorAll(".cm-line")];

    const isolatesOf = (lineEl) =>
      [...lineEl.querySelectorAll(".cm-bidi-isolate")].map((el) => el.textContent);

    expect(isolatesOf(lines[0])).toEqual(['`console.log("سلام")`', "`const x = arr[0]`"]);
    expect(isolatesOf(lines[1])).toEqual(["[!NOTE]"]);
    expect(isolatesOf(lines[2])).toEqual(["[^fn1]"]);
    expect(isolatesOf(lines[3])).toEqual([
      "console.log(x)",
      "array[0]",
      "[React Docs](https://react.dev/learn)",
    ]);
  });

  it("inherits RTL on new blank and prefix-only lines while typing in Farsi, then flips to LTR on English input", () => {
    const view = createTestView("سلام دنیا", { enableLivePreview: true, textDirection: "auto" });

    // Press Enter after a Farsi line -> new empty line stays RTL.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n" } });
    let lines = [...view.dom.querySelectorAll(".cm-line")];
    expect(lines[1].getAttribute("dir")).toBe("rtl");

    // Type a markdown task prefix -> still RTL (no jump to the left).
    view.dispatch({ changes: { from: view.state.doc.length, insert: "- [ ] " } });
    lines = [...view.dom.querySelectorAll(".cm-line")];
    expect(lines[1].getAttribute("dir")).toBe("rtl");

    // Type English prose -> flips cleanly to LTR.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "English task" } });
    lines = [...view.dom.querySelectorAll(".cm-line")];
    expect(lines[1].getAttribute("dir")).not.toBe("rtl");
  });

  it("honors explicit textDirection='rtl' on prose while keeping frontmatter and fenced code strictly LTR", () => {
    const doc = [
      "---",
      "title: یادداشت",
      "dir: rtl",
      "---",
      "",
      "React یک کتابخانه عالی است.",
      "```js",
      'const msg = "سلام";',
      "```",
    ].join("\n");

    const view = createTestView(doc, { enableLivePreview: false, textDirection: "rtl" });
    const lines = [...view.dom.querySelectorAll(".cm-line")];

    // Frontmatter (lines 0..3) strictly LTR
    expect(lines[0].getAttribute("dir")).toBe("ltr");
    expect(lines[1].getAttribute("dir")).toBe("ltr");
    // English-initial prose line forced RTL
    expect(lines[5].getAttribute("dir")).toBe("rtl");
    // Fenced code (lines 6..8) strictly LTR
    expect(lines[6].getAttribute("dir")).toBe("ltr");
    expect(lines[7].getAttribute("dir")).toBe("ltr");
    expect(lines[8].getAttribute("dir")).toBe("ltr");
  });

  it("lays out a Persian paragraph that opens with a Latin word from the right", () => {
    const view = createTestView(
      ["React یک کتابخانه است.", "", "Next.js چیست؟", "", "## API", "", "متن فارسی"].join("\n")
    );
    const dirs = [...view.dom.querySelectorAll(".cm-line")].map((el) => el.getAttribute("dir"));
    expect(dirs).toEqual(Array(7).fill("rtl"));
  });

  it("gives a mixed list one side and isolates items that run the other way", () => {
    const view = createTestView("- React و Vue\n- It runs fast.\n- نسخه جدید را منتشر کن");
    const lines = [...view.dom.querySelectorAll(".cm-line")];
    expect(lines.map((el) => el.getAttribute("dir"))).toEqual(["rtl", "rtl", "rtl"]);
    expect(lines[1].querySelector(".cm-bidi-isolate").textContent).toBe("It runs fast.");
  });

  it("isolates Persian words in code", () => {
    const view = createTestView('```js\nconst سلام = "درود";\n```');
    const line = view.dom.querySelectorAll(".cm-line")[1];
    expect([...line.querySelectorAll(".cm-bidi-isolate")].map((el) => el.textContent)).toEqual([
      "سلام",
      "درود",
    ]);
  });
});
