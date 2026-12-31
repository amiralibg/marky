/**
 * BiDi (bidirectional text) helpers.
 *
 * The Unicode Bidirectional Algorithm resolves neutral characters (spaces,
 * punctuation, brackets, arrows) by looking at the strong characters around
 * them. In a mixed English/Persian line that means punctuation between two
 * scripts gets pulled to the "wrong" side and separate phrases visually merge
 * into one reversed run — the text is technically correct but unreadable.
 *
 * The fix is isolation: wrap every run of the *opposite* direction in its own
 * bidi isolate (`<bdi>` in HTML, a `unicode-bidi: isolate` mark in CodeMirror).
 * An isolate counts as a single neutral object to the surrounding text, so the
 * runs stay in the order the author typed them while each one is still ordered
 * correctly inside itself.
 */

// Strong RTL letters only: Hebrew, Arabic/Persian letters (excluding weak
// digits ۰-۹ / ٠-٩, punctuation ، ؛ ؟, and combining diacritics), Syriac,
// Arabic Supplement/Extended, Thaana, and Presentation Forms.
export const RTL_CHAR =
  /[\u05D0-\u05EA\u05F0-\u05F4\u0620-\u064A\u066E-\u066F\u0671-\u06D5\u06EE-\u06EF\u06FA-\u06FF\u0710-\u072F\u074D-\u077F\u0780-\u07A5\u07B1\u0860-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;
// Latin, Greek, Cyrillic and friends.
export const LTR_CHAR = /[A-Za-z\u00C0-\u02AF\u0370-\u03FF\u0400-\u04FF\u1E00-\u1EFF]/;

const DIGIT = /[0-9\u0660-\u0669\u06F0-\u06F9]/;
// Weak RTL-script characters (Persian/Arabic-Indic digits and punctuation) used
// ONLY as a fallback when a line contains no strong characters at all (e.g.
// Jalali dates `۱۴۰۴/۰۹/۲۴` or a Persian list marker `۱. `).
const RTL_WEAK_CHAR = /[\u0660-\u0669\u06F0-\u06F9\u060C\u061B\u061F]/;

// Technical token prefixes that bind to an immediately following LTR run inside
// an RTL line (e.g. "/api/v1", "--flag", "$HOME", "@user", "#tag", "./file", ".obsidian").
const LTR_PREFIX_CHAR = /[/\\$@#~_+.-]/;
const LTR_BOUNDARY_BEFORE = /[\s`"'(«[{,،؛:]/;

const OPEN_TO_CLOSE = { "(": ")", "[": "]", "{": "}", "<": ">" };
const CLOSE_TO_OPEN = { ")": "(", "]": "[", "}": "{", ">": "<" };

// Markdown structural line prefixes that should not decide a line's direction
// (e.g. checking off `- [x] کار اول` or `> [!NOTE] نکته` must stay RTL).
const MD_LINE_PREFIX_RE =
  /^(?:\s*(?:>\s*)+(?:\[![^\]]+\][+-]?\s*)?|\s*(?:#{1,6}\s+|(?:[-*+]|(?:\d+|[۰-۹]+|[٠-٩]+)[.)])\s+(?:\[[^\]]\]\s+)?|\[\^[^\]]+\]:\s*))/;

/**
 * Strip leading Markdown syntax markers (headings, lists, checked/unchecked
 * task boxes, blockquotes, Obsidian callout tags, footnote definitions) so
 * direction detection inspects the user's prose rather than ASCII syntax.
 */
export function stripMarkdownLinePrefix(text) {
  if (!text) return "";
  let s = text;
  // Iteratively strip nested prefixes like `> - [x] کار` or `> [!tip] عنوان`.
  for (let pass = 0; pass < 4; pass++) {
    const next = s.replace(MD_LINE_PREFIX_RE, "");
    if (next === s) break;
    s = next;
  }
  return s;
}

/**
 * Normalize Persian/Arabic characters and digits for resilient search & matching:
 * unifies Arabic Yeh/Kaf/Tah-Marbuta to Persian forms, strips diacritics and
 * tatweel, and maps Persian/Arabic-Indic numerals to ASCII digits.
 */
export function normalizePersianText(text, { foldZwnj = false } = {}) {
  if (!text) return "";
  let out = String(text)
    .replace(/[\u064A\u0649]/g, "\u06CC") // ي / ى -> ی
    .replace(/\u0643/g, "\u06A9") // ك -> ک
    .replace(/[\u0629\u06C0]/g, "\u0647") // ة / ۀ -> ه
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "") // diacritics + tatweel
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  if (foldZwnj) {
    out = out.replace(/\u200C/g, " ");
  }
  return out;
}

/**
 * Arrows and bullets: never part of a word, always a structural separator.
 */
const HARD_SEPARATOR = /[\u2190-\u21FF\u27F0-\u27FF\u2900-\u297F\u2B00-\u2B11\u2022]/;
/**
 * Separators only when they stand alone between spaces. Spaced, "A / B / C" is
 * a list the author reads left-to-right; unspaced it is one compound term
 * (Persian words joined by a slash) that must stay a single run.
 */
const SOFT_SEPARATOR = /[/\\|>+]/;
const SPACE = /\s/;
const RTL_COMMA = /[،؛؟]/;

function isSeparator(text, i) {
  const ch = text[i];
  if (HARD_SEPARATOR.test(ch)) return true;
  if (!SOFT_SEPARATOR.test(ch)) return false;
  // Standalone only: " / " separates, "a/b" does not.
  const before = text[i - 1];
  const after = text[i + 1];
  return (before === undefined || SPACE.test(before)) && (after === undefined || SPACE.test(after));
}

const LTR = -1;
const RTL = 1;

/**
 * Strong direction of a UTF-16 code unit: `RTL`, `LTR`, or 0 for anything weak
 * or neutral. The same ranges as `RTL_CHAR` / `LTR_CHAR`, as comparisons rather
 * than a regex: this runs once per character of every visible line, on every
 * keystroke.
 */
function strongDirection(code) {
  if (code < 0x41) return 0;
  if (code < 0x5b) return LTR;
  if (code < 0x61) return 0;
  if (code < 0x7b) return LTR;
  if (code < 0xc0) return 0;
  if (code <= 0x2af) return LTR;
  if (code < 0x370) return 0;
  if (code <= 0x4ff) return LTR;
  if (code < 0x5d0) return 0;
  if (code <= 0x8ff) return RTL_CHAR.test(String.fromCharCode(code)) ? RTL : 0;
  if (code >= 0x1e00 && code <= 0x1eff) return LTR;
  if (code >= 0xfb1d && code <= 0xfdff) return RTL;
  if (code >= 0xfe70 && code <= 0xfefc) return RTL;
  return 0;
}

function charDirection(ch) {
  const dir = strongDirection(ch.charCodeAt(0));
  return dir === RTL ? "rtl" : dir === LTR ? "ltr" : null;
}

// An invisible mark the author put at the head of a block to say which way it
// runs (see `toggleBlockDirection`). It outranks any guess, here and in every
// other app, because the first-strong rule reads the same character.
const LEADING_MARK = /^[\s*_~"'«([{]*([\u200E\u200F\u061C\u2066\u2067])/;

const markDirection = (text) => {
  const mark = LEADING_MARK.exec(text)?.[1];
  if (!mark) return null;
  return mark === "\u200E" || mark === "\u2066" ? "ltr" : "rtl";
};

const PROSE_SAMPLE = 12000;

/**
 * Drop what a reader does not read as prose: inline code, URLs, link targets,
 * maths and HTML tags. A Persian sentence about `npm run build` is a Persian
 * sentence, however many Latin letters the command has.
 */
export function stripNonProse(text) {
  if (!text) return "";
  // Enough to tell a language by, and a bound on what one odd line can cost.
  if (text.length > PROSE_SAMPLE) return stripNonProse(text.slice(0, PROSE_SAMPLE));
  // Nothing to strip in the common case, and this runs per line.
  if (!/[`<$\]]|:\/\//.test(text)) return text;
  return text
    .replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ")
    .replace(/\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)?(?:\s+"[^"]*")?\)/g, "] ")
    .replace(/\[\[[^[\]|]*\|/g, "[[")
    .replace(/<\/?[a-zA-Z][^<>]*>/g, " ")
    .replace(/\$\$?[^$\n]+\$\$?/g, " ")
    .replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^\s)\]»]+/gi, " ");
}

