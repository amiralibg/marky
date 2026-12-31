import { Decoration, Direction, EditorView, ViewPlugin } from "@codemirror/view";
import { RangeSet } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  RTL_CHAR,
  detectExplicitMarkdownLineDirection,
  findIsolateRuns,
  resolveGroupDirection,
  resolveHeadingDirection,
  resolveTextDirection,
  stripMarkdownLinePrefix,
} from "../../utils/bidi";
import { findCodeIsolates } from "../../utils/bidiDom";
import {
  contextDirection,
  documentDirectionField,
  forcedDirection,
  textDirectionFacet,
} from "./documentDirection";

/**
 * Text direction in the editor, by the same rules as Read mode
 * (`utils/bidiDom.js`): a paragraph runs the way its words run, a list or table
 * has one side for all of it, code never flips, and within a line each phrase
 * of the other script is isolated.
 */

const LIST_PREFIX_RE = /^\s*(?:>\s*)*(?:(?:[-*+]|(?:\d+|[۰-۹]+|[٠-٩]+)[.)])\s+(?:\[[^\]]\]\s+)?)?/;
const CALLOUT_TAG_RE = /^\s*(?:>\s*)+(\[![a-zA-Z0-9_-]+\][+-]?)/;
const TASK_MARKER_RE = /^\s*(?:>\s*)*(?:[-*+]|(?:\d+|[۰-۹]+|[٠-٩]+)[.)])\s+(\[[^\]]\])/;
// A tag is one word with its `#`, whichever way the line runs.
const RTL_TAG_RE = /(?<=^|[\s([{،؛:])#(?=[^\s#]*[\u0590-\u08FF])[\p{L}\p{N}_/\u200C-]+/gu;
const FOOTNOTE_REF_RE = /\[\^[a-zA-Z0-9_-]+\]/g;
// Enough of a long list or quote to know its script.
const GROUP_SAMPLE = 4000;

const rtlLine = Decoration.line({ attributes: { dir: "rtl", class: "cm-rtl-line" } });
const ltrLine = Decoration.line({ attributes: { dir: "ltr", class: "cm-ltr-line" } });

// The `bidiIsolate` spec is what lets CodeMirror map screen coordinates back
// to document positions; the `dir` attribute is what makes the browser isolate
// the run.
const isolate = {
  rtl: Decoration.mark({
    bidiIsolate: Direction.RTL,
    attributes: { dir: "rtl", class: "cm-bidi-isolate" },
  }),
  ltr: Decoration.mark({
    bidiIsolate: Direction.LTR,
    attributes: { dir: "ltr", class: "cm-bidi-isolate" },
  }),
};

export function frontmatterEndLine(doc) {
  if (doc.lines < 2 || doc.line(1).text.trim() !== "---") return 0;
  const limit = Math.min(doc.lines, 200);
  for (let n = 2; n <= limit; n++) {
    const text = doc.line(n).text.trim();
    if (text === "---" || text === "...") return n;
  }
  return 0;
}

const LISTS = new Set(["BulletList", "OrderedList"]);
const CODE_BLOCKS = new Set(["FencedCode", "CodeBlock", "HTMLBlock", "BlockMath"]);

/**
 * What the syntax tree says about the lines in view:
 * - `code`: line ranges that are source, always left to right;
 * - `blocks`: line ranges with one direction, outermost first;
 * - `atoms`: inline code and formulas per line, which keep their own order.
 */
function collectContext(state, from, to) {
  const { doc } = state;
  const forced = forcedDirection(state);
  const note = contextDirection(state);
  const code = [];
  const blocks = [];
  const rules = new Set();
  const atoms = new Map();
  const quotes = [];

  const lineOf = (pos) => doc.lineAt(pos).number;
  const range = (node) => ({ from: lineOf(node.from), to: lineOf(Math.max(node.from, node.to)) });
  const sample = (node) => doc.sliceString(node.from, Math.min(node.to, node.from + GROUP_SAMPLE));
  const contextAt = (pos) => {
    for (let i = quotes.length - 1; i >= 0; i--) if (pos <= quotes[i].end) return quotes[i].dir;
    return note;
  };

  const fmEnd = frontmatterEndLine(doc);
  if (fmEnd) code.push({ from: 1, to: fmEnd });

  let group = null;
  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      const { name } = node;
      if (CODE_BLOCKS.has(name)) {
        code.push(range(node));
        return false;
      }
      if (name === "HorizontalRule") {
        rules.add(lineOf(node.from));
        return false;
      }
      if (name === "InlineCode" || name === "InlineMath" || name === "URL") {
        // The address of `[text](address)` is one phrase with the link's text.
        const parent = name === "URL" ? node.node.parent?.name : "";
        if (parent === "Link" || parent === "Image") return false;
        const line = doc.lineAt(node.from);
        if (node.to <= line.to) {
          const list = atoms.get(line.number) || [];
          list.push({ from: node.from - line.from, to: node.to - line.from });
          atoms.set(line.number, list);
        }
        return false;
      }
      const inGroup = group && node.from < group.end;
      if (name === "Table" || LISTS.has(name)) {
        if (inGroup) return undefined;
        const text = sample(node).replace(/^\s*(?:>\s*)*[-*+]\s+(?:\[[^\]]\]\s+)?/gm, "");
        const dir = forced ?? resolveGroupDirection(text, contextAt(node.from)) ?? note ?? "ltr";
        group = { end: node.to };
        blocks.push({ ...range(node), dir, group: true });
        return undefined;
      }
      if (name === "Blockquote") {
        const text = sample(node).replace(/^\s*(?:>\s*)+(?:\[![^\]]+\][+-]?)?/gm, "");
        const dir = forced ?? resolveTextDirection(text, contextAt(node.from)) ?? note ?? "ltr";
        quotes.push({ end: node.to, dir });
        // Only for the lines inside that have nothing to say: `>` on its own.
        blocks.push({ ...range(node), dir, weak: true });
        return undefined;
      }
      if (inGroup) return undefined;
      if (name === "Paragraph" || name.startsWith("ATXHeading") || name.startsWith("Setext")) {
        const text = stripMarkdownLinePrefix(sample(node));
        const resolve = name === "Paragraph" ? resolveTextDirection : resolveHeadingDirection;
        const dir = forced ?? resolve(text, contextAt(node.from));
        if (dir) blocks.push({ ...range(node), dir });
      }
      return undefined;
    },
  });
  return { code, blocks, rules, atoms, forced, note };
}

