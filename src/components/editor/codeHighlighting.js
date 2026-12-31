import { Decoration, ViewPlugin } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { parseFenceInfo } from "../../utils/codeFence";
import { highlightCode } from "./markdownPreview";

/**
 * Colour in fenced code while its source is showing: all of it in Source mode,
 * and the block you are in in Live mode. Uses the highlighter and the palette
 * Read mode uses, so a block keeps its colours in all three.
 */

const MAX_BLOCK = 20000;
const ENTITIES = { "&amp;": 1, "&lt;": 1, "&gt;": 1, "&quot;": 1, "&#x27;": 1, "&#39;": 1 };
const TOKEN =
  /<span class="([^"]+)">|<\/span>|<\/?bdi[^>]*>|(&(?:amp|lt|gt|quot|#x27|#39);)|([^<&]+|&)/g;

/** `[{ from, to, cls }]` offsets into the text that `html` highlights. */
export function highlightRanges(html) {
  const ranges = [];
  const stack = [];
  let pos = 0;
  for (const match of html.matchAll(TOKEN)) {
    if (match[1]) stack.push({ from: pos, cls: match[1] });
    else if (match[0] === "</span>") {
      const open = stack.pop();
      if (open && pos > open.from) ranges.push({ from: open.from, to: pos, cls: open.cls });
    } else if (match[2]) pos += ENTITIES[match[2]];
    else if (match[3]) pos += match[3].length;
  }
  return ranges;
}

const marks = new Map();
const markFor = (cls) => {
  let deco = marks.get(cls);
  if (!deco) marks.set(cls, (deco = Decoration.mark({ class: cls })));
  return deco;
};

function build(view) {
  const { state } = view;
  const out = [];
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        if (node.name !== "FencedCode") return undefined;
        const text = node.node.getChild("CodeText");
        const info = node.node.getChild("CodeInfo");
        if (!text || !info || text.to - text.from > MAX_BLOCK) return false;
        const { lang } = parseFenceInfo(state.sliceDoc(info.from, info.to));
        const code = state.sliceDoc(text.from, text.to);
        for (const r of highlightRanges(highlightCode(code, lang, { detectLanguage: false }))) {
          out.push(markFor(r.cls).range(text.from + r.from, text.from + r.to));
        }
        return false;
      },
    });
  }
  return Decoration.set(out, true);
}

export const codeHighlighting = () =>
  ViewPlugin.define(
    (view) => ({
      decorations: build(view),
      update(update) {
        if (
          update.docChanged ||
          update.viewportChanged ||
          syntaxTree(update.startState) !== syntaxTree(update.state)
        ) {
          this.decorations = build(update.view);
        }
      },
    }),
    { decorations: (value) => value.decorations }
  );