/**
 * Count the words of `text` by script. A word belongs to the script of its
 * first strong letter; numbers and punctuation count for neither side.
 */
function countWordsByScript(text) {
  let rtl = 0;
  let ltr = 0;
  let first = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x20 || code === 0xa0) {
      inWord = false;
      continue;
    }
    if (inWord) continue;
    const dir = strongDirection(code);
    if (!dir) continue;
    inWord = true;
    if (!first) first = dir;
    if (dir === RTL) rtl++;
    else ltr++;
  }
  return { rtl, ltr, first };
}

// A line that closes the way a Persian sentence does.
const RTL_ENDING = /[؟،؛][\s*_"»)\]]*$/;

/**
 * Which way a block of prose runs: "rtl", "ltr", or null when it has no
 * letters to go by.
 *
 * The browser's own rule (`dir="auto"`) looks at the first strong letter and
 * nothing else, so «React یک کتابخانه است» — a Persian sentence that happens to
 * open with a product name, which is most technical Persian — is laid out left
 * to right with its full stop on the wrong side. This weighs the whole block
 * instead, by words, and lets the first letter settle only what is close.
 *
 * `context` is the direction of whatever the block sits in (the document, the
 * list, the quote). It decides genuinely mixed blocks, such as «React و Vue».
 */
export function resolveTextDirection(text, context = null) {
  if (!text) return null;
  const marked = markDirection(text);
  if (marked) return marked;

  const { rtl, ltr, first } = countWordsByScript(stripNonProse(text));
  const total = rtl + ltr;
  if (!total) return null;
  if (!ltr) return "rtl";
  if (!rtl) return "ltr";

  const share = rtl / total;
  if (first === RTL) {
    if (share >= 0.3) return "rtl";
    if (share < 0.15) return "ltr";
    return context ?? "rtl";
  }
  if (share >= 0.55) return "rtl";
  if (share <= 0.3) return "ltr";
  if (RTL_ENDING.test(text)) return "rtl";
  return context ?? (share > 0.5 ? "rtl" : "ltr");
}

/**
 * Direction of a block made of many short pieces — a list, a table. Latin
 * names are normal in Persian lists and the reverse is rare, so a sizeable
 * minority of Persian is enough to make the whole block Persian.
 */
export function resolveGroupDirection(text, context = null) {
  if (!text) return null;
  const marked = markDirection(text);
  if (marked) return marked;
  const { rtl, ltr } = countWordsByScript(stripNonProse(text));
  const total = rtl + ltr;
  if (!total) return null;
  const share = rtl / total;
  if (share >= 0.6) return "rtl";
  if (share <= 0.15) return "ltr";
  return context ?? (share >= 0.4 ? "rtl" : "ltr");
}

const SHORT_LABEL_WORDS = 4;

/**
 * Direction of a heading. «## React» over Persian paragraphs is a name used as
 * a title, not an English paragraph, so a short Latin heading in a Persian note
 * keeps to the note's side.
 */
export function resolveHeadingDirection(text, context = null) {
  const own = resolveTextDirection(text, context);
  if (own !== "ltr" || context !== "rtl" || markDirection(text)) return own;
  return countWordsByScript(stripNonProse(text)).ltr <= SHORT_LABEL_WORDS ? "rtl" : own;
}

const DOCUMENT_SAMPLE = 12000;

/** The direction a whole note mostly runs in, from its opening. */
export function detectDocumentDirection(markdown) {
  if (!markdown) return null;
  let sample = markdown.slice(0, DOCUMENT_SAMPLE);
  // Nothing to weigh in a note with no RTL letters, which is most notes.
  if (!RTL_CHAR.test(sample)) return LTR_CHAR.test(sample) ? "ltr" : null;
  sample = sample
    .replace(/^---\r?\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/, "")
    .replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|$(?![\s\S]))/gm, " ");
  const { rtl, ltr } = countWordsByScript(stripNonProse(sample));
  if (!rtl && !ltr) return null;
  return rtl / (rtl + ltr) >= 0.4 ? "rtl" : "ltr";
}

