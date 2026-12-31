/**
 * What follows the backticks of a fenced block: a language, and optionally a
 * title, lines to mark and line numbers.
 *
 *     ```js title="app.js" {2,4-6} showLineNumbers
 *     ```js:src/app.js
 *
 * The forms Docusaurus, Astro and most static sites already use, so a block
 * written for a site reads the same here.
 */

const MAX_MARKED = 2000;

export function parseFenceInfo(info = "") {
  const text = String(info || "").trim();
  const result = { lang: "", title: "", marked: new Set(), lineNumbers: false };
  if (!text) return result;

  let rest = text;
  const head = /^[^\s{]+/.exec(text)?.[0] ?? "";
  if (head && !head.includes("=")) {
    rest = text.slice(head.length);
    const colon = head.indexOf(":");
    result.lang = (colon > 0 ? head.slice(0, colon) : head).toLowerCase();
    if (colon > 0) result.title = head.slice(colon + 1);
  }

  const title = /\b(?:title|file(?:name)?)=(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(rest);
  if (title) result.title = title[1] ?? title[2] ?? title[3] ?? "";

  const lines = /\{([\d,\s-]+)\}/.exec(rest);
  if (lines) {
    for (const part of lines[1].split(",")) {
      const [from, to = from] = part.split("-").map((n) => Number.parseInt(n, 10));
      if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
      for (let n = from; n <= to && result.marked.size < MAX_MARKED; n++) result.marked.add(n);
    }
  }

  result.lineNumbers = /\b(?:showLineNumbers|lineNumbers|linenos)\b/i.test(rest);
  return result;
}

/**
 * Split highlighted markup into lines that are each valid on their own.
 *
 * A comment or template string can open a `<span>` on one line and close it
 * three lines later, so whatever is open at a line's end is closed there and
 * opened again on the next.
 */
export function splitHighlightedLines(html = "") {
  const lines = [];
  const open = [];
  let line = "";
  const token = /(<[^>]+>)|(\n)|([^<\n]+)/g;
  let match;
  while ((match = token.exec(html)) !== null) {
    const [text, tag, newline] = match;
    if (newline) {
      lines.push(line + "</span>".repeat(open.filter((t) => t.startsWith("<span")).length));
      line = open.join("");
      continue;
    }
    if (tag) {
      // `<bdi>` never crosses a line (see `isolateCodeHtml`), only spans do.
      if (tag.startsWith("<span")) open.push(tag);
      else if (tag === "</span>") open.pop();
    }
    line += text;
  }
  lines.push(line);
  return lines;
}