const inRanges = (n, ranges) => ranges.some((r) => n >= r.from && n <= r.to);

/** Innermost block that has an opinion on line `n`. */
function blockAt(n, blocks) {
  let weak = null;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (n < block.from || n > block.to) continue;
    if (!block.weak) return block;
    weak ??= block;
  }
  return weak;
}

/**
 * A line with nothing on it yet follows the line above, so pressing Enter in a
 * Persian note keeps the caret on the right instead of jumping across and back
 * on the first letter.
 */
function inheritedDirection(doc, n, context) {
  for (let ln = n - 1; ln >= Math.max(1, n - 8); ln--) {
    if (inRanges(ln, context.code) || context.rules.has(ln)) break;
    const block = blockAt(ln, context.blocks);
    if (block) return block.dir;
    const own = detectExplicitMarkdownLineDirection(doc.line(ln).text, context.note);
    if (own) return own;
  }
  return context.note ?? "ltr";
}

/** Tokens of markdown that must not come apart in a right-to-left line. */
function markdownTokens(text) {
  const tokens = [];
  const callout = CALLOUT_TAG_RE.exec(text);
  if (callout) {
    tokens.push({ from: callout[0].length - callout[1].length, to: callout[0].length });
  }
  const task = TASK_MARKER_RE.exec(text);
  if (task && task[1] !== "[ ]") {
    tokens.push({ from: task[0].length - task[1].length, to: task[0].length });
  }
  if (text.includes("[^")) {
    for (const m of text.matchAll(FOOTNOTE_REF_RE)) {
      tokens.push({ from: m.index, to: m.index + m[0].length });
    }
  }
  return tokens;
}

const NONE = [];
const isolateCache = new Map();
const ISOLATE_CACHE_LIMIT = 2000;

/**
 * The isolates of one line laid out in direction `base`, as
 * `[{ from, to, dir }]` offsets into the line.
 */
export function lineIsolates(text, base, atoms = null) {
  // Nothing on the line goes against it.
  if (base !== "rtl" && !RTL_CHAR.test(text)) return NONE;
  // Every keystroke lays out every line in view, and all but one are the lines
  // they were a moment ago.
  const key = `${base}${atoms ? atoms.map((a) => `${a.from}-${a.to}`).join() : ""}\u0000${text}`;
  let found = isolateCache.get(key);
  if (!found) {
    found = findLineIsolates(text, base, atoms);
    if (isolateCache.size >= ISOLATE_CACHE_LIMIT) isolateCache.clear();
    isolateCache.set(key, found);
  }
  return found;
}

