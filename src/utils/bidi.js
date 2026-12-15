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

function isSeparator(text, i) {
  const ch = text[i];
  if (HARD_SEPARATOR.test(ch)) return true;
  if (!SOFT_SEPARATOR.test(ch)) return false;
  // Standalone only: " / " separates, "a/b" does not.
  const before = text[i - 1];
  const after = text[i + 1];
  return (before === undefined || SPACE.test(before)) && (after === undefined || SPACE.test(after));
}

function charDirection(ch) {
  if (RTL_CHAR.test(ch)) return "rtl";
  if (LTR_CHAR.test(ch)) return "ltr";
  return null;
}

/**
 * Explicit direction of a string, using the first-strong-character heuristic
 * (Unicode Bidi Algorithm rules P2/P3), falling back to weak Persian/Arabic
 * digits or punctuation only when no strong characters are present.
 * Returns "rtl", "ltr", or `null` for purely neutral/empty strings.
 */
export function detectExplicitDirection(text) {
  if (!text) return null;
  for (let i = 0; i < text.length; i++) {
    const dir = charDirection(text[i]);
    if (dir) return dir;
  }
  if (RTL_WEAK_CHAR.test(text)) return "rtl";
  return null;
}

/**
 * Base direction of a string, using the first-strong-character heuristic from
 * the Unicode Bidi Algorithm (rules P2/P3) — the same rule `dir="auto"` uses.
 */
export function detectBaseDirection(text) {
  return detectExplicitDirection(text) ?? "ltr";
}

/**
 * Explicit direction for a Markdown line or block, ignoring leading ASCII
 * Markdown prefixes (`- [x]`, `> [!NOTE]`, `[^fn]:`, `#`, etc.).
 * Returns "rtl", "ltr", or `null` when the line has no directional content yet
 * (e.g. blank lines, bare `>`, `- `, `- [ ] `, `## `).
 */
export function detectExplicitMarkdownLineDirection(text) {
  if (!text) return null;
  const stripped = stripMarkdownLinePrefix(text);
  const explicit = detectExplicitDirection(stripped);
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
    } else if (start !== -1 && splitOnSeparators && isSeparator(text, i)) {
      close();
    }
    // Other neutrals keep the run open; `end` trims them if nothing follows.
  }
  close();

  return runs;
}

// Elements whose text must keep its literal order, or whose contents are
// generated by another renderer (KaTeX, Mermaid, highlight.js).
const SKIP_TAGS = new Set([
  "PRE",
  "CODE",
  "SCRIPT",
  "STYLE",
  "TEXTAREA",
  "BDI",
  "BDO",
  "SVG",
  "MATH",
]);
const SKIP_CLASSES = ["katex", "mermaid", "mermaid-wrapper", "code-block-wrapper"];

function isSkipped(el) {
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    if (SKIP_TAGS.has(node.tagName)) return true;
    for (const cls of SKIP_CLASSES) {
      if (node.classList?.contains(cls)) return true;
    }
  }
  return false;
}

function resolvedDirection(el, cache) {
  if (cache.has(el)) return cache.get(el);
  // `dir="auto"` is resolved by the browser, so the computed style is the
  // block's real base direction — no need to re-run the heuristic here.
  let dir = "ltr";
  try {
    dir = window.getComputedStyle(el).direction === "rtl" ? "rtl" : "ltr";
  } catch {
    dir = "ltr";
  }
  cache.set(el, dir);
  return dir;
}

const INLINE_WRAPPER_TAGS = new Set([
  "STRONG",
  "B",
  "EM",
  "I",
  "A",
  "MARK",
  "DEL",
  "S",
  "SPAN",
  "U",
  "SMALL",
  "SUB",
  "SUP",
  "ABBR",
  "Q",
]);

/**
 * Wrap opposite-direction runs of every text node under `root` in `<bdi>`.
 * When an entire single-child inline element (like `<strong>سلام</strong>` or
 * `<a href="#">الف</a>`) is an opposite-direction run, isolate the inline
 * element directly (`dir` + `unicode-bidi: isolate`) so consecutive inline
 * runs separated by neutral punctuation (`→`, `/`) stay in logical order
 * without adding extra `<bdi>` nodes.
 */
export function isolateBidiRuns(root) {
  if (!root || typeof document === "undefined") return;
  // Cheap bail-out for the common case: a note with no RTL characters at all.
  if (!RTL_CHAR.test(root.textContent || "")) return;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const dirCache = new Map();
  const pending = [];
  const isolateElements = [];

  // Collect first, mutate after: inserting <bdi> or setting `dir` changes how
  // `dir="auto"` resolves on ancestors, so all base directions must be read up front.
  let node = walker.nextNode();
  while (node) {
    const text = node.nodeValue;
    const parent = node.parentElement;
    if (text && text.trim() && parent && !isSkipped(parent)) {
      const baseDir = resolvedDirection(parent, dirCache);
      const runs = findIsolateRuns(text, baseDir);
      if (runs.length) {
        const coversWholeNode =
          runs.length === 1 && runs[0].start === 0 && runs[0].end === text.length;
        if (coversWholeNode) {
          if (
            INLINE_WRAPPER_TAGS.has(parent.tagName) &&
            parent.childNodes.length === 1 &&
            !parent.hasAttribute("dir")
          ) {
            isolateElements.push({
              el: parent,
              dir: baseDir === "rtl" ? "ltr" : "rtl",
            });
          } else if (parent.childNodes.length > 1) {
            pending.push({ node, runs });
          }
        } else {
          pending.push({ node, runs });
        }
      }
    }
    node = walker.nextNode();
  }

  for (const { el, dir } of isolateElements) {
    el.setAttribute("dir", dir);
    el.style.unicodeBidi = "isolate";
  }

  for (const { node: textNode, runs } of pending) {
    const text = textNode.nodeValue;
    const frag = document.createDocumentFragment();
    let pos = 0;
    for (const { start, end } of runs) {
      if (start > pos) frag.appendChild(document.createTextNode(text.slice(pos, start)));
      const bdi = document.createElement("bdi");
      bdi.textContent = text.slice(start, end);
      frag.appendChild(bdi);
      pos = end;
    }
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
    textNode.parentNode?.replaceChild(frag, textNode);
  }
}
