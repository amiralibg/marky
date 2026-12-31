import { tags } from "@lezer/highlight";
import { INLINE_MATH_RE } from "../../utils/math";

const DOLLAR = 36;

/**
 * Lezer syntax for `$inline$` and `$$ block $$` maths.
 *
 * Without it a formula is ordinary markdown to the editor: `a_1 + b_1` turns
 * italic, `\\` disappears, and in a Persian line the dollar signs drift to the
 * wrong ends. As nodes of the tree, formulas are left alone by everything that
 * walks it and can be rendered by Live preview.
 */
export const mathSyntax = {
  defineNodes: [
    { name: "InlineMath", style: tags.special(tags.string) },
    { name: "BlockMath", block: true, style: tags.special(tags.string) },
  ],
  parseInline: [
    {
      name: "InlineMath",
      before: "Emphasis",
      parse(cx, next, pos) {
        if (next !== DOLLAR || cx.char(pos - 1) === DOLLAR) return -1;
        const match = INLINE_MATH_RE.exec(cx.slice(pos, cx.end));
        if (!match) return -1;
        return cx.addElement(cx.elt("InlineMath", pos, pos + match[0].length));
      },
    },
  ],
  parseBlock: [
    {
      name: "BlockMath",
      before: "FencedCode",
      parse(cx, line) {
        const text = line.text.slice(line.pos);
        if (!text.startsWith("$$")) return false;
        const start = cx.lineStart + line.pos;
        const first = text.trimEnd();

        // `$$ x $$` on one line.
        if (first.length > 4 && first.endsWith("$$")) {
          if (first.slice(2, -2).includes("$$")) return false;
          cx.nextLine();
          cx.addElement(cx.elt("BlockMath", start, start + first.length));
          return true;
        }
        if (first.slice(2).includes("$$")) return false;

        let body = first.slice(2).trim().length;
        let end = start + first.length;
        let closed = false;
        while (cx.nextLine()) {
          const content = line.text.trimEnd();
          if (!content.trim()) break;
          end = cx.lineStart + content.length;
          if (content.endsWith("$$")) {
            body += content.slice(0, -2).trim().length;
            closed = true;
            cx.nextLine();
            break;
          }
          body += content.trim().length;
        }
        // Never closed, or empty: what was read is a paragraph after all.
        if (closed && body > 0) {
          cx.addElement(cx.elt("BlockMath", start, end));
        } else {
          cx.addElement(cx.elt("Paragraph", start, end));
        }
        return true;
      },
      // `$$` may interrupt a paragraph, like a fence does.
      endLeaf: (_cx, line) => /^\$\$\s*$/.test(line.text.slice(line.pos)),
    },
  ],
};
