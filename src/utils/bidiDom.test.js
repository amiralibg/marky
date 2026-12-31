import { describe, expect, it } from "vitest";
import { applyTextDirection, findCodeIsolates, isolateCodeHtml } from "./bidiDom";

const layout = (html, options) => {
  const root = document.createElement("div");
  root.innerHTML = html;
  const before = root.textContent;
  applyTextDirection(root, options);
  // Layout never changes a word, whatever else it does.
  expect(root.textContent).toBe(before);
  return root;
};

describe("applyTextDirection", () => {
  it("isolates a Persian phrase in an English paragraph", () => {
    const root = layout("<p>Marquee shows «مشاور و مدرس» and scrolls along.</p>");
    expect(root.querySelector("p").dir).toBe("ltr");
    expect([...root.querySelectorAll("bdi")].map((el) => el.textContent)).toEqual(["مشاور و مدرس"]);
  });

  it("leaves a note without RTL letters untouched", () => {
    expect(layout("<p>nothing <b>to</b> do</p>").innerHTML).toBe("<p>nothing <b>to</b> do</p>");
  });

  it("isolates a phrase in one piece when formatting splits it", () => {
    const root = layout("<p>این React <strong>Native</strong> App است که ساختیم</p>");
    const runs = root.querySelectorAll("bdi");
    expect(runs).toHaveLength(1);
    expect(runs[0].innerHTML).toBe("React <strong>Native</strong> App");
  });

  it("isolates every phrase whole, however many a line has", () => {
    const words = {
      fa: ["متن", "فارسی", "کتابخانه", "است", "می‌شود"],
      en: ["React", "TypeScript", "Vite", "hook", "Node.js"],
    };
    let seed = 3;
    const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 300; round++) {
      const parts = [];
      for (let i = 0; i < 9; i++) {
        const pool = random(2) ? words.fa : words.en;
        const word = pool[random(pool.length)];
        const tag = [null, null, "strong", "em", "a"][random(5)];
        parts.push(tag ? `<${tag}>${word}</${tag}>` : word);
      }
      const root = layout(`<p>${parts.join(" ")}</p>`, { context: "rtl" });
      const base = root.querySelector("p").dir;
      // An isolate never starts or ends inside a word, and holds one script.
      for (const el of root.querySelectorAll("p [dir]")) {
        for (const word of el.textContent.split(" ")) {
          expect([...words.fa, ...words.en]).toContain(word);
          expect(words.fa.includes(word) ? "rtl" : "ltr").not.toBe(base);
        }
      }
    }
  });

  it("puts the direction on an inline element that is the whole run", () => {
    const root = layout("<p>hello there <strong>سلام</strong> → <em>خداحافظ</em> my friend</p>");
    expect(root.querySelectorAll("bdi")).toHaveLength(0);
    expect(root.querySelector("strong").dir).toBe("rtl");
    expect(root.querySelector("em").dir).toBe("rtl");
  });

  it("isolates the parts of a phrase no single element can hold", () => {
    const root = layout("<p>متن <strong>فارسی React</strong> Native است</p>");
    expect([...root.querySelectorAll("bdi")].map((el) => el.textContent)).toEqual([
      "React",
      "Native",
    ]);
  });

  it("gives a whole list one side, and isolates items that run the other way", () => {
    const root = layout(
      '<ul><li>React و Vue</li><li>The build runs in WebKit.</li><li>نسخه جدید را منتشر کن<ul dir="ltr"><li>Svelte</li></ul></li></ul>',
      { context: "rtl" }
    );
    const lists = root.querySelectorAll("ul");
    expect(lists[0].dir).toBe("rtl");
    // Nested lists inherit: a second `dir` could only disagree.
    expect(lists[1].hasAttribute("dir")).toBe(false);
    const english = root.querySelectorAll("li")[1];
    expect(english.innerHTML).toBe('<bdi dir="ltr">The build runs in WebKit.</bdi>');
  });

  it("keeps a task's checkbox out of the isolate", () => {
    const root = layout(
      '<ul><li>کار فارسی اول</li><li><input type="checkbox"> Ship it (today).</li></ul>'
    );
    expect(root.querySelectorAll("li")[1].innerHTML).toBe(
      '<input type="checkbox"> <bdi dir="ltr">Ship it (today).</bdi>'
    );
  });

  it("lays out each kept line of a paragraph on its own", () => {
    const root = layout("<p>این خط اول فارسی است\nReact is great, honestly.</p>");
    expect(root.querySelector("p").dir).toBe("rtl");
    expect(root.querySelector("bdi").textContent).toBe("React is great, honestly.");
  });

  it("keeps table columns on one edge", () => {
    const root = layout(
      '<div class="table-wrap"><table><thead><tr><th>نام</th><th>توضیح</th></tr></thead><tbody><tr><td>Vite</td><td>Build tool.</td></tr></tbody></table></div>'
    );
    expect(root.querySelector("table").dir).toBe("rtl");
    expect(root.querySelector(".table-wrap").dir).toBe("rtl");
    expect(root.querySelector("td").hasAttribute("dir")).toBe(false);
  });

  it("does not touch code, and forces every block when told to", () => {
    expect(layout("<pre><code>x = 'سلام' + 'hi'</code></pre>").querySelector("bdi")).toBe(null);
    const root = layout("<p>Only English here</p>", { direction: "rtl" });
    expect(root.querySelector("p").dir).toBe("rtl");
    expect(root.querySelector("bdi").dir).toBe("ltr");
  });

  it("numbers a list in the digits the note uses", () => {
    expect(
      layout("<p>سال ۱۴۰۵</p><ol><li>قدم اول</li></ol>").querySelector("ol").dataset.numerals
    ).toBe("persian");
    expect(
      layout("<p>سال 2026</p><ol><li>قدم اول</li></ol>").querySelector("ol").dataset.numerals
    ).toBeUndefined();
  });
});

describe("code", () => {
  it("isolates each RTL phrase and nothing between them", () => {
    const line = 'const سلام = "درود دنیا";';
    expect(findCodeIsolates(line).map((r) => line.slice(r.start, r.end))).toEqual([
      "سلام",
      "درود دنیا",
    ]);
    expect(isolateCodeHtml("<span>a</span>")).toBe("<span>a</span>");
  });
});
