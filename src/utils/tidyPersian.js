import { parseFrontmatter } from "./frontmatter";

/**
 * Persian typing cleaned up, without touching a word's meaning.
 *
 * Text that came through an Arabic keyboard layout, a PDF or a chat app has
 * Arabic ي and ك where Persian has ی and ک, a space where a half-space
 * belongs («می خواهم»), and Latin commas and question marks. All of it looks
 * nearly right, and none of it can be found by searching for the right form.
 *
 * Only changes with one possible reading are made: «تر» after a space stays,
 * because it is also the word for wet.
 */

const ZWNJ = "‌";
const FA = "ء-غف-يٮ-ۓۺ-ۿ";

// Not prose, and not to be touched: fenced and inline code, maths, comments,
// link targets, wiki links, HTML tags, URLs, addresses.
const KEEP = new RegExp(
  [
    "^ {0,3}(`{3,}|~{3,})[^\\n]*\\n[\\s\\S]*?(?:^ {0,3}\\1[`~]*[ \\t]*$|$(?![\\s\\S]))",
    "(?<!`)(`+)(?!`)[\\s\\S]*?(?<!`)\\2(?!`)",
    "\\$\\$[\\s\\S]*?\\$\\$",
    "\\$[^$\\n]+\\$",
    "%%[\\s\\S]*?%%",
    // Each of these can only start in one place in a run of its own characters,
    // or stops at another start. Without that a long line of `[[` or of letters
    // is searched again from every character in it.
    "!?\\[\\[[^[\\]\\n]*\\]\\]",
    "\\]\\([^()\\n]*(?:\\([^()\\n]*\\)[^()\\n]*)?\\)",
    "<[^<>\\n]+>",
    "(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}://[^\\s)\\]»]+",
    "(?<![\\w.+-])[\\w.+-]{1,64}@[\\w.-]+",
  ].join("|"),
  "gim"
);

const tidyProse = (text) =>
  text
    // Arabic letter forms, and the presentation forms a PDF is full of.
    .replace(/[ﭐ-﷿ﹰ-ﻼ]+/g, (run) => run.normalize("NFKC"))
    .replace(/[يى]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/ـ+/g, "")
    // می خواهم → می‌خواهم, کتاب ها → کتاب‌ها
    .replace(new RegExp(`(^|[^${FA}${ZWNJ}])(ن?می) +(?=[${FA}])`, "gm"), `$1$2${ZWNJ}`)
    .replace(
      new RegExp(`([${FA}]) +(ها(?:ی(?:ی|م|ت|ش|مان|تان|شان)?)?)(?![${FA}${ZWNJ}])`, "g"),
      `$1${ZWNJ}$2`
    )
    // A half-space beside a real space, or doubled, does nothing.
    .replace(/‌{2,}/g, ZWNJ)
    .replace(/‌(?=[\s.,،؛:!؟)\]»]|$)|(^|[\s([«])‌/gm, "$1")
    // Punctuation that follows a Persian letter is Persian punctuation.
    .replace(new RegExp(`([${FA}\\u06F0-\\u06F9)»*_]) *,(?!\\d)`, "g"), (all, before, at, whole) =>
      nearPersian(whole, at) ? `${before}،` : all
    )
    .replace(new RegExp(`([${FA}])([»)*_]*) *;`, "g"), "$1$2؛")
    .replace(new RegExp(`([${FA}])([»)*_]*) *\\?`, "g"), "$1$2؟")
    .replace(new RegExp(`([،؛؟])(?=[${FA}])`, "g"), "$1 ")
    .replace(new RegExp(`([${FA}])[ \\t]+([،؛؟!:.])(?=\\s|$)`, "gm"), "$1$2")
    .replace(new RegExp(`([${FA}])\\.{3}`, "g"), "$1…");

const PERSIAN = new RegExp(`[${FA}]`);
const nearPersian = (text, at) => PERSIAN.test(text.slice(Math.max(0, at - 1), at + 1));

/** `markdown` with its Persian prose tidied; everything else byte for byte. */
export function tidyPersian(markdown) {
  if (!markdown || !PERSIAN.test(markdown)) return markdown;
  const { hasFrontmatter, body } = parseFrontmatter(markdown);
  const start = hasFrontmatter && markdown.endsWith(body) ? markdown.length - body.length : 0;
  const source = markdown.slice(start);

  let out = "";
  let at = 0;
  for (const match of source.matchAll(KEEP)) {
    out += tidyProse(source.slice(at, match.index)) + match[0];
    at = match.index + match[0].length;
  }
  return markdown.slice(0, start) + out + tidyProse(source.slice(at));
}
