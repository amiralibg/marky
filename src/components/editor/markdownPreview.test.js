import { beforeEach, describe, expect, it } from "vitest";
import { resolveTextDirection } from "../../utils/bidi";
import { tidyPersian } from "../../utils/tidyPersian";
import { renderMarkdownPreview, startMarkdownRender } from "./markdownPreview";
import {
  buildImageMarkdown,
  setAttachmentContext,
  setAttachmentIndex,
} from "../../utils/attachments";

const withFootnote = `# Title\n\nBody text.[^1]\n\n[^1]: The note.\n`;
const withoutFootnote = `# Plain\n\nNothing to reference here.\n`;

describe("renderMarkdownPreview", () => {
  it("puts the footnote section after the body, not above the title", () => {
    const html = renderMarkdownPreview(withFootnote);
    expect(html.indexOf("<h1")).toBeLessThan(html.indexOf("data-footnotes"));
    expect(html).toContain('<li id="footnote-1">');
  });

  // marked-footnote latches a per-document flag while lexing and clears it from
  // its `walkTokens` hook — a hook `marked.parse()` runs and `lexer` + `parser`
  // do not. Left latched, the next document never got its footnotes token
  // seeded, and the reference tokenizer threw reading `lexer.tokens[0]`: a note
  // with footnotes rendered once and failed every time after.
  it("renders a note with footnotes the same way every time", () => {
    const first = renderMarkdownPreview(withFootnote);

    renderMarkdownPreview(withoutFootnote);
    expect(renderMarkdownPreview(withFootnote)).toBe(first);

    renderMarkdownPreview(withFootnote);
    expect(renderMarkdownPreview(withFootnote)).toBe(first);
  });

  it("renders the blocks the renderer overrides", () => {
    const html = renderMarkdownPreview(
      ["> Quoted.", "", "$$x^2$$", "", "```js", "const a = 1;", "```"].join("\n")
    );
    expect(html).toContain("<blockquote dir=");
    expect(html).toContain("katex");
    expect(html).toContain('class="hljs language-js"');
  });

  it("still resolves wiki links while walking tokens", () => {
    expect(renderMarkdownPreview("See [[Some Note]].")).toContain(
      'data-wikilink-target="Some Note"'
    );
  });
});

// A vault imported from Obsidian writes its images as file paths, which a
// webview served from `tauri://localhost` cannot load. Every one of these used
// to render as a broken icon.
describe("images", () => {
  const VAULT = "/Vault";

  beforeEach(() => {
    setAttachmentContext({ notePath: `${VAULT}/Notes/Trip.md`, vaultRoot: VAULT });
    setAttachmentIndex(
      [{ path: `${VAULT}/attachments/shot.png` }, { path: `${VAULT}/Notes/beside.png` }],
      VAULT
    );
  });

  it("resolves a note-relative markdown image to a real file", () => {
    const html = renderMarkdownPreview("![A shot](beside.png)");
    expect(html).toContain("/Vault/Notes/beside.png");
    expect(html).toContain('alt="A shot"');
  });

  it("resolves an Obsidian embed by name alone", () => {
    const html = renderMarkdownPreview("![[shot.png]]");
    expect(html).toContain("<img ");
    expect(html).toContain("/Vault/attachments/shot.png");
  });

  it("applies an embed's width", () => {
    expect(renderMarkdownPreview("![[shot.png|300]]")).toContain('width="300"');
  });

  it("leaves an embed of a non-image as a link", () => {
    const html = renderMarkdownPreview("![[Some Note]]");
    expect(html).not.toContain("<img ");
    expect(html).toContain('data-wikilink-target="Some Note"');
  });

  it("leaves remote and data URLs alone", () => {
    expect(renderMarkdownPreview("![](https://example.com/a.png)")).toContain(
      'src="https://example.com/a.png"'
    );
  });

  it("refuses a script URL", () => {
    expect(renderMarkdownPreview("![bad](javascript:alert(1))")).not.toContain("<img ");
  });

  // The end-to-end shape of the bug: a screenshot dragged in from macOS wrote a
  // link whose narrow no-break space ended the URL, so the parser never saw an
  // image at all and the note showed the markdown source as text.
  it("renders a link to a macOS screenshot as an image, not as text", () => {
    const file = "Screenshot 2026-08-18 at 9.55.54\u202fPM.png";
    setAttachmentIndex([{ path: `${VAULT}/attachments/${file}` }], VAULT);

    const link = buildImageMarkdown(`${VAULT}/attachments/${file}`, `${VAULT}/Notes/Trip.md`, "");
    const html = renderMarkdownPreview(link);

    expect(html).toContain("<img ");
    expect(html).toContain("%E2%80%AF");
    // Nothing of the source markup survives into the output.
    expect(html).not.toContain("](");
  });

  // The other half of the same fact: leave that character raw and the parser
  // gives up on the link, which is exactly what the note used to show.
  it("cannot parse the same link when the space is left raw", () => {
    const raw = "![](attachments/Screenshot 9.55.54\u202fPM.png)";
    expect(renderMarkdownPreview(raw)).not.toContain("<img ");
  });
});

