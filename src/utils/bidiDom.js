import {
  RTL_CHAR,
  detectBaseDirection,
  findIsolateRuns,
  resolveGroupDirection,
  resolveHeadingDirection,
  resolveTextDirection,
} from "./bidi";

/**
 * Lay out a rendered note's text direction.
 *
 * Runs on a *detached* fragment, before the note reaches the page. That is not
 * a detail: WebKit re-resolves `dir` on every ancestor each time a node under a
 * `dir="auto"` element changes, at 1–2 ms a time, and the version of this that
 * patched the live page took most of a second on a long Persian note. Here every
 * direction is worked out from the text and written once.
 *
 * Three rules:
 *
 *  1. A paragraph, heading or quote runs the way its own words run, judged as
 *     a whole (`resolveTextDirection`), with the note as the tie-breaker.
 *  2. A list or table has one direction for all of it, so its bullets and
 *     columns stay in line. An item that runs the other way keeps the shared
 *     edge and is isolated as a whole, full stop included.
 *  3. Inside a line, each phrase of the other script is isolated in one piece,
 *     even when formatting splits it: `React **Native** App` is one phrase.
 */

const ATOMIC_TAGS = new Set([
  "PRE",
  "CODE",
  "SCRIPT",
  "STYLE",
  "TEXTAREA",
  "SVG",
  "MATH",
  "IMG",
  "INPUT",
  "BR",
  "AUDIO",
  "VIDEO",
  "IFRAME",
  "BUTTON",
  "BDI",
  "BDO",
]);
const ATOMIC_CLASSES = [
  "katex",
  "katex-display",
  "mermaid",
  "mermaid-wrapper",
  "code-block-wrapper",
  "markdown-blank-lines",
  "md-media-embed",
  "md-pdf-embed",
  "md-tag",
];
const BLOCK_TAGS = new Set([
  "P",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "UL",
  "OL",
  "LI",
  "DL",
  "DT",
  "DD",
  "BLOCKQUOTE",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
  "TH",
  "TD",
  "CAPTION",
  "DIV",
  "SECTION",
  "ARTICLE",
  "ASIDE",
  "HEADER",
  "FOOTER",
  "FIGURE",
  "FIGCAPTION",
  "DETAILS",
  "SUMMARY",
  "HR",
  "PRE",
]);
// Blocks of running text: each picks its own direction.
const PROSE_TAGS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "FIGCAPTION", "CAPTION"]);
const HEADING = /^H[1-6]$/;

const OBJECT = "￼";
const PERSIAN_DIGIT = /[۰-۹]/;
const ARABIC_DIGIT = /[٠-٩]/;

const isElement = (node) => node?.nodeType === 1;
const tagOf = (el) => el.tagName.toUpperCase();

// Isolates made here, as opposed to a `<bdi>` the author wrote: their text is
// still the line's text, and later offsets count it.
const made = new WeakSet();

function isAtomic(el) {
  if (made.has(el)) return false;
  if (ATOMIC_TAGS.has(tagOf(el))) return true;
  for (const name of ATOMIC_CLASSES) if (el.classList?.contains(name)) return true;
  return false;
}

const isBlock = (node) => isElement(node) && BLOCK_TAGS.has(tagOf(node));

/** The words of `node` that a reader reads: no code, maths, media or chrome. */
function proseText(node) {
  if (node.nodeType === 3) return node.nodeValue;
  if (isElement(node)) {
    if (isAtomic(node)) return node.classList?.contains("md-tag") ? node.textContent : " ";
    // "Tip" over a Persian callout is Marky's label, not the author's word.
    if (node.hasAttribute("data-default-title")) return " ";
  }
  let text = "";
  for (let child = node.firstChild; child; child = child.nextSibling) {
    text += proseText(child);
    if (isBlock(child)) text += " ";
  }
  return text;
}

/** Text nodes and atomic elements of `root`, in order, with text offsets. */
function leavesOf(root) {
  const leaves = [];
  let offset = 0;
  const visit = (node) => {
    if (node.nodeType === 3) {
      const length = node.nodeValue.length;
      if (length) leaves.push({ node, start: offset, end: offset + length });
      offset += length;
    } else if (isElement(node)) {
      if (isAtomic(node)) {
        leaves.push({ node, start: offset, end: offset + 1, atomic: true });
        offset += 1;
      } else {
        for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
      }
    }
  };
  for (let child = root.firstChild; child; child = child.nextSibling) visit(child);
  return leaves;
}

const leafText = (leaves) =>
  leaves.map((leaf) => (leaf.atomic ? OBJECT : leaf.node.nodeValue)).join("");

const wrapNodes = (parent, first, last, dir) => {
  const bdi = parent.ownerDocument.createElement("bdi");
  bdi.setAttribute("dir", dir);
  made.add(bdi);
  parent.insertBefore(bdi, first);
  for (let node = first; node; ) {
    const next = node === last ? null : node.nextSibling;
    bdi.appendChild(node);
    node = next;
  }
};