/**
 * Explicit direction of a string (see `resolveTextDirection`), falling back to
 * weak Persian/Arabic digits or punctuation only when no letters are present.
 * Returns "rtl", "ltr", or `null` for purely neutral/empty strings.
 */
export function detectExplicitDirection(text, context = null) {
  if (!text) return null;
  const resolved = resolveTextDirection(text, context);
  if (resolved) return resolved;
  // Only code, a URL or maths on the line: fall back to its own letters.
  for (let i = 0; i < text.length; i++) {
    const dir = charDirection(text[i]);
    if (dir) return dir;
  }
  if (RTL_WEAK_CHAR.test(text)) return "rtl";
  return null;
}

/** Base direction of a string, "ltr" when it has nothing to say. */
export function detectBaseDirection(text, context = null) {
  return detectExplicitDirection(text, context) ?? context ?? "ltr";
}

/**
 * Explicit direction for a Markdown line or block, ignoring leading ASCII
 * Markdown prefixes (`- [x]`, `> [!NOTE]`, `[^fn]:`, `#`, etc.).
 * Returns "rtl", "ltr", or `null` when the line has no directional content yet
 * (e.g. blank lines, bare `>`, `- `, `- [ ] `, `## `).
 */
export function detectExplicitMarkdownLineDirection(text, context = null) {
  if (!text) return null;
  const stripped = stripMarkdownLinePrefix(text);
  const explicit = detectExplicitDirection(stripped, context);
  if (explicit) return explicit;
  // A Persian numbered list prefix typed on its own (e.g. `۱. `) has no text
  // after stripping, yet is unmistakably RTL.
  if (RTL_WEAK_CHAR.test(text)) return "rtl";
  return null;
}