describe("task lists", () => {
  // A blank line between a task list and the list above it makes one *loose*
  // list, whose items wrap their text in <p>. The parser leaves a newline after
  // the checkbox there, and paragraphs preserve newlines, so the box sat on its
  // own line above its text.
  it("keeps the checkbox on the same line as its text in a loose list", () => {
    const html = renderMarkdownPreview("- plain item\n\n- [x] Done thing\n- [ ] Open thing\n");
    expect(html).toMatch(/type="checkbox"[^>]*> Done thing/);
    expect(html).toMatch(/type="checkbox"[^>]*> Open thing/);
  });

  it("keeps the checkbox on the same line in a tight list", () => {
    const html = renderMarkdownPreview("- [x] Done thing\n- [ ] Open thing\n");
    expect(html).toMatch(/type="checkbox"[^>]*> Done thing/);
  });

  it("renders Obsidian custom task statuses", () => {
    const html = renderMarkdownPreview("- [-] Cancelled\n- [/] In progress\n");
    expect(html).toContain('data-task-status="-"');
    expect(html).toContain('data-task-status="/"');
  });
});

describe("Obsidian syntax & Farsi BiDi preview", () => {
  it("renders Obsidian callouts including collapsible and Persian RTL callouts", () => {
    const html = renderMarkdownPreview("> [!tip]+ نکته مهم\n> محتوای فارسی اینجاست\n");
    expect(html).toContain('<details class="callout callout-tip"');
    expect(html).toContain('dir="rtl"');
    expect(html).toMatch(/<details[^>]* open(=""|>| )/);
    expect(html).toContain("نکته مهم");
  });

  it("renders ==highlights== and strips %%comments%%", () => {
    const html = renderMarkdownPreview("Hello ==important== %%secret note%% world");
    expect(html).toContain("<mark>important</mark>");
    expect(html).not.toContain("secret note");
  });

  it("attaches data-block-id and strips raw ^block-id markers", () => {
    const html = renderMarkdownPreview("Remember this paragraph ^key-point\n");
    expect(html).toContain('id="block-key-point"');
    expect(html).toContain('data-block-id="key-point"');
    expect(html).not.toContain("^key-point");
  });

  it("sets dir=rtl on Persian lists and tables while keeping code blocks and inline code LTR", () => {
    const html = renderMarkdownPreview(
      "- مورد اول\n- مورد دوم\n\n| نام | نقش |\n| --- | --- |\n| علی | مدیر |\n\nکد `/api/v1` است\n\n```js\nconst x = 'سلام';\n```\n"
    );
    expect(html).toContain('<ul dir="rtl">');
    expect(html).toContain('<table dir="rtl">');
    expect(html).toContain('<code dir="ltr">/api/v1</code>');
    expect(html).toContain('<div class="code-block-wrapper" dir="ltr">');
  });

  it("renders Persian and nested inline tags as clickable pills", () => {
    const html = renderMarkdownPreview("متن با #یادداشت و #work/project اینجاست");
    expect(html).toContain('data-tag="یادداشت"');
    expect(html).toContain('data-tag="work/project"');
  });

  it("honors explicit textDirection='rtl' on English-initial prose while keeping code strictly LTR", () => {
    const html = renderMarkdownPreview(
      "# React Guide\n\nReact یک کتابخانه است با `const x = 1`.\n\n- API اول\n",
      { textDirection: "rtl" }
    );
    expect(html).toContain('dir="rtl"><bdi dir="ltr">React Guide</bdi></h1>');
    expect(html).toContain(
      '<p dir="rtl"><bdi dir="ltr">React</bdi> یک کتابخانه است با <code dir="ltr">const x = 1</code>.</p>'
    );
    expect(html).toContain('<ul dir="rtl">');
    expect(html).toContain('<li dir="rtl"><bdi dir="ltr">API</bdi> اول</li>');
  });
});