/** Isolate the text range `[from, to)` of `root` as one `dir` run. */
function isolateRange(root, from, to, dir) {
  const leaves = leavesOf(root).filter((leaf) => leaf.start < to && leaf.end > from);
  if (!leaves.length) return;

  const last = leaves[leaves.length - 1];
  if (!last.atomic && last.end > to) last.node.splitText(to - last.start);
  const head = leaves[0];
  if (!head.atomic && head.start < from) head.node = head.node.splitText(from - head.start);

  // Climb from each end of the range until both sit under one parent. An end
  // that is in the middle of a wrapper cannot climb out of it.
  const ancestors = new Set();
  for (let node = head.node.parentNode; node; node = node.parentNode) {
    ancestors.add(node);
    if (node === root) break;
  }
  let shared = last.node.parentNode;
  while (shared && !ancestors.has(shared)) shared = shared.parentNode;

  const climb = (node, edge) => {
    while (node && node.parentNode !== shared) {
      if (node[edge]) return null;
      node = node.parentNode;
    }
    return node;
  };
  let first = shared && climb(head.node, "previousSibling");
  const end = shared && climb(last.node, "nextSibling");

  if (!first || !end) {
    // `**سلام React** Native`: the phrase starts inside the bold and ends
    // outside it, and no element can span that. Isolate the parts.
    for (const leaf of leaves) {
      if (leaf.atomic || !leaf.node.nodeValue.trim()) continue;
      // Spaces stay outside: inside an isolate they would move to its far edge
      // and leave the two parts touching.
      const value = leaf.node.nodeValue;
      const lead = value.length - value.trimStart().length;
      const node = lead ? leaf.node.splitText(lead) : leaf.node;
      const size = node.nodeValue.trimEnd().length;
      if (size < node.nodeValue.length) node.splitText(size);
      wrapNodes(node.parentNode, node, node, dir);
    }
    return;
  }

  if (first === end) {
    // Exactly one inline element: it can carry the direction itself.
    while (
      first.parentNode !== root &&
      !first.previousSibling &&
      !first.nextSibling &&
      isElement(first.parentNode) &&
      !first.parentNode.hasAttribute("dir")
    ) {
      first = first.parentNode;
    }
    if (isElement(first) && !isAtomic(first) && !first.hasAttribute("dir")) {
      first.setAttribute("dir", dir);
      return;
    }
    wrapNodes(first.parentNode, first, first, dir);
    return;
  }
  wrapNodes(shared, first, end, dir);
}

/**
 * Isolate everything in a run of inline content that goes against `base`.
 * `whole` marks content whose own direction decided `base`, so there is no
 * point asking whether it disagrees with it.
 */
function layoutInline(root, base, whole = false) {
  const text = leafText(leavesOf(root));
  if (!text.trim()) return;

  const ranges = [];
  let lineStart = 0;
  const lines = text.split("\n");
  for (const line of lines) {
    const from = lineStart;
    lineStart += line.length + 1;
    if (!line.trim()) continue;

    // The author's line breaks are kept on the page, so each line is laid out
    // on its own: an English line in a Persian paragraph is isolated whole,
    // which is what keeps its full stop at its end.
    const own = whole && lines.length === 1 ? base : resolveTextDirection(line, base);
    if (own && own !== base) {
      const lead = /^[\s￼]*/.exec(line)[0].length;
      const tail = /\s*$/.exec(line)[0].length;
      for (const run of findIsolateRuns(line, own)) {
        ranges.push({ from: from + run.start, to: from + run.end, dir: base });
      }
      ranges.push({ from: from + lead, to: from + line.length - tail, dir: own });
    } else {
      const other = base === "rtl" ? "ltr" : "rtl";
      for (const run of findIsolateRuns(line, base)) {
        ranges.push({ from: from + run.start, to: from + run.end, dir: other });
      }
    }
  }
  // Inner runs were pushed before the line that holds them, and wrapping moves
  // no text, so the offsets stay good throughout.
  for (const { from, to, dir } of ranges) if (to > from) isolateRange(root, from, to, dir);
}

/** `layoutInline` for loose inline nodes that share a parent with blocks. */
function layoutSegment(parent, nodes, before, base) {
  if (!nodes.length) return;
  const holder = parent.ownerDocument.createDocumentFragment();
  for (const node of nodes) holder.appendChild(node);
  layoutInline(holder, base);
  parent.insertBefore(holder, before);
}

/** The digits a note counts in, when they are not the Latin ones. */
export const numeralStyle = (text) =>
  PERSIAN_DIGIT.test(text) ? "persian" : ARABIC_DIGIT.test(text) ? "arabic" : null;