/**
 * Base direction for a Markdown line or block, ignoring leading ASCII Markdown
 * prefixes (`- [x]`, `> [!NOTE]`, `[^fn]:`, `#`, etc.).
 */
export function detectMarkdownLineDirection(text) {
  return detectExplicitMarkdownLineDirection(text) ?? "ltr";
}

/** Back-compat alias used by the CodeMirror per-line direction plugin. */
export function isRTLLine(text) {
  return detectMarkdownLineDirection(text) === "rtl";
}

/**
 * Resolve explicit direction from note frontmatter properties (`dir`, `direction`, `rtl`).
 * Returns "rtl", "ltr", or null when not explicitly specified.
 */
export function resolvePropertiesDirection(properties) {
  if (!properties || typeof properties !== "object") return null;
  const raw = String(properties.dir || properties.direction || "")
    .trim()
    .toLowerCase();
  if (raw === "rtl" || raw === "ltr") return raw;
  const rtlVal = String(properties.rtl ?? "")
    .trim()
    .toLowerCase();
  if (rtlVal === "true" || rtlVal === "yes" || rtlVal === "1") return "rtl";
  if (rtlVal === "false" || rtlVal === "no" || rtlVal === "0") return "ltr";
  return null;
}

/**
 * Find the runs that need isolating in `text`, given the block's base
 * direction. Returns `[{ start, end }]` character ranges (end exclusive),
 * covering every maximal run of the direction opposite to `baseDir`.
 *
 * Interior neutrals (spaces, commas, brackets) stay inside a run so real
 * sentences are not shredded into per-word isolates, but leading/trailing
 * neutrals are trimmed off so they resolve against the base direction.
 *
 * For LTR technical runs inside RTL text, immediately attached technical
 * prefixes (`/api/v1`, `--flag`, `$HOME`, `@user`, `#tag`) and balanced
 * call suffixes (`foo()`, `C++`, `C#`, `/dir/`) are kept inside the isolate
 * so punctuation stays on the proper side.
 */
