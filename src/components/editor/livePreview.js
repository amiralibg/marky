import { EditorView, ViewPlugin, Decoration, WidgetType } from "@codemirror/view";
import { StateField, StateEffect, EditorState, EditorSelection } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { RTL_CHAR, resolveGroupDirection, resolveTextDirection } from "../../utils/bidi";
import { parseFenceInfo } from "../../utils/codeFence";
import { renderMath } from "../../utils/math";
import { contextDirection, forcedDirection, noteNumerals } from "./documentDirection";
import useNotesStore from "../../store/notesStore";
import { widgetSelectionHighlight } from "./widgetSelectionHighlight";
import {
  parsePipeTable,
  serializePipeTable,
  insertRow,
  insertColumn,
  removeRow,
  removeColumn,
  setColumnAlign,
} from "./tableEdit";
import { parseFrontmatter, patchFrontmatterBlock } from "../../utils/frontmatter";
import { copyText } from "../../utils/clipboard";
import {
  CALLOUT_ICONS,
  CALLOUT_TYPE_ALIASES,
  codeBodyHtml,
  detectCodeLanguage,
  highlightCode,
  renderMarkdownPiece,
} from "./markdownPreview";

// Fast non-cryptographic hash so `codeWrapState` never pins multi-KB strings in memory.
const hashCodeKey = (str) => {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${str.length}:${h >>> 0}`;
};

// ────────────────────────────────────────────────────────────────────────────
// Live Preview
//
// Obsidian-style inline rendering that stays inside CodeMirror. The document is
// always raw markdown (the single source of truth); we only *decorate* it:
//   • syntax markers (`#`, `**`, `` ` ``, `>` …) are hidden and the content is
//     styled inline, so the text reads like formatted prose;
//   • the moment the cursor/selection enters an element, its raw markdown is
//     revealed so you can edit it.
//
// This is a decoration layer only — no second render pane, no scroll sync.
// ────────────────────────────────────────────────────────────────────────────

const HEADING_NAMES = {
  ATXHeading1: 1,
  ATXHeading2: 2,
  ATXHeading3: 3,
  ATXHeading4: 4,
  ATXHeading5: 5,
  ATXHeading6: 6,
  SetextHeading1: 1,
  SetextHeading2: 2,
};

// A checkbox that reflects a `- [ ]` / `- [x]` task marker and toggles the
// underlying markdown when clicked.
class TaskCheckboxWidget extends WidgetType {
  constructor(checked, from, to) {
    super();
    this.checked = checked;
    this.from = from;
    this.to = to;
  }

  eq(other) {
    return other.checked === this.checked;
  }

  toDOM(view) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.checked;
    box.className = "cm-lp-task";
    box.setAttribute("aria-label", this.checked ? "Completed task" : "Task");
    // Prevent the click from also moving the cursor into the marker (which
    // would reveal the raw source and feel jumpy).
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", (e) => {
      e.preventDefault();
      const insert = this.checked ? "[ ]" : "[x]";
      const pos = view.posAtDOM(box) ?? this.from;
      const len = this.to - this.from;
      view.dispatch({ changes: { from: pos, to: pos + len, insert } });
    });
    return box;
  }

  ignoreEvent() {
    return false;
  }
}

// A rendered horizontal rule replacing `---` / `***` / `___`.
class HorizontalRuleWidget extends WidgetType {
  eq() {
    return true;
  }

  toDOM() {
    // Block-level, not an inline-block: see `remeasureOnImageLoad`.
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-hr-wrap";
    const hr = document.createElement("hr");
    hr.className = "cm-lp-hr";
    wrap.appendChild(hr);
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

/**
 * Keep CodeMirror's height map in step with a rendered widget.
 *
 * CodeMirror measures a widget by calling `getBoundingClientRect()` on the
 * element `toDOM` returned, and files that height in its height map. Anything
 * the element occupies *outside* its border box is space the map never learns
 * about: a `margin`, or the half-leading of the line box an `inline-block` is
 * dropped into. Every line below the widget then sits lower on screen than the
 * map believes, and the error accumulates widget by widget.
 *
 * Vertical motion is where that surfaces, and it is why `j` used to feel fine
 * while `k` did not. `posAtCoords` searches downward from a line's bottom edge,
 * which the drift only pads out; searching upward it compares the line's top
 * against its first character's real position, decides it has landed in the
 * line's top padding, and skips the line entirely — then repeats, so a single
 * `k` under a couple of rendered blocks could clear twenty lines at once.
 *
 * Hence the two rules every widget below follows: be block-level and space
 * yourself with padding, never margin; and if you contain an image — which
 * measures as zero-height until it loads, well after CodeMirror looked — ask
 * for a re-measure once it arrives.
 */
function remeasureOnImageLoad(dom, view) {
  for (const img of dom.querySelectorAll("img")) {
    if (img.complete) continue;
    const remeasure = () => view?.requestMeasure?.();
    img.addEventListener("load", remeasure, { once: true });
    img.addEventListener("error", remeasure, { once: true });
  }
}

/**
 * Move the cursor into a rendered block on click.
 *
 * Left to CodeMirror, a click on a block widget resolves to whichever edge of
 * the block is nearer, and that position can land *outside* it — the block then
 * stays rendered and the click looks like it did nothing. Every block widget
 * dispatches its own position instead, so "click it to edit it" always holds.
 */
function revealAt(view, pos) {
  view.dispatch({ selection: { anchor: Math.max(0, Math.min(pos, view.state.doc.length)) } });
  view.focus();
}

function revealOnClick(dom, view, pos) {
  dom.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const targetPos =
      typeof pos === "function" ? pos() : typeof pos === "number" ? pos : view.posAtDOM(dom);
    if (targetPos != null) revealAt(view, targetPos);
  });
}

/**
 * Where in the markdown source a click inside a rendered table landed.
 *
 * Rendered rows map to source lines one-for-one, except that the source has a
 * delimiter row (`| --- |`) after the header which the table never shows — so
 * every body row is one line further down than its visual index suggests.
 * Returns `{ line, column }` as offsets from the block's first line, or null.
 */
function tablePositionAt(target, lines) {
  const cell = target.closest?.("th, td");
  const row = cell?.closest("tr");
  const table = row?.closest("table");
  if (!cell || !row || !table) return null;

  const rows = Array.from(table.querySelectorAll("tr"));
  const rowIndex = rows.indexOf(row);
  if (rowIndex < 0) return null;
  const line = rowIndex === 0 ? 0 : rowIndex + 1;
  if (line >= lines.length) return null;

  // Land just inside the cell you clicked: after its opening pipe, past one
  // padding space. Escaped pipes (`\|`) are content, not separators.
  const cellIndex = Array.from(row.children).indexOf(cell);
  const text = lines[line];
  let pipes = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] !== "|") continue;
    pipes += 1;
    if (pipes === cellIndex + 1) {
      const column = text[i + 1] === " " ? i + 2 : i + 1;
      return { line, column: Math.min(column, text.length) };
    }
  }
  return { line, column: 0 };
}

/**
 * Which source line a click inside a rendered code block landed on. Code lines
 * never wrap (`white-space: pre` in the preview sheet), so they are uniform
 * height and the offset from the top of the <code> element gives the line
 * directly. `+ 1` skips the opening fence, which the rendered block hides.
 */
function codeLineAt(target, event, lineCount) {
  const code = target.closest?.("pre")?.querySelector("code");
  if (!code) return null;
  const rect = code.getBoundingClientRect();
  const lineHeight = parseFloat(getComputedStyle(code).lineHeight);
  if (!lineHeight) return null;
  const index = Math.floor((event.clientY - rect.top) / lineHeight);
  return { line: Math.min(Math.max(index, 0) + 1, lineCount - 1), column: 0 };
}

/**
 * Wrap preference for rendered code blocks, keyed by block source. A re-render
 * (any edit above the block) would otherwise reset the toggle; the map is
 * bounded because a document only ever holds so many distinct blocks.
 */
const codeWrapState = new Map();
const CODE_WRAP_LIMIT = 64;

const COMMON_LANGUAGES = [
  "javascript",
  "typescript",
  "python",
  "rust",
  "go",
  "bash",
  "json",
  "yaml",
  "html",
  "css",
  "sql",
];