function layoutBlock(el, state) {
  const { base, context, forced, group } = state;
  if (isAtomic(el)) return;
  const tag = tagOf(el);

  if (PROSE_TAGS.has(tag) && !group) {
    const resolve = HEADING.test(tag) ? resolveHeadingDirection : resolveTextDirection;
    const own = forced ?? resolve(proseText(el), context);
    const dir = own ?? context;
    el.setAttribute("dir", dir);
    layoutInline(el, dir, !forced && !HEADING.test(tag));
    return;
  }

  let next = state;
  // Inside a list everything takes the list's side. The renderer had to say
  // something for each of them; what it said is not a decision.
  if (group && !forced) el.removeAttribute("dir");
  if (!group && (tag === "UL" || tag === "OL" || tag === "TABLE")) {
    const dir = forced ?? resolveGroupDirection(proseText(el), context) ?? context;
    el.setAttribute("dir", dir);
    if (el.parentNode?.classList?.contains("table-wrap")) el.parentNode.setAttribute("dir", dir);
    next = { ...state, base: dir, context: dir, group: true };
  } else if (
    tag === "BLOCKQUOTE" ||
    el.classList.contains("callout") ||
    el.classList.contains("md-transclusion")
  ) {
    const dir = forced ?? resolveTextDirection(proseText(el), context) ?? context;
    el.setAttribute("dir", dir);
    next = { ...state, base: dir, context: dir, group: false };
  } else if (el.getAttribute("dir") === "auto") {
    // Properties, titles: small pieces the renderer marked as standing alone.
    const dir = resolveTextDirection(proseText(el), null) ?? base;
    el.setAttribute("dir", dir);
    layoutInline(el, dir, true);
    return;
  }
  if (tag === "OL" && next.base === "rtl" && state.numerals) {
    el.setAttribute("data-numerals", state.numerals);
  }

  let inline = [];
  for (let child = el.firstChild; child; ) {
    const following = child.nextSibling;
    if (isBlock(child)) {
      layoutSegment(el, inline, child, next.base);
      inline = [];
      layoutBlock(child, next);
    } else {
      inline.push(child);
    }
    child = following;
  }
  layoutSegment(el, inline, null, next.base);
}

/**
 * Set `dir` and isolates throughout `root`, a detached fragment or element.
 *
 * @param {DocumentFragment|Element} root
 * @param {{direction?: "rtl"|"ltr"|null, context?: "rtl"|"ltr"|null}} options
 *   `direction` forces every block; `context` is the note's own direction and
 *   `numerals` its digits, for a caller laying out only part of the note.
 */
export function applyTextDirection(
  root,
  { direction = null, context = null, numerals = null } = {}
) {
  if (!root) return;
  const text = root.textContent || "";
  const forced = direction === "rtl" || direction === "ltr" ? direction : null;
  // The common case: a note with no RTL letters needs no work at all.
  if (!RTL_CHAR.test(text) && forced !== "rtl") return;

  const base = forced ?? context ?? detectBaseDirection(text.slice(0, 4000));
  const state = {
    base,
    context: base,
    forced,
    group: false,
    numerals: numerals ?? numeralStyle(text),
  };

  for (const tagEl of root.querySelectorAll(".md-tag")) {
    tagEl.setAttribute("dir", detectBaseDirection(tagEl.textContent));
  }

  // Persian has no italic; the stylesheet marks these by weight instead.
  for (const em of root.querySelectorAll("em, i")) {
    if (RTL_CHAR.test(em.textContent)) em.classList.add("rtl-emphasis");
  }

  let inline = [];
  for (let child = root.firstChild; child; ) {
    const following = child.nextSibling;
    if (isBlock(child)) {
      layoutSegment(root, inline, child, base);
      inline = [];
      layoutBlock(child, state);
    } else {
      inline.push(child);
    }
    child = following;
  }
  layoutSegment(root, inline, null, base);
}

const RTL_LETTER = "[\\u0590-\\u08FF\\uFB1D-\\uFDFF\\uFE70-\\uFEFC]";
// A phrase may hold spaces and the zero-width (non-)joiners Persian spells with.
const CODE_RTL_RUN = new RegExp(`${RTL_LETTER}(?:(?: |\\u200C|\\u200D)*${RTL_LETTER})*`, "g");

/** RTL words and phrases in a line of code, as `[{ start, end }]`. */
export function findCodeIsolates(text) {
  if (!RTL_CHAR.test(text)) return [];
  return Array.from(text.matchAll(CODE_RTL_RUN), (m) => ({
    start: m.index,
    end: m.index + m[0].length,
  }));
}

/**
 * Isolate RTL words in highlighted code.
 *
 * In `const سلام = "درود"` the ` = "` between the two words takes their
 * direction, and the line reads `const "درود" = سلام`. Isolated, each word is
 * right to left inside itself and the statement stays in order. Highlighted
 * markup is tags with ASCII class names around escaped text, so RTL letters
 * can only be text and a replace on the string is safe.
 */
export function isolateCodeHtml(html) {
  if (!html || !RTL_CHAR.test(html)) return html;
  return html.replace(CODE_RTL_RUN, '<bdi dir="rtl">$&</bdi>');
}