describe("untrusted notes", () => {
  it("drops anything in a note that would run", () => {
    const html = renderMarkdownPreview(
      [
        '<img src="x" onerror="alert(1)">',
        "",
        "<script>alert(2)</script>",
        "",
        '[a](javascript:alert(3)) and <a href="JaVaScRiPt:alert(4)">b</a>',
        "",
        '<iframe src="https://evil.example"></iframe>',
        "",
        '<div style="position:fixed;inset:0">cover</div>',
      ].join("\n")
    );
    expect(html).not.toMatch(/onerror|<script|javascript:|evil\.example|position:\s*fixed/i);
    expect(html).toContain("cover");
  });

  it("leaves no link the app would follow in its own window", () => {
    const html = renderMarkdownPreview(
      [
        '<svg><a xlink:href="https://evil.example"><text>x</text></a></svg>',
        "",
        '<map name="m"><area href="https://evil.example" shape="rect"></map>',
        "",
        '<math href="https://evil.example"><mi>x</mi></math>',
        "",
        '<iframe class="md-pdf-frame" src="//evil.example/x.pdf"></iframe>',
        "",
        '<iframe class="md-pdf-frame" src="/local.html"></iframe>',
        "",
        '<iframe class="md-pdf-frame" src="/\\evil.example/x.pdf"></iframe>',
      ].join("\n")
    );
    expect(html).not.toMatch(/evil\.example|<iframe|<area/);
    expect(renderMarkdownPreview("[ok](https://good.example)")).toContain(
      'href="https://good.example"'
    );
  });

  it("does not let a note cover the app", () => {
    const html = renderMarkdownPreview('<div style="position:absolute;color:red">x</div>');
    expect(html).not.toContain("position");
    expect(html).toContain("red");
  });

  it("keeps the HTML people do write in notes", () => {
    const html = renderMarkdownPreview(
      "<kbd>⌘K</kbd> H<sub>2</sub>O <u>under</u>\n\n<details open><summary>More</summary>Body</details>\n"
    );
    expect(html).toContain("<kbd>⌘K</kbd>");
    expect(html).toContain("<sub>2</sub>");
    expect(html).toMatch(/<details open/);
  });

  it("keeps a formula's source for copying and screen readers", () => {
    const html = renderMarkdownPreview("Inline $a^2$ here");
    expect(html).toContain('<annotation encoding="application/x-tex">a^2</annotation>');
  });
});

describe("fenced code", () => {
  it("reads a title and marked lines from the info string", () => {
    const html = renderMarkdownPreview('```js title="app.js" {2}\nconst a = 1;\nconst b = 2;\n```');
    expect(html).toContain('<span class="code-block-title" dir="ltr">app.js</span>');
    expect(html).toContain('class="hljs language-js"');
    expect(html).toContain(
      '<span class="code-line is-marked"><span class="hljs-keyword">const</span> b'
    );
  });

  it("keeps a statement in order around Persian names and strings", () => {
    const html = renderMarkdownPreview('```js\nconst سلام = "درود دنیا";\n```');
    expect(html).toContain('<bdi dir="rtl">سلام</bdi>');
    expect(html).toContain('<bdi dir="rtl">درود دنیا</bdi>');
  });
});

describe("odd notes", () => {
  it("does not freeze on long unbroken lines", () => {
    const start = performance.now();
    for (const piece of ["a", "a.", "[[", "](", "<a", "`", "$", "-"]) {
      const line = piece.repeat(Math.ceil(60000 / piece.length));
      tidyPersian(`سلام ${line}`);
      resolveTextDirection(`سلام ${line}`);
    }
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it("numbers no task inside code, wherever the fence stands", () => {
    const { pieces, render } = startMarkdownRender(
      "- ```js\n  - [ ] in code\n  ```\n\n```x``` text\n\n- [ ] real\n",
      { taskLines: true, pieceSize: 4000 }
    );
    const holder = document.createElement("div");
    pieces.forEach((_, i) => holder.append(render(i)));
    expect(holder.querySelector("pre").textContent).toBe("- [ ] in code");
    expect(holder.querySelector("[data-task-line]").dataset.taskLine).toBe("7");
    expect(holder.textContent).not.toMatch(/[\uE000\uE001]/);
  });
});