/** A fenced block's two fences and what is between them. */
export function splitFence(source) {
  const lines = source.split("\n");
  const opening = lines[0];
  const ticks = /^(`{3,}|~{3,})/.exec(opening)?.[1] ?? "```";
  const last = lines.length > 1 ? lines[lines.length - 1].trim() : "";
  // A block still being typed has no closing fence, and its last line is code.
  const closed = last.length >= ticks.length && [...last].every((mark) => mark === ticks[0]);
  return {
    opening,
    closing: closed ? lines[lines.length - 1] : "",
    code: lines.slice(1, closed ? -1 : undefined).join("\n"),
  };
}

/** Put a block back together, with fences longer than any inside it. */
export function joinFence(opening, code, closing) {
  const ticks = /^(`{3,}|~{3,})/.exec(opening)?.[1] ?? "```";
  const mark = ticks[0];
  let length = ticks.length;
  for (const line of code.split("\n")) {
    const run = new RegExp(`^ {0,3}(\\${mark}{3,})\\s*$`).exec(line)?.[1];
    if (run) length = Math.max(length, run.length + 1);
  }
  const grown = mark.repeat(length);
  const head = length > ticks.length ? grown + opening.slice(ticks.length) : opening;
  const foot = !closing || closing.trim().length < length ? grown : closing;
  return `${head}\n${code}\n${foot}`;
}

/**
 * Hover chrome for a rendered fenced-code block: click the language label to
 * change it (rewrites the fence's info string in the source), copy with one
 * click, toggle soft wrapping. Everything else about the block is untouched.
 */
function attachCodeChrome(wrap, view, { source, raw, indent, from }) {
  const cleanups = [];
  wrap._lpCleanups = cleanups;
  const getFrom = () => view.posAtDOM(wrap) ?? from;
  const header = wrap.querySelector(".code-block-header");
  const copyBtn = wrap.querySelector(".code-copy-btn");
  if (!header) return;

  let copyResetTimer = null;
  let activeDismiss = null;
  cleanups.push(() => {
    if (copyResetTimer !== null) clearTimeout(copyResetTimer);
    if (activeDismiss) {
      document.removeEventListener("mousedown", activeDismiss);
      activeDismiss = null;
    }
  });

  // ── Copy ────────────────────────────────────────────────────────────────
  if (copyBtn) {
    copyBtn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    copyBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const text = wrap.querySelector("pre")?.textContent || copyBtn.dataset.code || "";
      copyText(text).then((ok) => {
        if (!ok) return;
        const copied = copyBtn.querySelector(".copy-icon");
        const check = copyBtn.querySelector(".check-icon");
        if (copied) copied.style.display = "none";
        if (check) check.style.display = "";
        if (copyResetTimer !== null) clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(() => {
          copyResetTimer = null;
          if (copied) copied.style.display = "";
          if (check) check.style.display = "none";
        }, 1400);
      });
    });
  }

  const closeMenu = () => {
    wrap.querySelector(".cm-lp-langmenu")?.remove();
    if (activeDismiss) {
      document.removeEventListener("mousedown", activeDismiss);
      activeDismiss = null;
    }
  };

  // ── Language picker ────────────────────────────────────────────────────
  const langLabel = header.querySelector(".code-block-lang");
  if (langLabel) {
    langLabel.classList.add("cm-lp-langpick");
    langLabel.title = "Change language";

    langLabel.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (wrap.querySelector(".cm-lp-langmenu")) {
        closeMenu();
        return;
      }

      const menu = document.createElement("div");
      menu.className = "cm-lp-langmenu";
      menu.setAttribute("role", "listbox");
      menu.setAttribute("aria-label", "Code language");

      const current = langLabel.textContent.trim().toLowerCase();
      for (const lang of ["text", ...COMMON_LANGUAGES]) {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "cm-lp-langopt";
        option.textContent = lang;
        option.setAttribute("role", "option");
        if (lang === current || (lang === "text" && !current)) {
          option.setAttribute("aria-selected", "true");
          option.classList.add("cm-lp-langopt-active");
        }
        option.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          closeMenu();

          // Rewrite the opening fence's info string in place.
          // Only the language: a title or marked lines after it stay put.
          const fence = source.match(/^(`{3,}|~{3,})[^\n`\s{]*/);
          const liveFrom = getFrom();
          if (
            !fence ||
            liveFrom == null ||
            view.state.doc.sliceString(liveFrom, liveFrom + raw.length) !== raw
          )
            return;
          const insert = lang === "text" ? "" : lang;
          view.dispatch({
            changes: {
              from: liveFrom + indent.length + fence[1].length,
              to: liveFrom + indent.length + fence[0].length,
              insert,
            },
          });
          view.focus();
        });
        menu.appendChild(option);
      }

      langLabel.appendChild(menu);
      activeDismiss = (e) => {
        if (menu.contains(e.target)) return;
        closeMenu();
      };
      document.addEventListener("mousedown", activeDismiss);
    });
  }

  // ── In-place editing ─────────────────────────────────────────────────────
  // The rendered code is directly editable, same contract as the table widget:
  // click in and type. Editing happens against plain text (typing inside
  // highlight spans would mangle them), but every keystroke re-highlights the
  // block and restores the caret, so colour tracks the text as you go.
  // Committing rewrites the block source, which rebuilds the widget with a
  // fresh render.
  const codeEl = wrap.querySelector("pre > code");
  if (codeEl) {
    try {
      codeEl.contentEditable = "plaintext-only";
    } catch {
      codeEl.contentEditable = "true";
    }
    codeEl.spellcheck = false;

    const { opening, closing, code: rawCodeText } = splitFence(source);
    const info = parseFenceInfo(opening.replace(/^[`~]+/, ""));
    const fenceLang = () => info.lang;
    // An unlabelled block is rendered with a detected language, so editing it
    // has to keep using that language rather than dropping to plain text. It is
    // detected once and then held: re-detecting per keystroke makes a block
    // strobe between colour schemes as the guess changes.
    let detectedLang = null;
    const activeLang = () => {
      const explicit = fenceLang();
      if (explicit) return explicit;
      if (detectedLang === null) detectedLang = detectCodeLanguage(rawCode());
      return detectedLang;
    };
    const rawCode = () => rawCodeText;

    // Drawn from the source. The Markdown parser widens tabs on the way through,
    // and committing its version would put spaces in a Makefile.
    codeEl.innerHTML = codeBodyHtml(rawCodeText, info);

    let editing = false;
    let typed = false;
    let highlightedHTML = null;
    let rehighlightTimer = null;
    let composing = false;
    cleanups.push(() => {
      if (rehighlightTimer !== null) clearTimeout(rehighlightTimer);
    });

    // Caret position as a character offset within the code text. Highlighting
    // only wraps text in spans (the text itself never changes), so a plain
    // character offset survives the re-render round trip.
    const caretTextOffset = () => {
      const sel = window.getSelection();
      if (!sel.rangeCount || !codeEl.contains(sel.anchorNode)) return null;
      const range = document.createRange();
      range.selectNodeContents(codeEl);
      range.setEnd(sel.getRangeAt(0).startContainer, sel.getRangeAt(0).startOffset);
      return range.toString().length;
    };
    const setCaretAtTextOffset = (offset) => {
      const walker = document.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT);
      let remaining = offset;
      let node = walker.nextNode();
      while (node) {
        if (remaining <= node.nodeValue.length) break;
        remaining -= node.nodeValue.length;
        node = walker.nextNode();
      }
      const range = document.createRange();
      if (node) range.setStart(node, Math.min(remaining, node.nodeValue.length));
      else {
        // Offset past every text node (empty block): park at the end.
        range.selectNodeContents(codeEl);
        range.collapse(false);
      }
      range.collapse(true);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    };

    const rehighlight = () => {
      const caret = caretTextOffset();
      if (caret === null) return;
      const scrollTop = codeEl.scrollTop;
      const scrollLeft = codeEl.scrollLeft;
      codeEl.innerHTML = highlightCode(codeEl.textContent, activeLang(), {
        detectLanguage: false,
      });
      setCaretAtTextOffset(caret);
      codeEl.scrollTop = scrollTop;
      codeEl.scrollLeft = scrollLeft;
    };
    const scheduleRehighlight = () => {
      clearTimeout(rehighlightTimer);
      rehighlightTimer = setTimeout(rehighlight, 120);
    };

    codeEl.addEventListener("compositionstart", () => {
      composing = true;
    });
    codeEl.addEventListener("compositionend", () => {
      composing = false;
      rehighlight();
    });

    codeEl.addEventListener("focus", () => {
      if (editing) return;
      editing = true;
      // The highlighted spans stay in the DOM. Flattening to `textContent`
      // here turned every block white the instant it was clicked into, and it
      // bought nothing: highlighting only wraps text, so the caret offsets
      // this widget works in are the same either way.
      highlightedHTML = codeEl.innerHTML;
    });

    codeEl.addEventListener("input", () => {
      typed = true;
      // Replacing the DOM mid-composition would cancel the IME session.
      if (!composing) scheduleRehighlight();
    });

    const commit = () => {
      if (!editing) return;
      clearTimeout(rehighlightTimer);
      editing = false;

      // The browser ends a block with a line break of its own as soon as Enter
      // is pressed at the end. One the source had is the author's.
      const shown = codeEl.textContent;
      const text = shown.endsWith("\n") && !rawCodeText.endsWith("\n") ? shown.slice(0, -1) : shown;
      const next = joinFence(opening, text, closing);

      const liveFrom = getFrom();
      if (
        typed &&
        text !== rawCodeText &&
        view &&
        liveFrom != null &&
        view.state.doc.sliceString(liveFrom, liveFrom + raw.length) === raw
      ) {
        // The dispatch rebuilds this widget; the fresh render re-highlights.
        const insert = indent
          ? next
              .split("\n")
              .map((line) => (line ? indent + line : line))
              .join("\n")
          : next;
        view.dispatch({ changes: { from: liveFrom, to: liveFrom + raw.length, insert } });
        return;
      }

      // Nothing changed (a stray click): put the highlighting back.
      if (highlightedHTML !== null && !composing) codeEl.innerHTML = highlightedHTML;
    };

    codeEl.addEventListener("blur", commit);
    codeEl.addEventListener("keydown", (event) => {
      // Escape is the "done" key: commit and leave the block rendered.
      if (event.key === "Escape") {
        event.preventDefault();
        codeEl.blur();
      }
    });
  }

  // ── Wrap toggle ─────────────────────────────────────────────────────────
  const wrapper = wrap.querySelector(".code-block-wrapper");
  if (wrapper && codeEl) {
    const wrapKey = hashCodeKey(source);
    let wrapped = codeWrapState.get(wrapKey) ?? false;
    const paint = () => wrapper.classList.toggle("cm-lp-code-wrap", wrapped);
    paint();

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "cm-lp-wrapbtn";
    toggle.title = wrapped ? "Disable soft wrap" : "Soft-wrap long lines";
    toggle.setAttribute("aria-label", "Toggle soft wrap");
    toggle.setAttribute("aria-pressed", String(wrapped));
    toggle.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M3 12h13a3 3 0 1 1 0 6h-4l2-2m-2 2 2 2M3 18h4"/></svg>';
    toggle.addEventListener("mousedown", (e) => e.preventDefault());
    toggle.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      wrapped = !wrapped;
      if (codeWrapState.size >= CODE_WRAP_LIMIT) codeWrapState.clear();
      codeWrapState.set(wrapKey, wrapped);
      paint();
      toggle.setAttribute("aria-pressed", String(wrapped));
      view?.requestMeasure?.();
    });
    header.insertBefore(toggle, copyBtn);
  }
}

/**
 * The YAML frontmatter as a live properties card.
 *
 * Same contract as the table: keys are labels, values are editable fields.
 * Lists render comma-separated and go back that way. Committing rewrites the
 * whole `--- … ---` region; emptying every field removes the frontmatter.
 * The `</>` chip drops to raw YAML.
 */
class FrontMatterWidget extends WidgetType {
  constructor(source, from, to) {
    super();
    this.source = source;
    this.from = from;
    this.to = to;
  }

  eq(other) {
    return other.source === this.source;
  }

  parse() {
    const parsed = parseFrontmatter(this.source);
    return parsed.hasFrontmatter ? parsed.attributes : {};
  }

  commit(view, attributes) {
    if (!view) return;
    const from = this.dom ? (view.posAtDOM(this.dom) ?? this.from) : this.from;
    const to = from + this.source.length;
    if (view.state.doc.sliceString(from, to) !== this.source) return;
    // Only the fields that were changed are written. The card cannot show a
    // comment or a nested value, so it must not be what decides their fate.
    const before = this.parse();
    const updates = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(attributes)])) {
      const was = before[key] ?? "";
      const now = attributes[key] ?? "";
      if (String(was).trim() !== String(now).trim()) updates[key] = now;
    }
    if (Object.keys(updates).length === 0) return;
    const insert = patchFrontmatterBlock(this.source, updates);
    if (insert === this.source) return;
    view.dispatch({ changes: { from, to, insert } });
  }

  toDOM(view) {
    let attributes = this.parse();

    const wrap = document.createElement("div");
    this.dom = wrap;
    wrap.className = "markdown-preview cm-lp-render cm-lp-fmwrap";
    wrap.setAttribute("dir", "auto");

    // Same structure and classes as `renderFrontmatterCard` in
    // markdownPreview.js, so the card is pixel-identical to Read mode — the
    // only difference is that values are editable fields.
    const card = document.createElement("section");
    card.className = "frontmatter-card";
    card.setAttribute("aria-label", "Note properties");

    const header = document.createElement("header");
    header.className = "frontmatter-header";
    header.innerHTML =
      '<svg class="frontmatter-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>' +
      "<span>Properties</span>";
    const count = document.createElement("span");
    count.className = "frontmatter-count";
    header.appendChild(count);

    const sourceBtn = document.createElement("button");
    sourceBtn.type = "button";
    sourceBtn.className = "cm-lp-fmsource";
    sourceBtn.textContent = "</>";
    sourceBtn.title = "Edit YAML source";
    sourceBtn.setAttribute("aria-label", "Edit frontmatter as YAML");
    sourceBtn.addEventListener("mousedown", (e) => e.preventDefault());
    sourceBtn.addEventListener("click", (e) => {
      e.preventDefault();
      revealAt(view, this.from);
    });
    header.appendChild(sourceBtn);
    card.appendChild(header);

    const grid = document.createElement("dl");
    grid.className = "frontmatter-grid";
    card.appendChild(grid);
    wrap.appendChild(card);

    const makeEditable = (el) => {
      try {
        el.contentEditable = "plaintext-only";
      } catch {
        el.contentEditable = "true";
      }
      el.spellcheck = false;
    };

    // ── Chip editing ─────────────────────────────────────────────────────
    // A chip is one editable span. Typing a comma or Enter at the caret splits
    // it into two chips; Backspace at the start merges into the previous one;
    // an emptied chip disappears on blur. The chip list is the value.
    const chipKeyDown = (event, chip) => {
      if (
        event.key !== "," &&
        event.key !== "،" &&
        event.key !== "Enter" &&
        event.key !== "Backspace"
      )
        return;
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;

      if (event.key === "Backspace") {
        // Empty chip: remove it and step back into the previous one.
        if (chip.textContent === "") {
          event.preventDefault();
          const prev = chip.previousElementSibling;
          chip.remove();
          if (prev instanceof HTMLElement) {
            prev.focus();
            // Caret to the end of the previous chip's text.
            const range = document.createRange();
            range.selectNodeContents(prev);
            range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
          }
        }
        return;
      }

      // Comma / Enter: split the chip at the caret. Text after the caret
      // becomes a new chip; at the end of the chip this just starts one.
      event.preventDefault();
      const caret = selection.getRangeAt(0);
      const tailRange = caret.cloneRange();
      tailRange.selectNodeContents(chip);
      tailRange.setStart(caret.endContainer, caret.endOffset);
      const tail = tailRange.toString();
      caret.deleteContents();
      chip.textContent = caret.toString().trim().replace(/,\s*$/, "");

      const next = document.createElement("span");
      next.className = "frontmatter-chip";
      makeEditable(next);
      next.setAttribute("dir", "auto");
      next.textContent = tail.trim();
      chip.after(next);
      next.focus();
    };

    const buildRow = (key, value) => {
      const row = document.createElement("div");
      row.className = "frontmatter-row";
      row.dataset.key = key;

      const keyEl = document.createElement("dt");
      keyEl.className = "frontmatter-key";
      keyEl.textContent = key;
      row.appendChild(keyEl);

      const val = document.createElement("dd");
      val.className = "frontmatter-val";

      if (Array.isArray(value)) {
        const chips = document.createElement("div");
        chips.className = "frontmatter-chips";
        value.forEach((item) => {
          const chip = document.createElement("span");
          chip.className = "frontmatter-chip";
          makeEditable(chip);
          chip.setAttribute("dir", "auto");
          chip.textContent = String(item);
          chip.addEventListener("keydown", (event) => chipKeyDown(event, chip));
          chips.appendChild(chip);
        });
        val.appendChild(chips);
      } else {
        const text = document.createElement("span");
        text.className = "frontmatter-value";
        makeEditable(text);
        text.setAttribute("dir", "auto");
        text.textContent = String(value ?? "");
        val.appendChild(text);
      }

      row.appendChild(val);
      return row;
    };

    const renderRows = () => {
      grid.textContent = "";
      Object.entries(attributes).forEach(([key, value]) => {
        grid.appendChild(buildRow(key, value));
      });
      count.textContent = String(Object.keys(attributes).length);
    };
    renderRows();

    // Collect whatever is on screen back into the attributes object.
    const collect = () => {
      const next = {};
      grid.querySelectorAll(".frontmatter-row").forEach((row) => {
        const key = row.dataset.key;
        const chips = [...row.querySelectorAll(".frontmatter-chip")]
          .map((chip) => chip.textContent.trim())
          .filter(Boolean);
        if (chips.length > 0) {
          next[key] = chips;
          return;
        }
        const text = row.querySelector(".frontmatter-value")?.textContent.trim() ?? "";
        if (text) next[key] = text;
      });
      return next;
    };

    wrap.addEventListener("focusout", (event) => {
      if (wrap.contains(event.relatedTarget)) return;
      // An emptied scalar or a chip row stripped of its chips drops the
      // property — the card is the whole truth, there is no separate
      // "delete key" affordance to learn.
      if (!touched) return;
      attributes = collect();
      this.commit(view, attributes);
    });
    // Looking is not editing: a click in and out leaves the text as it was.
    let touched = false;
    for (const type of ["input", "keydown"]) {
      wrap.addEventListener(type, () => {
        touched = true;
      });
    }

    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

/**
 * The `--- … ---` region at the very top of the document, if there is one.
 * Checked textually rather than via the syntax tree: the markdown parser reads
 * a leading `---` as a heading underline or rule, not as frontmatter.
 */
function frontmatterRange(doc) {
  const first = doc.line(1);
  if (first.text.trim() !== "---") return null;
  for (let n = 2; n <= Math.min(doc.lines, 200); n += 1) {
    const line = doc.line(n);
    if (line.text.trim() === "---") {
      return { from: first.from, to: line.to };
    }
  }
  return null;
}

// A rendered block (fenced code, table) that replaces its source until the
// cursor enters it. Wrapped in `.markdown-preview` so preview CSS styles it.
class RenderedBlockWidget extends WidgetType {
  constructor(raw, from, indent = "") {
    super();
    this.raw = raw;
    this.indent = indent;
    // The block as if it stood at the margin, which is how it is drawn.
    this.source = indent
      ? raw
          .split("\n")
          .map((line) => line.slice(indent.length))
          .join("\n")
      : raw;
    // Document offset of the block's first line, so a click can be mapped back
    // to a source position. Part of `eq` — an edit above the block moves it
    // without changing its text, and a stale offset would misplace the cursor.
    this.from = from;
  }

  eq(other) {
    return other.raw === this.raw;
  }

  toDOM(view) {
    const wrap = document.createElement("div");
    wrap.className = "markdown-preview cm-lp-render";
    // Code blocks stay strictly LTR even inside Persian/RTL notes.
    wrap.setAttribute("dir", "ltr");
    wrap.replaceChildren(renderMarkdownPiece(this.source));
    attachCodeChrome(wrap, view, this);

    // Put the cursor where you actually clicked. Without this every click on a
    // rendered block dropped the cursor at the block's edge, so revealing a
    // table meant hunting for the row again — worse under Vim, where you then
    // have to travel there in normal mode.
    wrap.addEventListener("mousedown", (event) => {
      // The code block's header is chrome (copy, language, wrap), not content:
      // clicking it must not drop the cursor into the raw source.
      if (event.button !== 0 || event.target.closest?.(".code-block-header")) return;
      // Code is edited in place now (see `attachCodeChrome`): a click inside
      // the pre focuses the contenteditable code instead of revealing pipes.
      if (event.target.closest?.("pre")) return;
      const lines = this.source.split("\n");
      const hit = tablePositionAt(event.target, lines) ||
        codeLineAt(event.target, event, lines.length) ||
          // Anywhere else in the block (padding, the language label): still open
          // it, at its first line.
          { line: 0, column: 0 };

      let pos = view.posAtDOM(wrap);
      if (pos == null) pos = this.from;
      const rawLines = this.raw.split("\n");
      for (let i = 0; i < hit.line; i += 1) pos += rawLines[i].length + 1;
      pos += Math.min(hit.column, lines[hit.line].length);

      event.preventDefault();
      revealAt(view, pos);
    });

    remeasureOnImageLoad(wrap, view);
    return wrap;
  }

  destroy(dom) {
    if (dom?._lpCleanups) {
      for (const fn of dom._lpCleanups) {
        try {
          fn();
        } catch {
          // ignore cleanup errors
        }
      }
      dom._lpCleanups = null;
    }
  }

  // Events are handled by the widget itself — the header chrome and the
  // contenteditable code. If CodeMirror observed these clicks it would place
  // the cursor at the block edge and reveal the source mid-edit.
  ignoreEvent() {
    return true;
  }
}

// Anything in a cell that markdown would draw differently from how it reads.
const CELL_MARKUP = /[*_`~[\]$#<\\]|==|:\/\//;

/** How many characters of `el`'s text come before a point on the screen. */
function textOffsetAt(el, x, y) {
  const range = document.caretRangeFromPoint?.(x, y);
  if (!range || !el.contains(range.startContainer)) return el.textContent.length;
  const before = document.createRange();
  before.selectNodeContents(el);
  before.setEnd(range.startContainer, range.startOffset);
  return before.toString().length;
}

/** Where in `source` the first `count` characters of its rendered text end. */
export function sourceOffset(source, rendered, count) {
  let at = 0;
  for (let i = 0; i < Math.min(count, rendered.length); i++) {
    const found = source.indexOf(rendered[i], at);
    if (found === -1) break;
    at = found + 1;
  }
  return at;
}

function setCaret(el, offset) {
  const range = document.createRange();
  const text = el.firstChild;
  if (text?.nodeType === 3) range.setStart(text, Math.min(offset, text.length));
  else range.selectNodeContents(el);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

// A structural table edit replaces the source, which destroys and rebuilds the
// widget. This carries "put the caret back in this cell" across that rebuild;
// it is read and cleared by the very next `toDOM` for the same table.
let pendingTableFocus = null;

/**
 * A live, editable table.
 *
 * Cells are plain contenteditable text: click in and type, exactly like the
 * rendered preview suggested you could. Edits stay local to the widget while
 * you type and are committed back to the markdown source when the table loses
 * focus or you use the toolbar — committing on every keystroke would rebuild
 * this DOM under the caret and steal focus mid-word.
 *
 * The toolbar (visible on hover/focus) adds/removes rows and columns around
 * the cell you are in, and sets the column's alignment; the `</>` button drops
 * to raw pipe syntax at the same spot the arrow keys would reach, so power
 * users never lose access.
 *
 * Tab/Shift-Tab, Enter and the arrow keys move between cells like a spreadsheet.
 * Enter never inserts a line break: a pipe row is one line, so a newline in a
 * cell splits the row and rewrites the table (see `escapeCell` in tableEdit).
 */
class InteractiveTableWidget extends WidgetType {
  constructor(source, from, to, textDirection = "auto") {
    super();
    this.source = source;
    this.from = from;
    this.to = to;
    this.textDirection = textDirection;
  }

  eq(other) {
    return other.source === this.source && other.textDirection === this.textDirection;
  }

  parse() {
    const grid = parsePipeTable(this.source);
    if (!grid) return { rows: [[""]], aligns: [null] };
    return grid;
  }

  /** Commit the grid to the document, unless the source moved underneath us. */
  commit(view, grid) {
    if (!view) return;
    const from = this.dom ? (view.posAtDOM(this.dom) ?? this.from) : this.from;
    const to = from + this.source.length;
    if (view.state.doc.sliceString(from, to) !== this.source) return;
    const insert = serializePipeTable(grid);
    if (insert === this.source) return;
    view.dispatch({ changes: { from, to, insert } });
  }

  toDOM(view) {
    let grid = this.parse();
    // Nothing is written back until something is typed. Passing through a table
    // used to straighten its pipes.
    let typed = false;

    const wrap = document.createElement("div");
    this.dom = wrap;
    const getRange = () => {
      const from = view.posAtDOM(wrap) ?? this.from;
      return { from, to: from + this.source.length };
    };
    const tableDir =
      this.textDirection === "rtl" || this.textDirection === "ltr"
        ? this.textDirection
        : (resolveGroupDirection(this.source, contextDirection(view.state)) ?? "ltr");
    wrap.className = "markdown-preview cm-lp-render cm-lp-tablewrap";
    wrap.setAttribute("dir", tableDir);

    // ── Toolbar ──────────────────────────────────────────────────────────
    const bar = document.createElement("div");
    bar.className = "cm-lp-tablebar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Table actions");

    let active = { row: 1, col: 0 }; // sensible default: first body cell

    const icon = (path) =>
      `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;

    const button = (iconPath, title, onClick) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cm-lp-tablebtn";
      btn.innerHTML = icon(iconPath);
      btn.title = title;
      btn.setAttribute("aria-label", title);
      btn.addEventListener("mousedown", (e) => e.preventDefault()); // keep cell focus
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        onClick();
      });
      bar.appendChild(btn);
      return btn;
    };

    const separator = () => {
      const line = document.createElement("span");
      line.className = "cm-lp-tablesep";
      line.setAttribute("role", "separator");
      bar.appendChild(line);
    };

    const clampedActive = () => ({
      row: Math.min(active.row, grid.rows.length - 1),
      col: Math.min(active.col, (grid.rows[0]?.length ?? 1) - 1),
    });

    /**
     * Run a structural edit and rebuild the widget from the new source.
     *
     * `focusAt` says which cell should hold the caret afterwards. The dispatch
     * destroys this DOM, so the request is parked on the module-level
     * `pendingTableFocus` and picked up by the next `toDOM` — without it every
     * toolbar click would drop the writer back into the document.
     */
    const apply = (operation, focusAt) => {
      const at = clampedActive();
      // One dispatch carries both any pending typing and the structural
      // change — committing them separately would race the rebuild.
      const next = operation(at);
      const { from, to } = getRange();
      if (view && view.state.doc.sliceString(from, to) === this.source) {
        pendingTableFocus = focusAt ? { from, ...focusAt(at, next) } : null;
        view.dispatch({
          changes: { from, to, insert: serializePipeTable(next) },
        });
      }
      grid = next;
    };

    button(
      '<rect x="3" y="3.5" width="18" height="7" rx="1.5"/><path d="M12 14.5v6M9 17.5h6"/>',
      "Insert row below",
      () =>
        apply(
          (at) => insertRow(grid, at.row + 1),
          (at) => ({ row: at.row + 1, col: at.col })
        )
    );
    button(
      '<rect x="3.5" y="3" width="7" height="18" rx="1.5"/><path d="M17.5 9v6M14.5 12h6"/>',
      "Insert column right",
      () =>
        apply(
          (at) => insertColumn(grid, at.col + 1),
          (at) => ({ row: at.row, col: at.col + 1 })
        )
    );
    const deleteRowBtn = button(
      '<rect x="3" y="3.5" width="18" height="7" rx="1.5"/><path d="M9 17.5h6"/>',
      "Delete current row",
      () =>
        apply(
          (at) => removeRow(grid, at.row),
          (at, next) => ({ row: Math.min(at.row, next.rows.length - 1), col: at.col })
        )
    );
    const deleteColBtn = button(
      '<rect x="3.5" y="3" width="7" height="18" rx="1.5"/><path d="M14.5 12h6"/>',
      "Delete current column",
      () =>
        apply(
          (at) => removeColumn(grid, at.col),
          (at, next) => ({
            row: at.row,
            col: Math.min(at.col, (next.rows[0]?.length ?? 1) - 1),
          })
        )
    );

    separator();

    // Column alignment. Each button toggles: pressing the alignment a column
    // already has clears it back to the default.
    const alignButtons = [
      ["left", '<path d="M4 6h16M4 12h9M4 18h13"/>', "Align column left"],
      ["center", '<path d="M4 6h16M7.5 12h9M6 18h12"/>', "Align column center"],
      ["right", '<path d="M4 6h16M11 12h9M7 18h13"/>', "Align column right"],
    ].map(([align, path, title]) => {
      const btn = button(path, title, () =>
        apply(
          (at) => setColumnAlign(grid, at.col, align),
          (at) => ({ row: at.row, col: at.col })
        )
      );
      btn.dataset.align = align;
      return btn;
    });

    separator();

    const sourceBtn = button("", "Edit table as markdown", () => revealAt(view, this.from));
    sourceBtn.classList.add("cm-lp-tablesource");
    sourceBtn.textContent = "</>";

    const syncToolbar = () => {
      const at = clampedActive();
      deleteRowBtn.disabled = grid.rows.length <= 2;
      deleteColBtn.disabled = (grid.rows[0]?.length ?? 0) <= 1;
      const current = grid.aligns[at.col] ?? null;
      for (const btn of alignButtons) {
        btn.setAttribute("aria-pressed", String(btn.dataset.align === current));
      }
    };

    // ── Table ────────────────────────────────────────────────────────────
    const sheet = document.createElement("div");
    sheet.className = "table-wrap";
    const table = document.createElement("table");

    const width = () => grid.rows[0]?.length ?? 0;
    const cellAt = (row, col) =>
      table.querySelector(`[data-row="${row}"][data-col="${col}"]`) ?? null;

    /** Move the caret into a cell, selecting nothing and landing at the end. */
    const focusCell = (row, col) => {
      const cell = cellAt(row, col);
      if (!cell) return false;
      cell.focus();
      const range = document.createRange();
      range.selectNodeContents(cell);
      range.collapse(false);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    };

    /**
     * Spreadsheet-style movement. Stepping past the last cell appends a row so
     * a table grows by typing, the way every other table editor behaves.
     */
    const step = (row, col, delta) => {
      const flat = row * width() + col + delta;
      if (flat < 0) return;
      if (flat >= grid.rows.length * width()) {
        apply(
          () => insertRow(grid, grid.rows.length),
          () => ({ row: grid.rows.length, col: 0 })
        );
        return;
      }
      focusCell(Math.floor(flat / width()), flat % width());
    };

    /** True when the caret sits at the very start/end of the cell's text. */
    const caretAtEdge = (cell, edge) => {
      const selection = window.getSelection();
      if (!selection || !selection.isCollapsed || !cell.contains(selection.anchorNode)) return true;
      const range = selection.getRangeAt(0).cloneRange();
      range.selectNodeContents(cell);
      range.setEnd(selection.anchorNode, selection.anchorOffset);
      const before = range.toString().length;
      return edge === "start" ? before === 0 : before === (cell.textContent ?? "").length;
    };

    const onCellKeyDown = (event, row, col) => {
      const cell = event.currentTarget;

      if (event.key === "Tab") {
        event.preventDefault();
        step(row, col, event.shiftKey ? -1 : 1);
        return;
      }

      // A newline would split the pipe row, so Enter moves instead of typing.
      if (event.key === "Enter") {
        event.preventDefault();
        if (row >= grid.rows.length - 1) {
          apply(
            () => insertRow(grid, grid.rows.length),
            () => ({ row: grid.rows.length, col })
          );
        } else {
          focusCell(row + 1, col);
        }
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        if (typed) this.commit(view, grid);
        view?.focus();
        return;
      }

      // Arrows leave the cell only from its edges, so a long wrapped cell can
      // still be navigated internally.
      if (event.key === "ArrowUp" && caretAtEdge(cell, "start")) {
        if (focusCell(row - 1, col)) event.preventDefault();
      } else if (event.key === "ArrowDown" && caretAtEdge(cell, "end")) {
        if (focusCell(row + 1, col)) event.preventDefault();
      }
    };

    // A cell shows its formatting until you are in it, and its source while you
    // are, the same bargain every other element of Live mode makes.
    const paintCell = (cell, value) => {
      if (!CELL_MARKUP.test(value)) {
        if (cell.textContent !== value) cell.textContent = value;
        return;
      }
      cell.replaceChildren(renderMarkdownPiece(value, { inline: true, context: tableDir }));
      cell.dataset.painted = "true";
    };

    const renderTable = () => {
      table.textContent = "";
      const head = document.createElement("thead");
      const body = document.createElement("tbody");
      grid.rows.forEach((row, rowIndex) => {
        const tr = document.createElement("tr");
        row.forEach((value, colIndex) => {
          const cell = document.createElement(rowIndex === 0 ? "th" : "td");
          cell.setAttribute("dir", "auto");
          const align = grid.aligns[colIndex];
          // An unaligned cell keeps to its column's side even when its own text
          // runs the other way, or a column has two ragged edges.
          cell.style.textAlign = align || (tableDir === "rtl" ? "right" : "left");
          // `plaintext-only` keeps paste from smuggling formatting in; Firefox
          // does not support it (and throws on assignment), so fall back.
          try {
            cell.contentEditable = "plaintext-only";
          } catch {
            cell.contentEditable = "true";
          }
          paintCell(cell, value);
          cell.dataset.row = String(rowIndex);
          cell.dataset.col = String(colIndex);
          cell.addEventListener("mousedown", (event) => {
            if (event.button !== 0 || !cell.dataset.painted) return;
            // The words under the pointer are about to be replaced by their
            // source, so the caret is placed by hand on the same letter.
            event.preventDefault();
            const at = textOffsetAt(cell, event.clientX, event.clientY);
            const offset = sourceOffset(grid.rows[rowIndex][colIndex], cell.textContent, at);
            cell.focus();
            setCaret(cell, offset);
          });
          cell.addEventListener("focusin", () => {
            active = { row: rowIndex, col: colIndex };
            if (cell.dataset.painted) {
              delete cell.dataset.painted;
              cell.textContent = grid.rows[rowIndex][colIndex];
            }
            syncToolbar();
          });
          cell.addEventListener("focusout", () => paintCell(cell, grid.rows[rowIndex][colIndex]));
          cell.addEventListener("input", () => {
            grid.rows[rowIndex][colIndex] = cell.textContent;
            typed = true;
          });
          cell.addEventListener("keydown", (event) => onCellKeyDown(event, rowIndex, colIndex));
          // Multi-line paste would render a cell taller than its row and read
          // as a break the source cannot hold; flatten it on the way in.
          cell.addEventListener("paste", (event) => {
            const text = event.clipboardData?.getData("text/plain");
            if (!text || !/\r?\n/.test(text)) return;
            event.preventDefault();
            document.execCommand("insertText", false, text.replace(/\s*\r?\n\s*/g, " "));
          });
          tr.appendChild(cell);
        });

        (rowIndex === 0 ? head : body).appendChild(tr);
      });
      table.appendChild(head);
      table.appendChild(body);
      syncToolbar();
    };
    renderTable();

    sheet.appendChild(table);
    wrap.appendChild(bar);
    wrap.appendChild(sheet);

    // Commit whatever is on screen when editing stops for any reason — blur,
    // clicking another part of the document, switching notes.
    wrap.addEventListener("focusout", (event) => {
      if (typed && !wrap.contains(event.relatedTarget)) this.commit(view, grid);
    });

    // Pick up a caret position parked by the toolbar edit that rebuilt us.
    if (pendingTableFocus && pendingTableFocus.from === this.from) {
      const { row, col } = pendingTableFocus;
      pendingTableFocus = null;
      active = { row, col };
      // The widget is not in the document yet, so focusing has to wait a tick.
      requestAnimationFrame(() => focusCell(row, col));
    }

    remeasureOnImageLoad(wrap, view);
    return wrap;
  }

  // Events must reach the contenteditable cells; without this CodeMirror would
  // turn every click into cursor placement and reveal the raw pipes instead.
  ignoreEvent() {
    return true;
  }
}

// A rendered inline fragment (e.g. an image) that replaces its source.

class RenderedInlineWidget extends WidgetType {
  constructor(source) {
    super();
    this.source = source;
  }

  eq(other) {
    return other.source === this.source;
  }

  toDOM(view) {
    const wrap = document.createElement("span");
    wrap.className = "markdown-preview cm-lp-inline-render";
    wrap.setAttribute("dir", "auto");
    wrap.replaceChildren(renderMarkdownPiece(this.source, { inline: true }));
    remeasureOnImageLoad(wrap, view);
    return wrap;
  }

  ignoreEvent() {
    return false;
  }
}

// Lazy-load mermaid (large dependency) only when a diagram is actually shown.
let mermaidPromise = null;
const getMermaid = () => {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then((m) => m.default);
  }
  return mermaidPromise;
};
let mermaidSeq = 0;
let lastMermaidTheme = null;

// A mermaid diagram rendered from a ```mermaid fence. Rendering is async, so the
// widget shows a placeholder and swaps in the SVG when ready.
class MermaidWidget extends WidgetType {
  constructor(source, from) {
    super();
    this.source = source;
    this.from = from;
  }

  eq(other) {
    return other.source === this.source;
  }

  toDOM(view) {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-mermaid";
    wrap.setAttribute("dir", "ltr");
    wrap.textContent = "Rendering diagram…";
    wrap._lpDestroyed = false;
    revealOnClick(wrap, view, () => view.posAtDOM(wrap) ?? this.from);
    const id = `cm-lp-mermaid-${mermaidSeq++}`;
    getMermaid()
      .then((mermaid) => {
        if (wrap._lpDestroyed) return null;
        const isDark = document.documentElement.getAttribute("data-theme") !== "light";
        const theme = isDark ? "dark" : "default";
        if (lastMermaidTheme !== theme) {
          lastMermaidTheme = theme;
          mermaid.initialize({
            startOnLoad: false,
            theme,
            securityLevel: "strict",
            fontFamily: "inherit",
          });
        }
        return mermaid.render(id, this.source);
      })
      .then((res) => {
        if (!res || wrap._lpDestroyed) return;
        wrap.innerHTML = res.svg;
        view.requestMeasure?.();
      })
      .catch((err) => {
        if (wrap._lpDestroyed) return;
        wrap.classList.add("cm-lp-mermaid-error");
        wrap.textContent = `Diagram error: ${err?.message || err}`;
        view.requestMeasure?.();
      });
    return wrap;
  }

  destroy(dom) {
    if (dom) dom._lpDestroyed = true;
  }

  ignoreEvent() {
    return false;
  }
}

// A formula, `$$ … $$` as a block or `$…$` in the line.
class MathWidget extends WidgetType {
  constructor(tex, block) {
    super();
    this.tex = tex;
    this.block = block;
  }

  eq(other) {
    return other.tex === this.tex && other.block === this.block;
  }

  toDOM(view) {
    const wrap = document.createElement(this.block ? "div" : "span");
    wrap.className = this.block ? "cm-lp-math markdown-preview" : "cm-lp-math-inline";
    wrap.setAttribute("dir", "ltr");
    try {
      wrap.innerHTML = renderMath(this.tex, this.block);
    } catch (err) {
      wrap.classList.add("cm-lp-math-error");
      wrap.textContent = `Math error: ${err?.message || err}`;
    }
    revealOnClick(wrap, view, () => view.posAtDOM(wrap) + (this.block ? 0 : 1));
    return wrap;
  }

  ignoreEvent() {
    return false;
  }
}

// The icon (and, for a callout with no title of its own, the name) that stands
// in for `[!tip]`.
class CalloutTagWidget extends WidgetType {
  constructor(type, label) {
    super();
    this.type = type;
    this.label = label;
  }

  eq(other) {
    return other.type === this.type && other.label === this.label;
  }

  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-lp-callout-tag";
    wrap.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      `${CALLOUT_ICONS[this.type] || CALLOUT_ICONS.note}</svg>`;
    if (this.label) {
      const label = document.createElement("span");
      label.textContent = this.label;
      wrap.appendChild(label);
    }
    return wrap;
  }

  ignoreEvent() {
    return false;
  }
}

const hiddenDeco = Decoration.replace({});

// ────────────────────────────────────────────────────────────────────────────
// Building decorations, one block at a time
//
// The document is a sequence of top-level blocks: a paragraph, a list, a table.
// What a block looks like depends on its own text and on whether the selection
// is in it, and on nothing else. So an edit rebuilds the blocks it touched and
// carries every other decoration along, and moving the cursor rebuilds the
// block it left and the block it entered. Rebuilding everything on each key
// press, which is what this used to do, cost 30 ms a letter in a long note.
// ────────────────────────────────────────────────────────────────────────────

const touchesSelection = (selection, from, to) => {
  for (const r of selection.ranges) if (r.from <= to && r.to >= from) return true;
  return false;
};

/** Which of `spans` the selection reaches, as a comparable string. */
function touchSignature(selection, spans) {
  let sig = "";
  for (let i = 0; i < spans.length; i++) {
    if (touchesSelection(selection, spans[i].from, spans[i].to)) sig += `${i},`;
  }
  return sig;
}

/** Top-level blocks of the note in order; the frontmatter counts as one. */
function topLevelBlocks(state) {
  const blocks = [];
  const fm = frontmatterRange(state.doc);
  if (fm) blocks.push({ from: fm.from, to: fm.to, name: "Frontmatter" });
  const cursor = syntaxTree(state).cursor();
  if (!cursor.firstChild()) return blocks;
  do {
    // The grammar reads frontmatter as rules and headings. It is spoken for.
    if (fm && cursor.from < fm.to) continue;
    blocks.push({ from: cursor.from, to: cursor.to, name: cursor.name });
  } while (cursor.nextSibling());
  return blocks;
}

const INLINE_HTML = /^<(kbd|mark|sub|sup|u|small|del|ins)>$/i;
const DIGITS = { persian: "۰۱۲۳۴۵۶۷۸۹", arabic: "٠١٢٣٤٥٦٧٨٩" };

const calloutOf = (text) => /^\s*(?:>\s*)+\[!([a-zA-Z0-9_-]+)\]([+-])?[ \t]*/.exec(text);

/**
 * Decorations for the top-level `blocks`, which are consecutive.
 *
 * @returns {{ ranges: Range[], atomics: Range[], widgets: {from,to}[], spans: {from,to}[] }}
 *   `spans` are the stretches whose look depends on the selection touching them.
 */
function decorateBlocks(state, blocks) {
  const { doc, selection } = state;
  const ranges = [];
  // Only hidden markers and replace-widgets are atomic (cursor skips over them);
  // styled content (code, links) stays freely navigable/selectable.
  const atomics = [];
  // Source ranges currently standing in for a rendered *block* widget. Their
  // lines are collapsed into a single un-navigable block, which vertical motion
  // has to be taught to step into — see `blockStepTarget`.
  const widgets = [];
  const spans = [];
  const out = { ranges, atomics, widgets, spans };
  if (!blocks.length) return out;

  const windowFrom = blocks[0].from;
  const windowTo = blocks[blocks.length - 1].to;
  const textDirection = forcedDirection(state) ?? "auto";
  const context = contextDirection(state);
  const digits = context === "rtl" ? DIGITS[noteNumerals(state)] : null;
  const localNumber = (text) => (digits ? text.replace(/[0-9]/g, (digit) => digits[digit]) : null);

  // Any selection range touching a span reveals its raw markdown.
  const touches = (from, to) => {
    spans.push({ from, to });
    return touchesSelection(selection, from, to);
  };
  // Line-level reveal: cursor anywhere on the element's line(s) reveals it.
  const touchesLine = (from, to) => touches(doc.lineAt(from).from, doc.lineAt(to).to);

  const hide = (from, to) => {
    if (to <= from) return;
    const range = hiddenDeco.range(from, to);
    ranges.push(range);
    atomics.push(range);
  };
  const mark = (from, to, spec) => {
    if (to > from) ranges.push(Decoration.mark(spec).range(from, to));
  };
  const lineClass = (from, className, attributes) => {
    ranges.push(Decoration.line({ class: className, attributes }).range(from));
  };
  // Rendered widgets (code/table/image) are NOT atomic: a click lands at the
  // block edge, which counts as "touching" and reveals the source to edit.
  const render = (from, to, widget, { block = false, atomic = false } = {}) => {
    if (to < from) return;
    const range = Decoration.replace({ widget, block }).range(from, to);
    ranges.push(range);
    if (atomic) atomics.push(range);
    if (block) widgets.push({ from, to });
  };
  // A block that has dropped back to its markdown source keeps the frame the
  // rendered version had, so you can still see where it starts and ends while
  // typing in it — and gets the mono face, without which a table's pipes don't
  // line up and the source is miserable to edit.
  const revealSource = (fromLine, toLine) => {
    for (let n = fromLine.number; n <= toLine.number; n += 1) {
      const edges =
        (n === fromLine.number ? " cm-lp-src-first" : "") +
        (n === toLine.number ? " cm-lp-src-last" : "");
      lineClass(doc.line(n).from, `cm-lp-line cm-lp-src${edges}`);
    }
  };

  /**
   * The lines of a list item: indented by depth, with the marker hung in the
   * margin so a long item wraps under its own text, as it does in Read mode.
   */
  const decorateItem = (item) => {
    const markNode = item.getChild("ListMark");
    if (!markNode) return;
    let depth = 1;
    let bullets = 0;
    let quoted = false;
    for (let up = item.parent; up; up = up.parent) {
      if (up.name === "ListItem") depth += 1;
      if (up.name === "BulletList") bullets += 1;
      if (up.name === "Blockquote") quoted = true;
    }
    const line = doc.lineAt(markNode.from);
    const attributes = { style: `--lp-depth:${depth}` };
    lineClass(line.from, "cm-lp-line cm-lp-li", attributes);

    // The indentation, now drawn as padding.
    const lead = /[ \t]*$/.exec(doc.sliceString(line.from, markNode.from))[0].length;
    hide(markNode.from - lead, markNode.from);

    let end = markNode.to;
    while (end < line.to && /[ \t]/.test(doc.sliceString(end, end + 1))) end += 1;
    const task = item.getChild("Task")?.getChild("TaskMarker");
    const bullet = item.parent.name === "BulletList";

    if (task) {
      const text = doc.sliceString(task.from, task.to);
      if (!touches(line.from, task.to)) {
        let boxEnd = task.to;
        if (doc.sliceString(boxEnd, boxEnd + 1) === " ") boxEnd += 1;
        hide(markNode.from, task.from);
        render(task.from, task.to, new TaskCheckboxWidget(/x/i.test(text), task.from, task.to), {
          atomic: true,
        });
        hide(task.to, boxEnd);
      } else {
        mark(markNode.from, end, { class: "cm-lp-marker cm-lp-marker-raw" });
      }
      if (/x/i.test(text)) lineClass(line.from, "cm-lp-done");
    } else if (end > markNode.from) {
      const raw = touches(line.from, markNode.to);
      const number =
        bullet || raw ? null : localNumber(doc.sliceString(markNode.from, markNode.to));
      mark(markNode.from, end, {
        class: `cm-lp-marker${raw ? " cm-lp-marker-raw" : bullet ? " cm-lp-bullet" : number ? " cm-lp-number" : ""}`,
        attributes:
          bullet && !raw
            ? { "data-depth": String(bullets % 3) }
            : number
              ? { "data-number": number }
              : undefined,
      });
    }

    // Lines after the first that still belong to this item.
    if (quoted) return;
    const own = new Set();
    for (let child = item.firstChild; child; child = child.nextSibling) {
      if (child.name !== "Paragraph" && child.name !== "Task") continue;
      const first = doc.lineAt(child.from).number;
      const last = doc.lineAt(child.to).number;
      for (let n = first; n <= last; n += 1) if (n !== line.number) own.add(n);
    }
    for (const n of own) {
      const rest = doc.line(n);
      lineClass(rest.from, "cm-lp-line cm-lp-li", attributes);
      hide(rest.from, rest.from + /^[ \t]*/.exec(rest.text)[0].length);
    }
  };

  if (blocks[0].name === "Frontmatter") {
    const { from, to } = blocks[0];
    if (touches(from, to)) revealSource(doc.lineAt(from), doc.lineAt(to));
    else
      render(from, to, new FrontMatterWidget(doc.sliceString(from, to), from, to), { block: true });
  }
  const start = blocks[0].name === "Frontmatter" ? blocks[0].to + 1 : windowFrom;

  syntaxTree(state).iterate({
    from: start,
    to: Math.max(start, windowTo),
    enter: (node) => {
      const { name, from, to } = node;
      if (name === "Document") return undefined;
      if (from < start || to > windowTo) return false;

      // ── Headings ───────────────────────────────────────────────
      const headingLevel = HEADING_NAMES[name];
      if (headingLevel) {
        const line = doc.lineAt(from);
        const open = touchesLine(from, to);
        lineClass(line.from, `cm-lp-line cm-lp-h${headingLevel}${open ? " cm-lp-h-open" : ""}`);
        const marker = node.node.getChild("HeaderMark");
        if (!marker) return undefined;
        if (name.startsWith("Setext")) {
          // The `===` under the title. Kept in place, so nothing jumps.
          lineClass(doc.lineAt(marker.from).from, "cm-lp-line cm-lp-underline");
          return undefined;
        }
        // Also swallow the single space after the `#`s.
        let end = marker.to;
        if (doc.sliceString(end, end + 1) === " ") end += 1;
        // The marker is never removed from the flow — it is pulled into the
        // left gutter by `.cm-lp-hash` and faded with `opacity` (see the
        // theme below). Replacing it, which is what this used to do, meant
        // the `#`s reappeared *inline* the moment the caret landed on the
        // line and shoved the heading text sideways on every click.
        mark(marker.from, end, { class: "cm-lp-hash" });
        // Caret-off still skips the invisible marker, exactly as the old
        // replace decoration did. Atomic ranges work on any decoration, so
        // this keeps Home/arrow behaviour while the text stays in the DOM.
        if (!open && end > marker.from) atomics.push(hiddenDeco.range(marker.from, end));
        return undefined;
      }

      switch (name) {
        // ── Fenced code blocks → rendered card (hljs) or mermaid ───
        case "FencedCode": {
          const fromLine = doc.lineAt(from);
          const toLine = doc.lineAt(to);
          const info = node.node.getChild("CodeInfo");
          const { lang } = parseFenceInfo(info ? doc.sliceString(info.from, info.to) : "");
          if (touches(fromLine.from, toLine.to)) {
            revealSource(fromLine, toLine);
          } else if (lang === "mermaid") {
            const code = node.node.getChild("CodeText");
            const diagram = code ? doc.sliceString(code.from, code.to).trim() : "";
            if (diagram) {
              render(fromLine.from, toLine.to, new MermaidWidget(diagram, code.from), {
                block: true,
              });
            }
          } else {
            const raw = doc.sliceString(fromLine.from, toLine.to);
            const indent = fenceIndent(raw);
            // A fence inside a quote carries a `>` on every line, which the card
            // can neither show nor rewrite, so it stays source.
            if (indent !== null) {
              const widget = new RenderedBlockWidget(raw, fromLine.from, indent);
              render(fromLine.from, toLine.to, widget, { block: true });
            } else {
              revealSource(fromLine, toLine);
            }
          }
          return false; // don't decorate inside the code block
        }

        // ── Tables → live editable table ───────────────────────────
        case "Table": {
          const fromLine = doc.lineAt(from);
          const toLine = doc.lineAt(to);
          if (touches(fromLine.from, toLine.to)) {
            revealSource(fromLine, toLine);
          } else {
            render(
              fromLine.from,
              toLine.to,
              new InteractiveTableWidget(
                doc.sliceString(fromLine.from, toLine.to),
                fromLine.from,
                toLine.to,
                textDirection
              ),
              { block: true }
            );
          }
          return false;
        }

        // ── Maths ──────────────────────────────────────────────────
        case "BlockMath": {
          const fromLine = doc.lineAt(from);
          const toLine = doc.lineAt(to);
          const tex = doc
            .sliceString(from, to)
            .replace(/^\$\$|\$\$$/g, "")
            .trim();
          if (touches(fromLine.from, toLine.to)) revealSource(fromLine, toLine);
          else if (doc.sliceString(fromLine.from, from).trim() === "") {
            render(fromLine.from, toLine.to, new MathWidget(tex, true), { block: true });
          }
          return false;
        }
        case "InlineMath": {
          if (!touches(from, to)) {
            const tex = doc.sliceString(from, to).replace(/^\$+|\$+$/g, "");
            render(from, to, new MathWidget(tex.trim(), false));
          } else {
            mark(from, to, { class: "cm-lp-mathsrc" });
          }
          return false;
        }

        // ── Images → rendered inline image ─────────────────────────
        // `WikiEmbed` is the `![[…]]` form (see wikiEmbedSyntax.js); both render
        // through the same `marked` pipeline Read mode uses.
        case "Image":
        case "WikiEmbed":
          if (!touches(from, to)) {
            render(from, to, new RenderedInlineWidget(doc.sliceString(from, to)));
          }
          return false;

        // ── Emphasis / strong / strikethrough markers ──────────────
        case "Emphasis":
          // Persian has no italic: a slanted Arabic-script font is the Latin
          // idea applied by force. Marked by weight instead, as Read does.
          if (RTL_CHAR.test(doc.sliceString(from, to))) mark(from, to, { class: "cm-lp-em-rtl" });
          return undefined;
        case "EmphasisMark":
        case "StrikethroughMark": {
          const { parent } = node.node;
          if (parent && !touches(parent.from, parent.to)) hide(from, to);
          return undefined;
        }
        case "Escape":
          if (!touches(from, to)) hide(from, from + 1);
          return undefined;

        // ── Inline code ────────────────────────────────────────────
        case "InlineCode": {
          const active = touches(from, to);
          const marks = node.node.getChildren("CodeMark");
          if (marks.length >= 2) {
            const open = marks[0];
            const close = marks[marks.length - 1];
            mark(open.to, close.from, { class: "cm-lp-code" });
            if (!active) {
              hide(open.from, open.to);
              hide(close.from, close.to);
            }
          }
          return undefined;
        }

        // ── Blockquotes & Obsidian Callouts ────────────────────────
        case "Blockquote": {
          const first = doc.lineAt(from);
          const last = doc.lineAt(to).number;
          const callout = calloutOf(first.text);
          // The `[!type]` tag is Marky's word, not the author's, so a Persian
          // callout still puts its rule on the right.
          const prose = doc
            .sliceString(from, Math.min(to, from + 4000))
            .replace(/^\s*(?:>\s*)+(?:\[![^\]]+\][+-]?)?/gm, "");
          const dir = forcedDirection(state) ?? resolveTextDirection(prose, context) ?? context;
          const type = callout ? CALLOUT_TYPE_ALIASES[callout[1].toLowerCase()] || "note" : null;
          const look = type
            ? `cm-lp-callout cm-lp-callout-${type}`
            : `cm-lp-quote cm-lp-quote-${dir === "rtl" ? "rtl" : "ltr"}`;
          for (let n = first.number; n <= last; n += 1) {
            lineClass(
              doc.line(n).from,
              `cm-lp-line ${look}` +
                (n === first.number ? " cm-lp-block-first" : "") +
                (n === last ? " cm-lp-block-last" : "") +
                (type && n === first.number ? " cm-lp-callout-head" : "") +
                (type && dir === "rtl" ? " cm-lp-callout-rtl" : "")
            );
          }
          if (type && !touches(first.from, first.to)) {
            const tagFrom = first.from + first.text.indexOf("[!");
            const tagTo = first.from + callout[0].length;
            const label =
              tagTo >= first.from + first.text.trimEnd().length
                ? callout[1].charAt(0).toUpperCase() + callout[1].slice(1)
                : "";
            render(tagFrom, tagTo, new CalloutTagWidget(type, label), { atomic: true });
          }
          return undefined;
        }
        case "QuoteMark":
          if (!touchesLine(from, to)) {
            // Hide the `>` and a trailing space.
            hide(from, doc.sliceString(to, to + 1) === " " ? to + 1 : to);
          }
          return undefined;

        // ── The small HTML people write by hand ────────────────────
        case "HTMLTag": {
          const tag = INLINE_HTML.exec(doc.sliceString(from, to))?.[1];
          if (!tag) return undefined;
          let close = node.node.nextSibling;
          const closing = `</${tag}>`;
          while (close && doc.sliceString(close.from, close.to).toLowerCase() !== closing) {
            close = close.nextSibling;
          }
          if (!close) return undefined;
          if (!touches(from, close.to)) {
            hide(from, to);
            hide(close.from, close.to);
          }
          mark(to, close.from, { tagName: tag, class: `cm-lp-html cm-lp-${tag}` });
          return undefined;
        }

        case "ListItem":
          decorateItem(node.node);
          return undefined;

        // ── Horizontal rule ────────────────────────────────────────
        case "HorizontalRule": {
          const line = doc.lineAt(from);
          if (!touches(line.from, line.to) && line.to > line.from) {
            render(line.from, line.to, new HorizontalRuleWidget(), { block: true, atomic: true });
          }
          return undefined;
        }

        // ── Links: show only the text, hide `[`, `]`, `(url)` ──────
        case "Link": {
          const source = doc.sliceString(from, to);
          const footnote = /^\[\^([^\]\s]+)\]$/.exec(source);
          if (footnote) {
            if (doc.sliceString(to, to + 1) === ":" && doc.lineAt(from).from === from) {
              mark(from, to, { class: "cm-lp-fndef" });
            } else if (!touches(from, to)) {
              hide(from, from + 2);
              mark(from + 2, to - 1, { class: "cm-lp-fnref" });
              hide(to - 1, to);
            }
            return false;
          }
          const linkMarks = node.node.getChildren("LinkMark");
          if (linkMarks.length < 2) return undefined;
          const open = linkMarks[0]; // `[`
          const close = linkMarks.find((m) => doc.sliceString(m.from, m.to) === "]");
          // Only decorate links that actually carry a destination (`(url)` or `[ref]`).
          // Bare bracket spans like `array[0]`, `[!NOTE]`, or `[^fn1]` are parsed as
          // shortcut `Link` nodes by Lezer and must keep their brackets visible.
          if (!close || close.to >= to) return undefined;
          const url = node.node.getChild("URL");
          const href = url ? doc.sliceString(url.from, url.to) : "";
          const attributes = { title: href || source, "data-href": href };
          if (touches(from, to)) return undefined; // editing → raw
          hide(open.from, open.to); // `[`
          mark(open.to, close.from, { class: "cm-lp-link", attributes });
          hide(close.from, to); // `](url)`
          return undefined;
        }
        case "URL": {
          // A bare address. Inside a link it is hidden with the rest.
          const parent = node.node.parent?.name;
          if (parent === "Link" || parent === "Image" || parent === "LinkReference")
            return undefined;
          const href = doc.sliceString(from, to);
          mark(from, to, { class: "cm-lp-link", attributes: { "data-href": href } });
          return undefined;
        }
        default:
          return undefined;
      }
    },
  });
  return out;
}

/**
 * The indentation every line of a fence shares (it is inside a list item), or
 * null when something else stands in front of it.
 */
function fenceIndent(raw) {
  const indent = /^([ \t]*)(?:`{3,}|~{3,})/.exec(raw)?.[1];
  if (indent === undefined) return null;
  return raw.split("\n").every((line) => !line.trim() || line.startsWith(indent)) ? indent : null;
}

// ────────────────────────────────────────────────────────────────────────────
// Vertical motion into a rendered block
//
// A rendered block replaces its source lines with one block widget, and a
// widget holds no text. CodeMirror resolves every vertical motion — `j`/`k`,
// vim's display-line `gj`/`gk`, the arrow keys — by mapping screen coordinates
// back to a document position, and a widget has no position to offer, so the
// search steps straight over it. One press then lands clean on the far side:
// the block never opens, and from the reader's side the table simply refuses
// to be entered — you press `k` inside it and end up above it, looking at the
// rendered table again.
//
// Nothing distinguishes that jump from a deliberate one at the transaction
// level, so the shape of the step is the test: it has to start on a block's
// doorstep and land no further than just past it. Travelling motions (`G`, a
// search hit, `}` from further off) don't have that shape and are left alone,
// and a click is excluded outright — it means the position it names.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Where a vertical step that jumped a rendered block should have landed: the
 * block's near edge, in the column the cursor came from.
 *
 * @param {import("@codemirror/state").Text} doc
 * @param {{from: number, to: number}[]} blocks source ranges of rendered blocks
 * @param {number} from head position the motion started at
 * @param {number} to head position it landed on
 * @returns {number|null} repaired position, or null if no block was jumped
 */
export function blockStepTarget(doc, blocks, from, to) {
  if (!blocks.length || from === to) return null;
  const forward = to > from;
  const fromLine = doc.lineAt(from);
  const toLine = doc.lineAt(to).number;

  const edges = blocks.map((b) => ({
    first: doc.lineAt(b.from).number,
    last: doc.lineAt(b.to).number,
  }));

  // Only a step that began on a block's doorstep can have skipped it.
  const near = edges.find((b) =>
    forward ? b.first === fromLine.number + 1 : b.last === fromLine.number - 1
  );
  if (!near) return null;

  // Blocks that touch — a table directly under a fence, with no line between —
  // are a single wall to vertical motion: the search clears the whole run in
  // one go. Follow the run to its far side so the landing test recognises the
  // step, while the cursor still belongs on the near block's edge.
  let far = near;
  for (;;) {
    const next = edges.find((b) => (forward ? b.first === far.last + 1 : b.last === far.first - 1));
    if (!next) break;
    far = next;
  }

  // A step, not a journey. It normally lands on the line past the wall; when
  // the wall runs to the edge of the document there is no such line and the
  // search clamps onto the wall itself, which counts too. Anything further is a
  // deliberate jump (`G`, a search hit, `}` from off in the distance).
  const past = forward ? far.last + 1 : far.first - 1;
  const stepped = forward
    ? toLine >= far.last && toLine <= past
    : toLine <= far.first && toLine >= past;
  if (!stepped) return null;

  const target = doc.line(forward ? near.first : near.last);
  return target.from + Math.min(from - fromLine.from, target.length);
}

const byPosition = (blocks, pos) => {
  // Index of the first block that ends at or after `pos`.
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].to < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

function buildAll(state) {
  const blocks = topLevelBlocks(state);
  const { ranges, atomics, widgets, spans } = decorateBlocks(state, blocks);
  return {
    decorations: Decoration.set(ranges, true),
    atomics: Decoration.set(atomics, true),
    widgets,
    blocks,
    near: nearSelection(state, spans),
  };
}

/**
 * The reveal spans on the lines the selection is on, and which of them it
 * touches. While that answer stays the same, a cursor move changes nothing.
 */
function nearSelection(state, spans) {
  const { main, ranges } = state.selection;
  if (ranges.length !== 1 || !main.empty) return null;
  const line = state.doc.lineAt(main.head);
  const here = spans.filter((s) => s.from <= line.to && s.to >= line.from);
  return { from: line.from, to: line.to, spans: here, sig: touchSignature(state.selection, here) };
}

/** Index windows `[first, end)` of `blocks` that `[from, to]` reaches, by line. */
function windowAt(doc, blocks, from, to) {
  const lineFrom = doc.lineAt(from).from;
  const lineTo = doc.lineAt(to).to;
  const first = byPosition(blocks, lineFrom);
  let end = first;
  while (end < blocks.length && blocks[end].from <= lineTo) end += 1;
  return end > first ? [first, end] : null;
}

/** The parts of the note whose selected-ness differs between two selections. */
function selectionDelta(before, after) {
  const spans = [];
  if (before.ranges.length === 1 && after.ranges.length === 1) {
    const a = before.main;
    const b = after.main;
    if (!a.empty && !b.empty && a.from <= b.to && b.from <= a.to) {
      // Dragging a selection across half the note: only its moving ends matter.
      spans.push([Math.min(a.from, b.from), Math.max(a.from, b.from)]);
      spans.push([Math.min(a.to, b.to), Math.max(a.to, b.to)]);
      return spans;
    }
  }
  for (const r of before.ranges) spans.push([r.from, r.to]);
  for (const r of after.ranges) spans.push([r.from, r.to]);
  return spans;
}

/** Merge overlapping index windows. */
function mergeWindows(windows) {
  const sorted = windows.filter(Boolean).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [from, to] of sorted) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

function updateField(value, tr) {
  const { state, startState } = tr;
  const treeChanged = syntaxTree(state) !== syntaxTree(startState);
  if (
    contextDirection(state) !== contextDirection(startState) ||
    noteNumerals(state) !== noteNumerals(startState)
  ) {
    return buildAll(state);
  }
  if (!tr.docChanged && !treeChanged) {
    if (!tr.selection) return value;
    const { main } = state.selection;
    const { near } = value;
    if (
      near &&
      state.selection.ranges.length === 1 &&
      main.empty &&
      main.head >= near.from &&
      main.head <= near.to &&
      touchSignature(state.selection, near.spans) === near.sig
    ) {
      return value;
    }
  }

  const { doc } = state;
  let { blocks, decorations, atomics, widgets } = value;
  const windows = [];
  const mapped = startState.selection.map(tr.changes);

  if (tr.docChanged || treeChanged) {
    // Blocks before and after the edit that kept their extent and kind have
    // kept their text, and so their decorations.
    let editFrom = tr.docChanged ? Infinity : startState.doc.length + 1;
    let editTo = tr.docChanged ? -1 : -1;
    tr.changes.iterChangedRanges((from, to) => {
      editFrom = Math.min(editFrom, from);
      editTo = Math.max(editTo, to);
    });
    const next = topLevelBlocks(state);
    const shift = doc.length - startState.doc.length;
    let head = 0;
    const headLimit = Math.min(blocks.length, next.length);
    while (
      head < headLimit &&
      blocks[head].to < editFrom &&
      blocks[head].from === next[head].from &&
      blocks[head].to === next[head].to &&
      blocks[head].name === next[head].name
    ) {
      head += 1;
    }
    let tail = 0;
    const tailLimit = headLimit - head;
    while (tail < tailLimit) {
      const a = blocks[blocks.length - 1 - tail];
      const b = next[next.length - 1 - tail];
      if (
        a.from <= editTo ||
        a.from + shift !== b.from ||
        a.to + shift !== b.to ||
        a.name !== b.name
      )
        break;
      tail += 1;
    }
    if (tr.docChanged) {
      decorations = decorations.map(tr.changes);
      atomics = atomics.map(tr.changes);
      widgets = widgets.map((w) => ({
        from: tr.changes.mapPos(w.from, 1),
        to: tr.changes.mapPos(w.to, -1),
      }));
    }
    const dirtyFrom = head > 0 ? next[head - 1].to + 1 : 0;
    // To the start of the next block's *line*: an indented one is drawn from there.
    const dirtyTo =
      tail > 0 ? Math.max(0, doc.lineAt(next[next.length - tail].from).from - 1) : doc.length;
    windows.push({ from: dirtyFrom, to: dirtyTo, range: [head, next.length - tail] });
    blocks = next;
  }

  // Blocks the selection left or entered.
  const reached = [];
  for (const [from, to] of selectionDelta(mapped, state.selection)) {
    reached.push(windowAt(doc, blocks, from, to));
  }
  if (windows.length) reached.push(windows[0].range);
  const dirty = mergeWindows(reached);
  const edit = windows[0];

  let spans = [];
  for (const [first, end] of dirty) {
    const holdsEdit = edit && first <= edit.range[0] && end >= edit.range[1];
    let from = end > first ? doc.lineAt(blocks[first].from).from : edit.from;
    let to = end > first ? doc.lineAt(blocks[end - 1].to).to : edit.to;
    if (holdsEdit) {
      from = Math.min(from, edit.from);
      to = Math.max(to, edit.to);
    }
    const built = decorateBlocks(state, blocks.slice(first, end));
    const keep = (a, b) => b < from || a > to;
    decorations = decorations.update({
      filterFrom: from,
      filterTo: to,
      filter: keep,
      add: built.ranges,
      sort: true,
    });
    atomics = atomics.update({
      filterFrom: from,
      filterTo: to,
      filter: keep,
      add: built.atomics,
      sort: true,
    });
    widgets = widgets
      .filter((w) => keep(w.from, w.to))
      .concat(built.widgets)
      .sort((a, b) => a.from - b.from);
    spans = spans.concat(built.spans);
  }
  return { decorations, atomics, widgets, blocks, near: nearSelection(state, spans) };
}

// Block widgets (fenced code, tables) and any replacement that crosses a line
// break must be supplied by a StateField, not a ViewPlugin — hence a field.
// It also follows the syntax tree as it grows: the parser only gets a few
// milliseconds up front and finishes a long note in the background, so the
// first build can see just its top part.
export const livePreviewField = StateField.define({
  create: buildAll,
  update: updateField,
  provide: (field) => [
    EditorView.decorations.from(field, (v) => v.decorations),
    // Cursor motion skips over hidden markers / widgets, but not styled content.
    EditorView.atomicRanges.of(
      (view) => view.state.field(field, false)?.atomics || Decoration.none
    ),
  ],
});

/**
 * Marks a transaction whose selection the filter below rewrote.
 *
 * Vim keeps its own copy of the visual-mode selection and only re-reads
 * CodeMirror's when a selection change came from outside vim — a mouse drag,
 * say. This repair rides along inside vim's own transaction, so it doesn't look
 * like one, and vim's copy silently goes stale: the next `j` continues from
 * where the motion had wrongly landed rather than from the block it was pulled
 * into. `vimBlockStepSync` in `vimSetup` watches for this effect and puts vim
 * back in step. Normal mode needs no such help — it re-reads the cursor from
 * CodeMirror on every key.
 */
export const blockStepRepair = StateEffect.define();

// Redirect a vertical step that cleared a rendered block back into it. Runs as
// a transaction filter rather than a keymap so it covers every way the cursor
// moves a line — vim's `j`/`k` and `gj`/`gk` bypass CodeMirror's keymaps
// entirely, and the arrow keys reach it in insert mode and with vim off.
const blockStepFilter = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || !tr.selection || tr.isUserEvent("select.pointer")) return tr;
  const before = tr.startState;
  const blocks = before.field(livePreviewField, false)?.widgets;
  if (!blocks?.length) return tr;
  // Vim moves one range; multi-cursor motion is left as CodeMirror computed it.
  if (before.selection.ranges.length !== 1 || tr.newSelection.ranges.length !== 1) return tr;

  const main = tr.newSelection.main;
  const target = blockStepTarget(before.doc, blocks, before.selection.main.head, main.head);
  if (target === null) return tr;

  // Keep the anchor so an in-progress visual selection still grows from where
  // it started; a plain cursor collapses onto the repaired position.
  const selection = main.empty
    ? EditorSelection.cursor(target)
    : EditorSelection.range(main.anchor, target);
  return [tr, { selection, effects: blockStepRepair.of(null) }];
});

// Inline styling for the decorated content. Sizes are relative (em) so they
// track the editor's base font size and the app's theme variables.
const livePreviewTheme = EditorView.baseTheme({
  // Live mode reads as prose — the Reading typeface at the Read sheet's size
  // and line height (`.markdown-preview` in MarkdownPreview.css), not the mono
  // source font, so Live ↔ Read keeps every line break where it was.
  //
  // The wider gutter is room for the hanging hashes below. `###### ` measures
  // 65px including its trailing pad — well past the 2.25rem the base editor
  // leaves, and past 3.5rem too, which clipped it against the pane edge. 4.5rem
  // clears the widest marker at every heading size.
  //
  // It is set as a custom property, which `markyTheme` reads in its own
  // `padding` shorthand — that rule comes from `EditorView.theme` and outranks
  // this base theme, so declaring `padding-inline` here would simply lose.
  //
  // The 4rem head room matches Read mode's top padding (MarkdownEditor.jsx),
  // so the first line sits at the same height in both.
  ".cm-content": {
    fontFamily: "var(--font-family-body)",
    "--marky-editor-gutter": "4.5rem",
    "--marky-editor-top": "4rem",
    "--marky-content-font-size":
      "calc(16.5px * var(--marky-editor-font-scale, 1) * var(--marky-font-scale, 1) * var(--font-reading-scale, 1))",
    "--marky-content-line-height": "1.7",
    "--marky-rtl-line-height": "1.85",
    // Rendered prose is ink on paper. The syntax colours are for source.
    "--marky-syntax-list": "currentColor",
    "--marky-syntax-quote": "currentColor",
    "--marky-syntax-emphasis": "currentColor",
    "--marky-syntax-strong": "currentColor",
    "--marky-syntax-monospace": "currentColor",
    "--marky-syntax-meta": "var(--color-text-muted)",
  },
  // ── Lists ─────────────────────────────────────────────────────────────────
  // Same geometry as Read mode's lists: text at 2.05em a level, the marker
  // hung in front of it, and wrapped lines under the text.
  ".cm-line.cm-lp-li": {
    paddingInlineStart: "calc(6px + var(--lp-depth, 1) * 2.05em)",
    paddingBlock: "0.09em",
  },
  ".cm-lp-marker": {
    display: "inline-block",
    boxSizing: "border-box",
    minWidth: "1.75em",
    marginInlineStart: "-1.75em",
    paddingInlineEnd: "0.5em",
    textAlign: "end",
    whiteSpace: "pre",
    textIndent: "0",
    color: "var(--color-text-muted)",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-lp-bullet": { position: "relative" },
  // The `-` is still there, unseen, so the caret and copying behave as text.
  ".cm-lp-bullet, .cm-lp-bullet *": { color: "transparent !important" },
  ".cm-lp-bullet::before": {
    content: '""',
    position: "absolute",
    insetInlineEnd: "0.95em",
    top: "calc(50% - 0.16em)",
    width: "0.32em",
    height: "0.32em",
    boxSizing: "border-box",
    borderRadius: "999px",
    background: "var(--color-text-muted)",
  },
  // A number in the note's own digits, over the ones in the source.
  ".cm-lp-number": { position: "relative" },
  ".cm-lp-number, .cm-lp-number *": { color: "transparent !important" },
  ".cm-lp-number::before": {
    content: "attr(data-number)",
    position: "absolute",
    insetInlineEnd: "0.5em",
    color: "var(--color-text-muted)",
  },
  '.cm-lp-bullet[data-depth="2"]::before': {
    background: "transparent",
    border: "1px solid var(--color-text-muted)",
  },
  '.cm-lp-bullet[data-depth="0"]::before': { borderRadius: "1px" },
  ".cm-lp-done": { color: "var(--color-text-muted)" },
  // ── Maths, footnotes, emphasis ────────────────────────────────────────────
  ".cm-lp-math-inline": { cursor: "text", display: "inline-block" },
  ".cm-lp-math-inline .katex": { fontSize: "1.1em" },
  ".cm-lp-mathsrc": { fontFamily: "var(--font-family-mono)", fontSize: "0.9em" },
  ".cm-lp-fnref": {
    fontSize: "0.72em",
    verticalAlign: "super",
    lineHeight: "0",
    fontWeight: "600",
    color: "var(--color-accent)",
  },
  ".cm-lp-fnref *, .cm-lp-fndef *": { textDecoration: "none !important" },
  ".cm-lp-fndef": { fontSize: "0.88em", color: "var(--color-text-muted)" },
  ".cm-lp-em-rtl, .cm-lp-em-rtl *": { fontStyle: "normal !important", fontWeight: "560" },
  ".cm-lp-kbd": {
    display: "inline-block",
    padding: "0 0.45em",
    borderRadius: "6px",
    boxShadow:
      "inset 0 0 0 1px color-mix(in srgb, var(--color-text-primary) 14%, transparent), inset 0 -1.5px 0 0 color-mix(in srgb, var(--color-text-primary) 14%, transparent)",
    fontSize: "0.82em",
    lineHeight: "1.6",
  },
  ".cm-lp-mark": {
    color: "inherit",
    borderRadius: "3px",
    backgroundColor: "color-mix(in srgb, var(--color-accent) 22%, transparent)",
  },
  ".cm-lp-sub, .cm-lp-sup": { fontSize: "0.75em", lineHeight: "0" },
  ".cm-lp-underline": { opacity: "0.35" },
  // A flat top pad on every level, matching the preview sheet's heading
  // `margin-top`. Without it Read mode gave a heading room to breathe and Live
  // mode gave it none, so the same document had two different rhythms.
  //
  // Padding on a `.cm-line` is the thing `.cm-lp-src-first` below deliberately
  // avoids — but that case is about *uneven heights inside one block*, which is
  // what makes Vim's screen-coordinate `j`/`k` misfire mid-fence. A heading is
  // a single line that is already taller than its neighbours via `font-size`;
  // padding it keeps every heading line uniform, so stepping stays predictable.
  // Mirrored from `.markdown-preview h1…h6` in MarkdownPreview.css so a
  // heading reads identically in Live and Read. Bottom padding carries the
  // preview sheet's `margin-bottom` (padding, not margin — see the note on
  // widget measurement above).
  ".cm-lp-h1, .cm-lp-h2, .cm-lp-h3, .cm-lp-h4, .cm-lp-h5, .cm-lp-h6": {
    paddingTop: "0.5rem",
    paddingBottom: "0.8rem",
    fontFamily: "var(--font-family-heading)",
    fontWeight: "600",
    letterSpacing: "-0.015em",
    // Positioning context for the hanging hash below.
    position: "relative",
  },
  // The ATX `#` markers, hung in the left gutter so heading *text* keeps the
  // same left edge as body copy whether or not the caret is on the line.
  //
  // `inset-inline-end`, not `right`: marky flips whole lines to `dir="rtl"`
  // (see the bidi plugin in extensions.js), and a physical offset would park
  // the hash on the wrong side of a Persian heading.
  //
  // Faded with `opacity`, never `font-size: 0`. A zero-size marker measures as
  // a collapsed rect on the baseline, and CodeMirror probes the line's first
  // character to decide whether a vertical-motion hit landed inside the line —
  // with the collapsed rect, ArrowUp from the line below overshoots and skips
  // the heading entirely.
  ".cm-lp-hash": {
    position: "absolute",
    insetInlineEnd: "100%",
    paddingInlineEnd: "0.4em",
    color: "var(--color-text-muted)",
    whiteSpace: "pre",
    opacity: "0",
    transition: "opacity 120ms ease",
  },
  ".cm-lp-h-open .cm-lp-hash": { opacity: "1" },
  ".cm-lp-h1": {
    fontSize: "2.1818em",
    fontWeight: "700",
    letterSpacing: "-0.025em",
    lineHeight: "1.15",
  },
  ".cm-lp-h2": {
    fontSize: "1.4545em",
    fontWeight: "650",
    letterSpacing: "-0.018em",
    lineHeight: "1.25",
  },
  ".cm-lp-h3": { fontSize: "1.2em", lineHeight: "1.25" },
  ".cm-lp-h4": { fontSize: "1.1em" },
  ".cm-lp-h5": { fontSize: "1em" },
  ".cm-lp-h6": {
    fontFamily: "var(--font-family-sans)",
    fontSize: "0.82em",
    color: "var(--color-text-muted)",
    letterSpacing: "0",
  },
  // Reset negative tracking and tighten-free line-height on Persian/RTL headings
  // so cursive glyphs never disconnect and tall ascenders never clip.
  ".cm-rtl-line.cm-lp-h1, .cm-rtl-line.cm-lp-h2, .cm-rtl-line.cm-lp-h3, .cm-rtl-line.cm-lp-h4, .cm-rtl-line.cm-lp-h5, .cm-rtl-line.cm-lp-h6":
    {
      letterSpacing: "0 !important",
      lineHeight: "1.45",
    },
  // Kept in step with `.markdown-preview code` / `blockquote` in
  // MarkdownPreview.css so a block looks the same in Live and Read.
  // Direction/isolation for inline code is supplied by `createBidiPlugin` via
  // `EditorView.bidiIsolatedRanges` so DOM direction and CodeMirror cursor
  // movement stay strictly synchronized.
  ".cm-lp-code": {
    // Same mix as `--md-surface-strong` in MarkdownPreview.css; the variable
    // itself lives on `.markdown-preview`, which the editor content is not.
    backgroundColor: "color-mix(in srgb, var(--color-text-primary) 8%, var(--color-bg-editor))",
    borderRadius: "6px",
    padding: "0.14em 0.38em",
    fontSize: "0.9em",
    fontFamily: "var(--font-family-mono)",
    fontVariantLigatures: "none",
  },
  ".cm-lp-quote": {
    color: "var(--color-text-secondary)",
  },
  // Physical sides are intentional. Every source line gets its own CodeMirror
  // element and may resolve to a different direction (especially a bare `>`
  // separator), while the quote rule must remain continuous on one side.
  ".cm-lp-quote-ltr": {
    borderLeft: "2px solid color-mix(in srgb, var(--color-accent) 45%, transparent)",
    paddingLeft: "1.1em",
  },
  ".cm-lp-quote-rtl": {
    borderRight: "2px solid color-mix(in srgb, var(--color-accent) 45%, transparent)",
    paddingRight: "1.1em",
  },
  ".cm-lp-link": {
    color: "var(--color-accent)",
    textDecoration: "underline",
    textDecorationColor: "color-mix(in srgb, var(--color-accent) 35%, transparent)",
    textDecorationThickness: "1px",
    textUnderlineOffset: "3px",
    cursor: "pointer",
  },
  // Same hand-drawn box as Read mode's task checkbox (MarkdownPreview.css):
  // 17px, radius 5, a hairline ring open and filled accent with a tick done.
  "input.cm-lp-task": {
    appearance: "none",
    WebkitAppearance: "none",
    display: "inline-block",
    width: "1.03em",
    height: "1.03em",
    margin: "0",
    marginInlineStart: "-1.75em",
    marginInlineEnd: "0.72em",
    verticalAlign: "-0.17em",
    borderRadius: "5px",
    background: "transparent center / 100% 100% no-repeat",
    boxShadow: "inset 0 0 0 1.5px var(--color-border-light)",
    cursor: "pointer",
    transition: "background-color 140ms ease, box-shadow 140ms ease",
  },
  "input.cm-lp-task:checked": {
    backgroundColor: "var(--color-accent)",
    backgroundImage:
      "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 17 17'%3E%3Cpath d='M4.5 8.8l2.6 2.6 5.4-5.8' fill='none' stroke='%23fff' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E\")",
    boxShadow: "none",
  },
  // Keep the wrap toggle beside the copy button: the header spreads its
  // children with space-between, so without this the toggle drifts to the
  // middle and reads as unrelated to the copy action next to it.
  ".cm-lp-render .code-block-header .cm-lp-wrapbtn": {
    marginLeft: "auto",
  },
  ".cm-lp-render .code-block-header .code-copy-btn": {
    marginLeft: "4px",
  },
  // In-place code editing: the rendered code is directly editable, so it needs
  // a quiet focus cue and no editor chrome fighting the caret.
  ".cm-lp-render pre code[contenteditable]": {
    cursor: "text",
    outline: "none",
  },
  // One object lights up, not two. The ring lives on the card — putting it on
  // the inner `pre` drew a second rounded frame inside the first at a smaller
  // radius, which read as a box inside a box rather than "this block is live".
  ".cm-lp-render .code-block-wrapper:focus-within": {
    boxShadow: "0 0 0 2px color-mix(in srgb, var(--color-accent) 45%, transparent)",
  },
  // ── Live frontmatter card ─────────────────────────────────────────────────
  // Structure and look come from the Read-mode `.frontmatter-*` styles via the
  // `.markdown-preview` wrapper; only the editing affordances live here.
  ".cm-lp-fmwrap": { position: "relative" },
  ".cm-lp-fmwrap .frontmatter-card": { marginBottom: "0" },
  ".cm-lp-fmwrap .frontmatter-row": { transition: "background-color 100ms ease" },
  ".cm-lp-fmwrap .frontmatter-row:hover": {
    backgroundColor: "color-mix(in srgb, var(--color-text-primary) 3%, transparent)",
  },
  ".cm-lp-fmwrap .frontmatter-value, .cm-lp-fmwrap .frontmatter-chip": {
    cursor: "text",
    outline: "none",
    borderRadius: "4px",
    transition: "background-color 120ms ease",
  },
  ".cm-lp-fmwrap .frontmatter-value:focus, .cm-lp-fmwrap .frontmatter-chip:focus": {
    backgroundColor: "color-mix(in srgb, var(--color-accent) 7%, transparent)",
  },
  ".cm-lp-fmwrap .frontmatter-value:empty::before": {
    content: '"empty — clears the field on blur"',
    color: "var(--color-text-muted)",
    opacity: "0.55",
    fontStyle: "italic",
    fontSize: "0.85em",
  },
  ".cm-lp-fmwrap .frontmatter-chip:empty::before": {
    content: '"tag"',
    color: "var(--color-accent)",
    opacity: "0.5",
    fontStyle: "italic",
  },
  ".cm-lp-fmsource": {
    marginLeft: "0.4rem",
    border: "none",
    background: "transparent",
    color: "var(--color-text-muted)",
    font: "700 11px var(--font-family-mono)",
    padding: "2px 6px",
    borderRadius: "8px",
    cursor: "pointer",
    opacity: "0",
    transition: "opacity 120ms ease, color 120ms ease",
  },
  ".cm-lp-fmwrap:hover .cm-lp-fmsource, .cm-lp-fmsource:focus-visible": {
    opacity: "1",
  },
  ".cm-lp-fmsource:hover": {
    color: "var(--color-accent)",
    backgroundColor: "color-mix(in srgb, var(--color-accent) 14%, transparent)",
  },
  // ── Code block chrome ─────────────────────────────────────────────────────
  // The wrapper clips (`overflow: hidden` in Read CSS, for its rounded frame),
  // which would cut off the language dropdown. Live blocks show the menu, so
  // the clip moves down to the `pre` itself, which keeps the rounded corners.
  ".cm-lp-render .code-block-wrapper": {
    overflow: "visible",
  },
  // `auto`, not `hidden`: the clip is only here to keep the rounded corners now
  // that the wrapper cannot clip. `hidden` also swallowed the horizontal
  // scrollbar, which made any line wider than the editor unreachable unless you
  // turned soft wrap on.
  ".cm-lp-render .code-block-wrapper pre": {
    overflow: "auto",
    borderRadius: "var(--md-radius, 14px)",
  },
  // The language label doubles as the picker trigger; the wrap toggle sits
  // beside the copy button. All three only surface on hover, like Read mode.
  ".cm-lp-render .code-block-wrapper:focus-within .code-copy-btn": {
    opacity: "1",
  },
  // Nothing said the language label was a button. It now takes a chip shape on
  // hover, which is the only affordance a 0.68em label can carry without
  // shouting.
  ".cm-lp-render .code-block-lang.cm-lp-langpick": {
    cursor: "pointer",
    textTransform: "lowercase",
    position: "relative",
    padding: "2px 6px",
    margin: "-2px -6px",
    borderRadius: "8px",
    transition: "background-color 140ms ease, color 140ms ease",
  },
  ".cm-lp-render .code-block-title + .code-block-lang.cm-lp-langpick": {
    marginInlineStart: "auto",
    marginInlineEnd: "0",
  },
  ".cm-lp-render .code-block-title ~ .cm-lp-wrapbtn": { marginLeft: "4px" },
  ".cm-lp-render .code-block-lang.cm-lp-langpick:hover": {
    color: "var(--color-accent)",
    backgroundColor: "color-mix(in srgb, var(--color-accent) 12%, transparent)",
  },
  // Frosted like every surface that floats above the sheet (`.glass-panel`
  // in index.css; repeated here because CodeMirror themes are their own CSS).
  ".cm-lp-langmenu": {
    position: "absolute",
    top: "calc(100% + 4px)",
    left: "0",
    zIndex: "14",
    display: "flex",
    flexDirection: "column",
    minWidth: "120px",
    maxHeight: "240px",
    overflowY: "auto",
    padding: "6px",
    borderRadius: "14px",
    backgroundColor: "var(--color-frost)",
    backdropFilter: "blur(24px) saturate(1.6)",
    WebkitBackdropFilter: "blur(24px) saturate(1.6)",
    boxShadow: "var(--pop-shadow)",
  },
  ".cm-lp-langopt": {
    border: "none",
    background: "transparent",
    color: "var(--color-text-secondary)",
    font: "500 12px var(--font-family-mono)",
    textAlign: "left",
    padding: "6px 10px",
    borderRadius: "8px",
    cursor: "pointer",
  },
  ".cm-lp-langopt:hover": {
    backgroundColor: "var(--color-item-hover)",
    color: "var(--color-text-primary)",
  },
  ".cm-lp-langopt-active": {
    color: "var(--color-accent)",
    fontWeight: "700",
  },
  // Chrome, so it behaves like the copy button beside it: invisible until you
  // are on the block. Two always-lit icons on every code block was the loudest
  // thing on the page.
  ".cm-lp-render .cm-lp-wrapbtn": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "24px",
    height: "24px",
    padding: "0",
    border: "none",
    borderRadius: "8px",
    background: "transparent",
    color: "var(--color-text-muted)",
    cursor: "pointer",
    opacity: "0",
    transition: "opacity 140ms ease, background-color 140ms ease, color 140ms ease",
  },
  ".cm-lp-render .code-block-wrapper:hover .cm-lp-wrapbtn, .cm-lp-render .code-block-wrapper:focus-within .cm-lp-wrapbtn, .cm-lp-render .cm-lp-wrapbtn:focus-visible":
    {
      opacity: "1",
    },
  ".cm-lp-render .cm-lp-wrapbtn:hover": {
    color: "var(--color-text-primary)",
    backgroundColor: "color-mix(in srgb, var(--color-text-primary) 10%, transparent)",
  },
  ".cm-lp-render .cm-lp-wrapbtn[aria-pressed='true']": {
    color: "var(--color-accent)",
  },
  ".cm-lp-render .code-block-wrapper.cm-lp-code-wrap pre": {
    whiteSpace: "pre-wrap",
  },
  ".cm-lp-render .code-block-wrapper.cm-lp-code-wrap pre code": {
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    overflowWrap: "anywhere",
  },
  // ── Interactive table editor ──────────────────────────────────────────────
  // The table sits in a quiet card: hairline frame, rounded corners, header
  // band. The toolbar is a compact icon pill floating above the card, visible
  // only while you are on the table.
  // The top padding is a reserved gutter for the toolbar, not decoration. The
  // bar used to float at `top: -15px`, straddling the frame and covering the
  // header row it was meant to act on. Reserving the strip costs a little
  // height on every table but means the controls never sit on content — and it
  // has to be padding, not margin (see `remeasureOnImageLoad`).
  //
  // Both classes are on the same element, and the bare `.cm-lp-render` padding
  // rule below is declared later in this object — equal specificity, so source
  // order would win and silently drop the gutter. Qualifying with both classes
  // is what makes this stick.
  //
  // The gutter is px, not em, because what has to fit is the toolbar, and every
  // part of it is sized in px: 24px buttons + 3px padding each side + 1px
  // borders = 32px, plus clearance.
  ".cm-lp-render.cm-lp-tablewrap": { position: "relative", padding: "38px 0 0.55em" },
  ".cm-lp-tablewrap .table-wrap": {
    border: "1px solid color-mix(in srgb, var(--color-text-primary) 12%, transparent)",
    borderRadius: "14px",
    overflow: "auto",
    backgroundColor: "color-mix(in srgb, var(--color-text-primary) 2%, transparent)",
    transition: "border-color 140ms ease, box-shadow 140ms ease",
  },
  // Same contract as the code card: the table is one object, and it is the
  // object that lights up while you are editing inside it.
  ".cm-lp-tablewrap .table-wrap:focus-within": {
    borderColor: "color-mix(in srgb, var(--color-accent) 50%, transparent)",
  },
  ".cm-lp-tablewrap th": {
    backgroundColor: "color-mix(in srgb, var(--color-text-primary) 6%, transparent)",
    fontWeight: "600",
    fontSize: "0.86em",
    letterSpacing: "0.01em",
    color: "var(--color-text-secondary)",
  },
  ".cm-lp-tablewrap th:dir(rtl)": {
    letterSpacing: "0",
  },
  ".cm-lp-tablewrap tbody tr": {
    transition: "background-color 100ms ease",
  },
  ".cm-lp-tablewrap tbody tr:hover": {
    backgroundColor: "color-mix(in srgb, var(--color-text-primary) 4%, transparent)",
  },
  ".cm-lp-tablewrap tbody tr + tr td": {
    borderTop: "1px solid color-mix(in srgb, var(--color-text-primary) 8%, transparent)",
  },
  ".cm-lp-tablebar": {
    display: "flex",
    alignItems: "center",
    gap: "2px",
    position: "absolute",
    top: "0",
    insetInlineStart: "0",
    zIndex: "12",
    padding: "3px 4px",
    // A floating toolbar: frosted, with the one pop shadow.
    borderRadius: "14px",
    backgroundColor: "var(--color-frost)",
    backdropFilter: "blur(24px) saturate(1.6)",
    WebkitBackdropFilter: "blur(24px) saturate(1.6)",
    boxShadow: "var(--pop-shadow)",
    opacity: "0",
    visibility: "hidden",
    transition: "opacity 120ms ease, visibility 120ms ease",
  },
  ".cm-lp-tablewrap:hover .cm-lp-tablebar, .cm-lp-tablewrap:focus-within .cm-lp-tablebar": {
    opacity: "1",
    visibility: "visible",
  },
  ".cm-lp-tablebtn": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "26px",
    height: "24px",
    padding: "0",
    border: "none",
    borderRadius: "8px",
    background: "transparent",
    color: "var(--color-text-secondary)",
    cursor: "pointer",
  },
  ".cm-lp-tablebtn:hover": {
    backgroundColor: "var(--color-item-hover)",
    color: "var(--color-text-primary)",
  },
  ".cm-lp-tablebtn:disabled": {
    opacity: "0.3",
    cursor: "default",
  },
  ".cm-lp-tablebtn:disabled:hover": {
    backgroundColor: "transparent",
    color: "var(--color-text-secondary)",
  },
  // Alignment is a state, not an action, so the active one stays lit.
  ".cm-lp-tablebtn[aria-pressed='true']": {
    backgroundColor: "color-mix(in srgb, var(--color-accent) 16%, transparent)",
    color: "var(--color-accent)",
  },
  // Seven undifferentiated icons read as a wall. The rules group them into
  // structure / alignment / escape-hatch.
  ".cm-lp-tablesep": {
    width: "1px",
    alignSelf: "stretch",
    margin: "3px 3px",
    backgroundColor: "color-mix(in srgb, var(--color-text-primary) 14%, transparent)",
  },
  ".cm-lp-tablesource": {
    font: "700 11px var(--font-family-mono)",
  },
  // Editable cells get a quiet affordance instead of an outline: a soft accent
  // wash on focus keeps the writing surface calm but always findable. An underline
  // rather than a side bar, so it lands on the same edge in an RTL table. The ring
  // lives on the card (above), so the cell only tints — a rounded ring inset in
  // a square cell never lined up with the grid it sat in.
  ".cm-lp-tablewrap th[contenteditable], .cm-lp-tablewrap td[contenteditable]": {
    padding: "0.55em 0.9em",
    cursor: "text",
    outline: "none",
    transition: "background-color 120ms ease, box-shadow 120ms ease",
  },
  ".cm-lp-tablewrap th[contenteditable]:focus, .cm-lp-tablewrap td[contenteditable]:focus": {
    backgroundColor: "color-mix(in srgb, var(--color-accent) 12%, transparent)",
    boxShadow: "inset 0 -2px 0 0 var(--color-accent)",
  },
  // Padding, not margin, and the rule itself carries none — see
  // `remeasureOnImageLoad` for why nothing here may sit outside the border box.
  ".cm-lp-hr-wrap": { padding: "0.45em 0" },
  ".cm-lp-hr": {
    border: "none",
    borderTop: "1px solid var(--color-border)",
    margin: "0",
  },
  // A table or fenced block showing its source because the cursor is inside
  // it. Same frame as the rendered card, so the block doesn't visually vanish
  // the moment you click into it — you keep seeing its extent.
  //
  // The interior is a TRANSLUCENT tint on purpose, in two senses:
  //
  // 1. drawSelection paints its selection rectangles in a layer at z-index -1,
  //    underneath every line's own background — an opaque fill here would hide
  //    the accent wash whenever you select text inside the block, which is
  //    exactly what the old fill did.
  // 2. The tint mixes toward `transparent`, not toward the editor background,
  //    so at rest it reads as the same raised surface as the rendered card
  //    while staying ~95% see-through — the wash survives it almost intact.
  ".cm-lp-src": {
    fontFamily: "var(--font-family-mono)",
    backgroundColor: "color-mix(in srgb, var(--color-text-primary) 4.5%, transparent)",
    boxShadow:
      "inset 1px 0 0 color-mix(in srgb, var(--color-text-primary) 9%, transparent)," +
      "inset -1px 0 0 color-mix(in srgb, var(--color-text-primary) 9%, transparent)",
  },
  // The top and bottom insets are drawn with box-shadows, not padding: padding
  // would make these lines taller than every other line, and Vim's `j`/`k`
  // (and `gj`/`gk`) resolve vertical motion through screen coordinates —
  // uneven line heights are exactly what makes those misfire. Unlike the old
  // offset bands, these shadows hug the box (no 6px displacement), so the
  // frame reads as one rounded card rather than three floating strips.
  ".cm-lp-src-first": {
    borderTopLeftRadius: "14px",
    borderTopRightRadius: "14px",
    boxShadow:
      "inset 1px 1px 0 color-mix(in srgb, var(--color-text-primary) 9%, transparent)," +
      "inset -1px 0 0 color-mix(in srgb, var(--color-text-primary) 9%, transparent)",
    paddingTop: "8px",
  },
  ".cm-lp-src-last": {
    borderBottomLeftRadius: "14px",
    borderBottomRightRadius: "14px",
    boxShadow:
      "inset 1px 0 0 color-mix(in srgb, var(--color-text-primary) 9%, transparent)," +
      "inset -1px -1px 0 color-mix(in srgb, var(--color-text-primary) 9%, transparent)",
  },
  // A one-line block carries both edges, so it needs the full frame.
  ".cm-lp-src-first.cm-lp-src-last": {
    boxShadow:
      "inset 1px 1px 0 color-mix(in srgb, var(--color-text-primary) 9%, transparent)," +
      "inset -1px -1px 0 color-mix(in srgb, var(--color-text-primary) 9%, transparent)",
  },
  // Rendered code/table blocks sit inline in the flow; trim the preview CSS's
  // outer block margins so they don't add double spacing between lines. The
  // block's own breathing room is padding — a margin would fall outside the
  // rect CodeMirror measures and desync its height map.
  ".cm-lp-render": { padding: "0.4em 0" },
  ".cm-lp-render > *:first-child": { marginTop: "0" },
  ".cm-lp-render > *:last-child": { marginBottom: "0" },
  ".cm-lp-inline-render": { display: "inline-block", verticalAlign: "middle" },
  // Fallback selection tint for WebViews without the Custom Highlight API
  // (see widgetSelectionHighlight.js) — a whole-block wash while the native
  // selection touches the rendered block.
  ".cm-lp-render.cm-lp-sel, .cm-lp-inline-render.cm-lp-sel": {
    backgroundColor: "var(--color-accent-selection, rgba(109, 92, 224, 0.3))",
  },
  ".cm-lp-inline-render img": { maxWidth: "100%", borderRadius: "8px" },
  ".cm-lp-mermaid": {
    display: "flex",
    justifyContent: "center",
    padding: "0.6em 0",
    color: "var(--color-text-muted)",
  },
  ".cm-lp-mermaid svg": { maxWidth: "100%", height: "auto" },
  ".cm-lp-mermaid-error, .cm-lp-math-error": {
    color: "var(--color-danger, #e5484d)",
    fontFamily: "var(--font-family-mono)",
    fontSize: "0.85em",
  },
  ".cm-lp-math": { padding: "0.3em 0", overflowX: "auto" },
  // Obsidian Live Preview inline extensions (wikilinks, highlights, comments, tags, callouts)
  ".cm-lp-wikilink": {
    color: "var(--color-accent)",
    textDecoration: "underline",
    textDecorationStyle: "dashed",
    textDecorationColor: "color-mix(in srgb, var(--color-accent) 55%, transparent)",
    textUnderlineOffset: "3px",
    cursor: "pointer",
  },
  ".cm-lp-wikilink-missing, .cm-lp-wikilink-missing *": {
    color: "#d97706",
    textDecorationColor: "rgba(217, 119, 6, 0.45)",
  },
  ".cm-lp-highlight": {
    backgroundColor: "color-mix(in srgb, var(--color-accent) 22%, transparent)",
    borderRadius: "3px",
    padding: "0.05em 0.15em",
  },
  ".cm-lp-comment": {
    color: "var(--color-text-muted)",
    opacity: "0.45",
    fontStyle: "italic",
  },
  ".cm-lp-tag": {
    color: "var(--color-accent)",
    backgroundColor: "var(--color-accent-dim, rgba(109, 92, 224, 0.12))",
    borderRadius: "999px",
    padding: "0.02em 0.35em",
    fontSize: "0.9em",
  },
  // Callouts, a line at a time: every line carries the tint and the rule, and
  // the first and last close the card. Tinted with transparency, because the
  // selection is painted underneath the lines.
  ".cm-lp-callout": {
    "--callout-color": "var(--color-accent)",
    backgroundColor: "color-mix(in srgb, var(--callout-color) 8%, transparent)",
    borderLeft: "3px solid var(--callout-color)",
  },
  ".cm-line.cm-lp-callout": { paddingInline: "1.05em" },
  ".cm-lp-callout.cm-lp-callout-rtl": {
    borderLeft: "none",
    borderRight: "3px solid var(--callout-color)",
  },
  ".cm-lp-callout.cm-lp-block-first": {
    borderTopLeftRadius: "14px",
    borderTopRightRadius: "14px",
    paddingTop: "0.6em",
  },
  ".cm-lp-callout.cm-lp-block-last": {
    borderBottomLeftRadius: "14px",
    borderBottomRightRadius: "14px",
    paddingBottom: "0.7em",
  },
  ".cm-lp-callout-head, .cm-lp-callout-head *": {
    fontWeight: "600",
    color: "var(--callout-color)",
  },
  ".cm-lp-callout-tag": {
    display: "inline-flex",
    alignItems: "center",
    gap: "0.5em",
    marginInlineEnd: "0.5em",
    verticalAlign: "-0.14em",
    cursor: "text",
  },
  ".cm-lp-callout-info, .cm-lp-callout-todo, .cm-lp-callout-abstract": {
    "--callout-color": "#2563eb",
  },
  ".cm-lp-callout-tip, .cm-lp-callout-success": { "--callout-color": "#16a34a" },
  ".cm-lp-callout-warning, .cm-lp-callout-question": { "--callout-color": "#d97706" },
  ".cm-lp-callout-danger, .cm-lp-callout-failure, .cm-lp-callout-bug": {
    "--callout-color": "#dc2626",
  },
  ".cm-lp-callout-example": { "--callout-color": "#7c3aed" },
  ".cm-lp-callout-quote": { "--callout-color": "var(--color-text-muted)" },
});