function findLineIsolates(text, base, atoms) {
  const rtl = base === "rtl";
  const other = rtl ? "ltr" : "rtl";

  const fixed = [...(atoms || []), ...(rtl ? markdownTokens(text) : [])];
  const tags = rtl || !text.includes("#") ? [] : [...text.matchAll(RTL_TAG_RE)];
  // Code and formulas are objects in the line, whatever letters they hold.
  let prose = text;
  for (const tag of tags) {
    prose =
      prose.slice(0, tag.index) +
      "\uFFFC".repeat(tag[0].length) +
      prose.slice(tag.index + tag[0].length);
  }
  for (const { from, to } of fixed) {
    prose = prose.slice(0, from) + "￼".repeat(to - from) + prose.slice(to);
  }

  const out = [];
  const start = LIST_PREFIX_RE.exec(prose)[0].length;
  const body = prose.slice(start);
  const own = resolveTextDirection(body, base);
  if (own && own !== base) {
    // The whole line runs the other way (an English item in a Persian list):
    // one isolate, full stop included, with the exceptions inside it.
    const end = text.trimEnd().length;
    if (end > start) out.push({ from: start, to: end, dir: own });
    for (const run of findIsolateRuns(body, own)) {
      out.push({ from: start + run.start, to: start + run.end, dir: base });
    }
  } else {
    for (const run of findIsolateRuns(prose, base)) {
      out.push({ from: run.start, to: run.end, dir: other });
    }
  }
  for (const tag of tags) {
    out.push({ from: tag.index, to: tag.index + tag[0].length, dir: "rtl" });
  }
  for (const { from, to } of fixed) {
    const covered = out.some((r) => r.dir === "ltr" && r.from <= from && r.to >= to);
    if (!covered && (rtl || RTL_CHAR.test(text.slice(from, to))))
      out.push({ from, to, dir: "ltr" });
  }
  return out;
}

function build(view, isHtml) {
  const { state } = view;
  const { doc } = state;
  const visible = view.visibleRanges;
  if (!visible.length) return { decorations: Decoration.none, isolates: RangeSet.empty };

  const lines = [];
  const isolates = [];
  const context = isHtml
    ? null
    : collectContext(state, visible[0].from, visible[visible.length - 1].to);

  // Hidden markup splits one line over several visible ranges; each line is
  // still laid out once.
  let last = 0;
  for (const { from, to } of visible) {
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;
      if (line.number <= last) continue;
      last = line.number;

      const isCode = isHtml || inRanges(line.number, context.code);
      let base = "ltr";
      if (!isCode) {
        const block = blockAt(line.number, context.blocks);
        base =
          (block?.weak
            ? (detectExplicitMarkdownLineDirection(line.text, block.dir) ?? block.dir)
            : block?.dir) ??
          (context.rules.has(line.number) ? "ltr" : null) ??
          context.forced ??
          detectExplicitMarkdownLineDirection(line.text, context.note) ??
          inheritedDirection(doc, line.number, context);
      }

      if (base === "rtl") lines.push(rtlLine.range(line.from));
      else if (isCode || context.forced === "ltr") lines.push(ltrLine.range(line.from));

      if (!line.length) continue;
      const runs = isCode
        ? findCodeIsolates(line.text).map((r) => ({ from: r.start, to: r.end, dir: "rtl" }))
        : lineIsolates(line.text, base, context.atoms.get(line.number));
      for (const run of runs) {
        if (run.to > run.from) {
          isolates.push(isolate[run.dir].range(line.from + run.from, line.from + run.to));
        }
      }
    }
  }
  return {
    decorations: Decoration.set([...lines, ...isolates], true),
    isolates: RangeSet.of(isolates, true),
  };
}

const signature = (ranges) => ranges.map((r) => `${r.from}:${r.to}`).join();

export function bidiSupport({ isHtml = false, textDirection = "auto" } = {}) {
  const plugin = ViewPlugin.define(
    (view) => ({
      ...build(view, isHtml),
      seen: signature(view.visibleRanges),
      update(update) {
        const seen = signature(update.view.visibleRanges);
        if (
          update.docChanged ||
          seen !== this.seen ||
          syntaxTree(update.startState) !== syntaxTree(update.state) ||
          contextDirection(update.startState) !== contextDirection(update.state)
        ) {
          Object.assign(this, build(update.view, isHtml));
          this.seen = seen;
        }
      },
    }),
    {
      decorations: (value) => value.decorations,
      provide: (self) =>
        EditorView.bidiIsolatedRanges.of((view) => view.plugin(self)?.isolates ?? Decoration.none),
    }
  );
  return [
    EditorView.perLineTextDirection.of(true),
    textDirectionFacet.of(textDirection),
    documentDirectionField,
    plugin,
  ];
}
