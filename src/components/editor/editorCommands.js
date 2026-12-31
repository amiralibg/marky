import { syntaxTree } from "@codemirror/language";
import { indentMore, insertTab } from "@codemirror/commands";
import { resolveHeadingDirection, resolveTextDirection } from "../../utils/bidi";
import { tidyPersian } from "../../utils/tidyPersian";
import { contextDirection } from "./documentDirection";

/**
 * Wrap the selection in `before`…`after`, or unwrap it when it already is.
 * With nothing selected and the caret inside a wrapped phrase, unwraps that.
 */
export function toggleFormat(view, { before, after = "", placeholder = "" }) {
  const { state } = view;
  const { from, to } = state.selection.main;
  const selected = state.sliceDoc(from, to);
  const symmetric = before === after && before.length > 0;

  if (symmetric) {
    // `*` must not take half of a `**`.
    const lone = (text, at, step) => text !== before[0] || before.length > 1 || at + step < 0;
    const outside =
      state.sliceDoc(from - before.length, from) === before &&
      state.sliceDoc(to, to + after.length) === after &&
      lone(state.sliceDoc(from - before.length - 1, from - before.length), from, -2);
    if (outside) {
      view.dispatch({
        changes: [
          { from: from - before.length, to: from },
          { from: to, to: to + after.length },
        ],
        scrollIntoView: true,
        userEvent: "input.format",
      });
      return true;
    }
    if (
      selected.length > before.length * 2 &&
      selected.startsWith(before) &&
      selected.endsWith(after) &&
      !(before.length === 1 && selected.startsWith(before + before))
    ) {
      const inner = selected.slice(before.length, -after.length);
      view.dispatch({
        changes: { from, to, insert: inner },
        selection: { anchor: from, head: from + inner.length },
        userEvent: "input.format",
      });
      return true;
    }
  }

  const body = selected || placeholder;
  view.dispatch({
    changes: { from, to, insert: before + body + after },
    // The words stay selected, so a second press undoes the first and a
    // placeholder is replaced by typing.
    selection: { anchor: from + before.length, head: from + before.length + body.length },
    scrollIntoView: true,
    userEvent: "input.format",
  });
  return true;
}

const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s/;

/** Tab nests a list item; anywhere else it is a tab. */
export const indentListOrTab = (view) => {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  return LIST_LINE.test(line.text) ? indentMore(view) : insertTab(view);
};

const MARK = /^[‎‏]/;
const PREFIX =
  /^\s*(?:>\s*)*(?:\[![^\]]+\][+-]?\s*)?(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+(?:\[[^\]]\]\s+)?)?/;

/**
 * Turn the block at the caret to face the other way.
 *
 * Done with one invisible Unicode mark at the start of its text, the standard
 * way to say it: Marky reads it, and so does every other app that lays out
 * Persian. Pressing again takes it back out.
 */
export function flipDirection(view) {
  const { state } = view;
  const { doc } = state;
  const head = state.selection.main.head;

  // A list and a quote have one side for all of them: the mark goes first.
  let start = doc.lineAt(head).from;
  for (let node = syntaxTree(state).resolveInner(head, -1); node; node = node.parent) {
    if (/^(?:Paragraph|BulletList|OrderedList|Blockquote)$/.test(node.name)) start = node.from;
  }
  const line = doc.lineAt(start);
  const at = line.from + PREFIX.exec(line.text)[0].length;
  const text = doc.sliceString(at, line.to);
  const context = contextDirection(state);
  const resolve = /^\s*#/.test(line.text) ? resolveHeadingDirection : resolveTextDirection;

  if (MARK.test(text)) {
    view.dispatch({ changes: { from: at, to: at + 1 }, userEvent: "input.direction" });
    return true;
  }
  const mark = (resolve(text, context) ?? context) === "rtl" ? "‎" : "‏";
  view.dispatch({ changes: { from: at, insert: mark }, userEvent: "input.direction" });
  return true;
}

/** Tidy the selected Persian, or the whole note. Returns whether it changed. */
export function tidyPersianText(view) {
  const { state } = view;
  const { empty, from, to } = state.selection.main;
  const range = empty ? { from: 0, to: state.doc.length } : { from, to };
  const before = state.sliceDoc(range.from, range.to);
  const after = tidyPersian(before);
  if (after === before) return false;
  // Line by line, so the caret and the undo step stay where the words are.
  const old = before.split("\n");
  const next = after.split("\n");
  const changes = [];
  if (old.length === next.length) {
    let pos = range.from;
    old.forEach((lineText, i) => {
      if (lineText !== next[i]) {
        changes.push({ from: pos, to: pos + lineText.length, insert: next[i] });
      }
      pos += lineText.length + 1;
    });
  } else {
    changes.push({ from: range.from, to: range.to, insert: after });
  }
  view.dispatch({ changes, userEvent: "input.tidy" });
  return true;
}