// ────────────────────────────────────────────────────────────────────────────
// Viewport-scoped Obsidian inline decorations (wikilinks, ==highlights==,
// %%comments%%, #tags) — runs ONLY over `view.visibleRanges`, keeping per-keystroke
// latency O(viewport) even on 10,000-line documents.
// ────────────────────────────────────────────────────────────────────────────
const WIKILINK_RE = /(?<!!)\[\[([^[\]\n]+)\]\]/g;
const HIGHLIGHT_RE = /==(?=\S)([^=\n]*?\S)==/g;
const COMMENT_RE = /%%([^%\n]*?)%%/g;
const INLINE_TAG_RE = /(?:^|[\s([{،؛:])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu;

function buildObsidianInlineDecorations(view) {
  const state = view.state;
  const doc = state.doc;
  const sel = state.selection;
  const decos = [];
  const atomics = [];

  const touches = (from, to) => {
    for (const r of sel.ranges) {
      if (r.from <= to && r.to >= from) return true;
    }
    return false;
  };

  // Skip ranges inside code blocks, inline code, or frontmatter.
  const skipRanges = [];
  if (doc.lines >= 2 && doc.line(1).text.trim() === "---") {
    const limit = Math.min(doc.lines, 200);
    for (let ln = 2; ln <= limit; ln++) {
      const t = doc.line(ln).text.trim();
      if (t === "---" || t === "...") {
        skipRanges.push({ from: 0, to: doc.line(ln).to });
        break;
      }
    }
  }

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        if (
          node.name === "FencedCode" ||
          node.name === "CodeBlock" ||
          node.name === "InlineCode" ||
          node.name === "HTMLBlock"
        ) {
          skipRanges.push({ from: node.from, to: node.to });
          return false;
        }
      },
    });
  }

  const isSkipped = (from, to) => {
    for (let i = 0; i < skipRanges.length; i++) {
      if (from < skipRanges[i].to && to > skipRanges[i].from) return true;
    }
    return false;
  };

  const storeState = useNotesStore.getState?.();

  let lastLineNumber = -1;
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      if (line.number <= lastLineNumber) {
        pos = line.to + 1;
        continue;
      }
      lastLineNumber = line.number;
      const text = line.text;

      // The mark `flipDirection` puts at the head of a block does its work
      // unseen. Source mode shows it.
      for (const m of text.matchAll(/[\u200E\u200F]/g)) {
        const at = line.from + m.index;
        decos.push(hiddenDeco.range(at, at + 1));
        atomics.push(hiddenDeco.range(at, at + 1));
      }

      // 1. Wikilinks `[[target]]` / `[[target|alias]]`
      if (text.includes("[[")) {
        WIKILINK_RE.lastIndex = 0;
        let m;
        while ((m = WIKILINK_RE.exec(text)) !== null) {
          const matchFrom = line.from + m.index;
          const matchTo = matchFrom + m[0].length;
          if (isSkipped(matchFrom, matchTo)) continue;
          const inner = m[1];
          const pipeIdx = inner.indexOf("|");
          const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
          const hashIdx = rawTarget.indexOf("#");
          const notePart = hashIdx >= 0 ? rawTarget.slice(0, hashIdx).trim() : rawTarget;
          const exists =
            !notePart && hashIdx >= 0
              ? true
              : Boolean(storeState?.findNoteByLinkTarget?.(notePart || rawTarget));

          const cls = exists ? "cm-lp-wikilink" : "cm-lp-wikilink cm-lp-wikilink-missing";
          if (!touches(matchFrom, matchTo)) {
            const openEnd = matchFrom + 2 + (pipeIdx >= 0 ? pipeIdx + 1 : 0);
            const closeStart = matchTo - 2;
            decos.push(hiddenDeco.range(matchFrom, openEnd));
            atomics.push(hiddenDeco.range(matchFrom, openEnd));
            decos.push(hiddenDeco.range(closeStart, matchTo));
            atomics.push(hiddenDeco.range(closeStart, matchTo));
            if (closeStart > openEnd) {
              decos.push(
                Decoration.mark({
                  class: cls,
                  attributes: { "data-wikilink-target": rawTarget },
                }).range(openEnd, closeStart)
              );
            }
          } else {
            decos.push(
              Decoration.mark({
                class: cls,
                attributes: { "data-wikilink-target": rawTarget },
              }).range(matchFrom, matchTo)
            );
          }
        }
      }

      // 2. Highlights `==text==`
      if (text.includes("==")) {
        HIGHLIGHT_RE.lastIndex = 0;
        let m;
        while ((m = HIGHLIGHT_RE.exec(text)) !== null) {
          const matchFrom = line.from + m.index;
          const matchTo = matchFrom + m[0].length;
          if (isSkipped(matchFrom, matchTo)) continue;
          if (!touches(matchFrom, matchTo)) {
            decos.push(hiddenDeco.range(matchFrom, matchFrom + 2));
            atomics.push(hiddenDeco.range(matchFrom, matchFrom + 2));
            decos.push(hiddenDeco.range(matchTo - 2, matchTo));
            atomics.push(hiddenDeco.range(matchTo - 2, matchTo));
            decos.push(
              Decoration.mark({ class: "cm-lp-highlight" }).range(matchFrom + 2, matchTo - 2)
            );
          } else {
            decos.push(Decoration.mark({ class: "cm-lp-highlight" }).range(matchFrom, matchTo));
          }
        }
      }

      // 3. Obsidian comments `%%hidden%%`
      if (text.includes("%%")) {
        COMMENT_RE.lastIndex = 0;
        let m;
        while ((m = COMMENT_RE.exec(text)) !== null) {
          const matchFrom = line.from + m.index;
          const matchTo = matchFrom + m[0].length;
          if (isSkipped(matchFrom, matchTo)) continue;
          if (!touches(matchFrom, matchTo)) {
            decos.push(hiddenDeco.range(matchFrom, matchTo));
            atomics.push(hiddenDeco.range(matchFrom, matchTo));
          } else {
            decos.push(Decoration.mark({ class: "cm-lp-comment" }).range(matchFrom, matchTo));
          }
        }
      }

      // 4. Inline tags `#tag` / `#یادداشت` / `#work/project`
      if (text.includes("#") && !/^\s*#{1,6}\s/.test(text)) {
        INLINE_TAG_RE.lastIndex = 0;
        let m;
        while ((m = INLINE_TAG_RE.exec(text)) !== null) {
          const hashPos = m[0].indexOf("#");
          const matchFrom = line.from + m.index + hashPos;
          const matchTo = matchFrom + 1 + m[1].length;
          if (isSkipped(matchFrom, matchTo)) continue;
          decos.push(Decoration.mark({ class: "cm-lp-tag" }).range(matchFrom, matchTo));
        }
      }

      pos = line.to + 1;
    }
  }

  return {
    decorations: Decoration.set(decos, true),
    atomics: Decoration.set(atomics, true),
  };
}

