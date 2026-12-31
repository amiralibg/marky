import { withRawMediaSrc } from "./attachments";
import { detectBaseDirection, detectDocumentDirection } from "./bidi";
import { applyTextDirection } from "./bidiDom";
import { parseFrontmatter } from "./frontmatter";
import { sanitizeToFragment } from "./sanitizeHtml";

/**
 * A note's body as HTML that stands on its own outside Marky: safe, laid out
 * for mixed-direction text the way Read mode is, and without the parts that
 * only work inside the app.
 *
 * @returns {{ html: string, direction: "rtl"|"ltr" }}
 */
export function renderForExport(noteName, markdown, markedParser) {
  const source = markdown || "";
  const parsed = parseFrontmatter(source);
  const body = parsed.hasFrontmatter ? parsed.body : source;
  const direction = detectDocumentDirection(body) ?? detectBaseDirection(noteName || "");

  // Rendered with the author's own image paths, not the app's `asset://` URLs —
  // those resolve to nothing once the file is outside Marky's webview.
  const holder = document.createElement("div");
  holder.appendChild(sanitizeToFragment(withRawMediaSrc(() => markedParser(body))));

  // KaTeX draws every formula twice: HTML that needs its stylesheet and fonts,
  // and MathML that every current browser sets by itself. A file on its own
  // has no stylesheet, so it keeps the MathML.
  for (const katex of holder.querySelectorAll(".katex")) {
    const math = katex.querySelector("math");
    if (math) katex.replaceChildren(math);
  }
  // The language label and copy button belong to the app.
  for (const header of holder.querySelectorAll(".code-block-header")) {
    const title = header.querySelector(".code-block-title");
    header.replaceChildren(...(title ? [title] : []));
    if (!title) header.remove();
  }
  applyTextDirection(holder, { context: direction });
  return { html: holder.innerHTML, direction };
}
