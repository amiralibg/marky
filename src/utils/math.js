import katex from "katex";
import "katex/dist/katex.min.css";

/**
 * Maths, the same in Read and Live: one set of rules for what counts as a
 * formula, and one cached renderer.
 */

// `$…$` in a line of prose. Opening `$` is not followed by a space and closing
// `$` not preceded by one, and the closing one ends a word, so "from $5 to $10"
// stays money. Persian punctuation ends a word too.
export const INLINE_MATH_RE =
  /^(\$\$?)(?![\s$])((?:\\[^\n]|[^\\\n$])*?(?:\\[^\n]|[^\\\n$\s]))\1(?=[\s?!.,:;)\]}»،؛؟"'*_~|<-]|$)/;

// `$$ … $$` as a block of its own, on one line or several. A blank line ends a
// paragraph in TeX, so an unclosed `$$` never swallows the rest of the note.
export const BLOCK_MATH_RE =
  /^ {0,3}\$\$((?:\\[^\n]|[^\\\n$]|\$(?!\$)|\n(?![ \t]*(?:\n|$)))+?)\$\$[ \t]*(?:\n|$)/;

const cache = new Map();
const CACHE_LIMIT = 500;

/** KaTeX HTML for `tex`; an error renders as itself, in the error colour. */
export function renderMath(tex, displayMode = false) {
  const key = `${displayMode ? "D" : "I"}${tex}`;
  let html = cache.get(key);
  if (html !== undefined) {
    cache.delete(key);
  } else {
    html = katex.renderToString(tex, { throwOnError: false, displayMode });
  }
  cache.set(key, html);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return html;
}