function createObsidianInlinePlugin(onNavigateWikiLink, onOpenExternal) {
  return ViewPlugin.define(
    (view) => ({
      ...buildObsidianInlineDecorations(view),
      update(update) {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          Object.assign(this, buildObsidianInlineDecorations(update.view));
        }
      },
    }),
    {
      decorations: (v) => v.decorations,
      provide: (plugin) => [
        EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomics ?? Decoration.none),
        EditorView.domEventHandlers({
          mousedown(event) {
            // A plain click edits a link; with ⌘/Ctrl it follows it.
            if (!event.metaKey && !event.ctrlKey) return false;
            const href = event.target
              ?.closest?.(".cm-lp-link[data-href]")
              ?.getAttribute("data-href");
            if (href && onOpenExternal) {
              event.preventDefault();
              onOpenExternal(href);
              return true;
            }
            if (!onNavigateWikiLink) return false;
            const linkEl = event.target?.closest?.(".cm-lp-wikilink[data-wikilink-target]");
            if (!linkEl) return false;
            // Cmd/Ctrl+Click always navigates; plain click navigates if no modifier conflict
            if (event.metaKey || event.ctrlKey) {
              const target = linkEl.getAttribute("data-wikilink-target");
              if (target) {
                event.preventDefault();
                event.stopPropagation();
                onNavigateWikiLink(target, event);
                return true;
              }
            }
            return false;
          },
        }),
      ],
    }
  );
}

export function livePreview(options = {}) {
  return [
    livePreviewField,
    createObsidianInlinePlugin(
      options?.onNavigateWikiLink || null,
      options?.onOpenExternal || null
    ),
    blockStepFilter,
    livePreviewTheme,
    ...widgetSelectionHighlight(),
  ];
}