export function findIsolateRuns(text, baseDir = "ltr") {
  const target = baseDir === "rtl" ? "ltr" : "rtl";
  const splitOnSeparators = baseDir === "ltr";
  // One-script text has nothing to isolate, and that is most lines.
  if (!(target === "rtl" ? RTL_CHAR : LTR_CHAR).test(text)) return [];
  const runs = [];

  let start = -1; // index of the first strong char of the open run
  let end = -1; // one past the last strong (or attached weak) char

  const expandRunEdges = (s, e) => {
    const minStart = runs.length ? runs[runs.length - 1].end : 0;

    // Scan delimiters strictly inside [s, e) so any bracket or quote opened
    // inside the run pulls its matching partner into the isolate instead of
    // leaving one half outside where the opposite base direction mirrors and
    // teleports it (e.g. `console.log(x)`, `array[0]`, `Map<K, V>`,
    // `[React Docs](https://react.dev)`).
    const openStack = [];
    const unmatchedClosers = [];
    for (let i = s; i < e; i++) {
      const ch = text[i];
      if (OPEN_TO_CLOSE[ch]) {
        openStack.push(OPEN_TO_CLOSE[ch]);
      } else if (CLOSE_TO_OPEN[ch]) {
        if (openStack.length > 0 && openStack[openStack.length - 1] === ch) {
          openStack.pop();
        } else if (openStack.length === 0) {
          unmatchedClosers.push(CLOSE_TO_OPEN[ch]);
        }
      } else if (ch === '"') {
        if (openStack.length > 0 && openStack[openStack.length - 1] === '"') {
          openStack.pop();
        } else {
          openStack.push('"');
        }
      } else if (ch === "'") {
        // Ignore apostrophes inside contractions like `don't` / `it's`.
        const prevIsLetter = i > 0 && LTR_CHAR.test(text[i - 1]);
        const nextIsLetter = i + 1 < text.length && LTR_CHAR.test(text[i + 1]);
        if (!(prevIsLetter && nextIsLetter)) {
          if (openStack.length > 0 && openStack[openStack.length - 1] === "'") {
            openStack.pop();
          } else {
            openStack.push("'");
          }
        }
      }
    }

    let ns = s;
    let ne = e;

    // Match unmatched interior closers backward (e.g. `[React](https://...)` or `![alt](img.png)`).
    while (
      unmatchedClosers.length > 0 &&
      ns > minStart &&
      text[ns - 1] === unmatchedClosers[unmatchedClosers.length - 1]
    ) {
      const matched = unmatchedClosers.pop();
      ns--;
      if (matched === "[" && ns > minStart && text[ns - 1] === "!") {
        ns--;
      }
    }

    if (baseDir === "rtl") {
      // Expand backward over attached technical prefixes like `/`, `--`, `$`, `@`, `#`, `./`, `.env`
      let prefixStart = ns;
      while (prefixStart > minStart && LTR_PREFIX_CHAR.test(text[prefixStart - 1])) {
        prefixStart--;
      }
      // Only keep prefix expansion if it starts at a clean boundary (avoid eating RTL punctuation)
      if (
        prefixStart < ns &&
        (prefixStart === 0 || LTR_BOUNDARY_BEFORE.test(text[prefixStart - 1]))
      ) {
        ns = prefixStart;
      }
    }

    // Expand forward over matching closers for unclosed interior openers, plus
    // technical suffixes (`()`, `[]`, `++`, `#`, `/`) in RTL lines.
    while (ne < text.length) {
      if (openStack.length > 0 && text[ne] === openStack[openStack.length - 1]) {
        openStack.pop();
        ne++;
      } else if (baseDir === "rtl" && text[ne] === "(" && text[ne + 1] === ")") {
        ne += 2;
      } else if (baseDir === "rtl" && text[ne] === "[" && text[ne + 1] === "]") {
        ne += 2;
      } else if (baseDir === "rtl" && text[ne] === "+" && text[ne + 1] === "+") {
        ne += 2;
      } else if (
        baseDir === "rtl" &&
        text[ne] === "#" &&
        (ne + 1 === text.length || /[\s,،؛.!?)]/.test(text[ne + 1]))
      ) {
        ne += 1;
      } else if (
        baseDir === "rtl" &&
        text[ne] === "/" &&
        (ne + 1 === text.length || /[\s`"'»)]/.test(text[ne + 1]))
      ) {
        ne += 1;
      } else {
        break;
      }
    }
    return { start: ns, end: ne };
  };

  const close = () => {
    if (start !== -1) runs.push(expandRunEdges(start, end));
    start = -1;
    end = -1;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const dir = charDirection(ch);

    if (dir === target) {
      if (start === -1) start = i;
      end = i + 1;
    } else if (dir) {
      // A strong character of the base direction ends the run.
      close();
    } else if (start !== -1 && DIGIT.test(ch)) {
      // Digits after a strong char belong to the run ("قیمت 300").
      end = i + 1;
    } else if (start !== -1 && (splitOnSeparators ? isSeparator(text, i) : RTL_COMMA.test(ch))) {
      // «React، Vue، Svelte» is a Persian list of three names, read from the
      // right. As one Latin run it would come out in reverse.
      close();
    }
    // Other neutrals keep the run open; `end` trims them if nothing follows.
  }
  close();

  return runs;
}
