import {
  EditorView,
  ViewPlugin,
  Decoration,
  Direction,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  dropCursor,
  rectangularSelection,
  highlightSpecialChars,
  drawSelection,
  placeholder,
  tooltips,
} from "@codemirror/view";
import { EditorState, Prec, RangeSet } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  indentOnInput,
  foldGutter,
  foldKeymap,
  syntaxTree,
} from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  startCompletion,
} from "@codemirror/autocomplete";
import { markyTheme, markySyntaxHighlighting, markyHtmlSyntaxHighlighting } from "./theme";
import { livePreview } from "./livePreview";
import { typewriterMode } from "./typewriterMode";
import { buildMarkyKeymaps } from "./keymaps";
import { createWikiLinkAutocomplete } from "./wikiLinkAutocomplete";
import { imagePaste } from "./imagePaste";
import { dropIndicator } from "./dropIndicator";
import { wikiEmbedSyntax } from "./wikiEmbedSyntax";
import {
  LTR_CHAR,
  detectBaseDirection,
  detectExplicitMarkdownLineDirection,
  findIsolateRuns,
} from "../../utils/bidi";

const CODE_SYNTAX_CHAR = /[=<>(){}[\]/\\$@#%^&*+;:|~_-]/;
const CALLOUT_TAG_RE = /^\s*(?:>\s*)+(\[![a-zA-Z0-9_-]+\][+-]?)/;
const TASK_MARKER_RE = /^\s*(?:>\s*)*(?:[-*+]|(?:\d+|[۰-۹]+|[٠-٩]+)[.)])\s+(\[[^\]]\])/;
const FOOTNOTE_REF_RE = /\[\^[a-zA-Z0-9_-]+\]/g;

const rtlLineDeco = Decoration.line({ attributes: { dir: "rtl", class: "cm-rtl-line" } });
const ltrLineDeco = Decoration.line({ attributes: { dir: "ltr", class: "cm-ltr-line" } });

// Isolate marks for runs that go against their line's base direction. The
// `bidiIsolate` spec is what lets CodeMirror map screen coordinates back to
// document positions; the `dir` attribute is what makes the browser actually
// isolate the run (the HTML UA stylesheet applies `unicode-bidi: isolate` to
// any element carrying a `dir` attribute).
const rtlIsolateDeco = Decoration.mark({
  bidiIsolate: Direction.RTL,
  attributes: { dir: "rtl", class: "cm-bidi-isolate" },
});
const ltrIsolateDeco = Decoration.mark({
  bidiIsolate: Direction.LTR,
  attributes: { dir: "ltr", class: "cm-bidi-isolate" },
});

function findFrontmatterEndLine(doc) {
  if (doc.lines < 2) return 0;
  if (doc.line(1).text.trim() !== "---") return 0;
  const limit = Math.min(doc.lines, 200);
  for (let ln = 2; ln <= limit; ln++) {
    const trimmed = doc.line(ln).text.trim();
    if (trimmed === "---" || trimmed === "...") return ln;
  }
  return 0;
}

/**
 * Collect syntax context across the visible span:
 * - `ltrRanges`: fenced/indented code, HTML blocks, frontmatter, and `$$...$$`
 *   display math blocks so source code never flips RTL.
 * - `tableDirections`: pipe-table base directions so header, delimiter, and body
 *   rows share one coherent alignment.
 * - `blockquoteDirections`: blockquote/callout base directions so bare `>` lines
 *   and nested items stay aligned with their enclosing callout/quote.
 * - `inlineCodeByLine`: single-line `InlineCode` nodes so code spans act as
 *   atomic LTR isolates instead of getting split around Persian string literals
 *   or closing brackets.
 * - `horizontalRuleLines`: `---`/`***`/`___` lines that should not inherit RTL.
 */
function collectSyntaxBidiContext(state, from, to, textDirection = "auto") {
  const doc = state.doc;
  const ltrRanges = [];
  const tableDirections = [];
  const blockquoteDirections = [];
  const inlineCodeByLine = new Map();
  const horizontalRuleLines = new Set();

  const fmEnd = findFrontmatterEndLine(doc);
  if (fmEnd > 0) {
    ltrRanges.push({ fromLine: 1, toLine: fmEnd });
  }

  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      if (node.name === "FencedCode" || node.name === "CodeBlock" || node.name === "HTMLBlock") {
        ltrRanges.push({
          fromLine: doc.lineAt(node.from).number,
          toLine: doc.lineAt(node.to).number,
        });
        return false;
      }
      if (node.name === "HorizontalRule") {
        horizontalRuleLines.add(doc.lineAt(node.from).number);
        return false;
      }
      if (node.name === "Table") {
        const fromLine = doc.lineAt(node.from).number;
        const toLine = doc.lineAt(node.to).number;
        const dir =
          textDirection === "rtl" || textDirection === "ltr"
            ? textDirection
            : detectBaseDirection(doc.sliceString(node.from, Math.min(node.to, node.from + 2000)));
        tableDirections.push({ fromLine, toLine, dir });
        // Still descend into table cells to find InlineCode spans inside raw tables.
        return;
      }
      if (node.name === "Blockquote") {
        const fromLine = doc.lineAt(node.from).number;
        const toLine = doc.lineAt(node.to).number;
        let dir;
        if (textDirection === "rtl" || textDirection === "ltr") {
          dir = textDirection;
        } else {
          const sample = doc
            .sliceString(node.from, Math.min(node.to, node.from + 2000))
            .replace(/^\s*(?:>\s*)+\[![^\]]+\][+-]?/m, "");
          dir = detectBaseDirection(sample);
        }
        blockquoteDirections.push({ fromLine, toLine, dir });
        return;
      }
      if (node.name === "InlineCode") {
        const startLine = doc.lineAt(node.from);
        const endLine = doc.lineAt(node.to);
        if (startLine.number === endLine.number) {
          const raw = doc.sliceString(node.from, node.to);
          const inner = raw.replace(/^`+|`+$/g, "");
          const forceLtr = LTR_CHAR.test(inner) || CODE_SYNTAX_CHAR.test(inner);
          let list = inlineCodeByLine.get(startLine.number);
          if (!list) {
            list = [];
            inlineCodeByLine.set(startLine.number, list);
          }
          list.push({
            start: node.from - startLine.from,
            end: node.to - startLine.from,
            forceLtr,
          });
        }
        return false;
      }
    },
  });

  // Track `$$` display math fences over visible lines (lightweight scan).
  const startLn = Math.max(1, doc.lineAt(from).number - 50);
  const endLn = Math.min(doc.lines, doc.lineAt(to).number + 1);
  let mathStart = -1;
  for (let ln = startLn; ln <= endLn; ln++) {
    const trimmed = doc.line(ln).text.trim();
    if (trimmed === "$$") {
      if (mathStart === -1) {
        mathStart = ln;
      } else {
        ltrRanges.push({ fromLine: mathStart, toLine: ln });
        mathStart = -1;
      }
    } else if (/^\$\$.+\$\$$/.test(trimmed)) {
      ltrRanges.push({ fromLine: ln, toLine: ln });
    }
  }
  if (mathStart !== -1) {
    ltrRanges.push({ fromLine: mathStart, toLine: endLn });
  }

  return {
    ltrRanges,
    tableDirections,
    blockquoteDirections,
    inlineCodeByLine,
    horizontalRuleLines,
  };
}

function isLineInRanges(lineNumber, ranges) {
  for (let i = 0; i < ranges.length; i++) {
    if (lineNumber >= ranges[i].fromLine && lineNumber <= ranges[i].toLine) return true;
  }
  return false;
}

function directionForLineIn(lineNumber, dirRanges) {
  for (let i = 0; i < dirRanges.length; i++) {
    if (lineNumber >= dirRanges[i].fromLine && lineNumber <= dirRanges[i].toLine) {
      return dirRanges[i].dir;
    }
  }
  return null;
}

/**
 * Resolve direction for a neutral-only line (empty line, bare `>`, `- `,
 * `- [ ] `, `## `) by inheriting from an enclosing blockquote or the nearest
 * preceding prose line, so pressing Enter in a Farsi note keeps the caret on
 * the right edge instead of jumping left and snapping back on the first letter.
 */
function inferInheritedDirection(doc, lineNumber, context) {
  const quoteDir = directionForLineIn(lineNumber, context.blockquoteDirections);
  if (quoteDir) return quoteDir;
  const minLine = Math.max(1, lineNumber - 8);
  for (let ln = lineNumber - 1; ln >= minLine; ln--) {
    if (isLineInRanges(ln, context.ltrRanges) || context.horizontalRuleLines.has(ln)) {
      break;
    }
    const tableDir = directionForLineIn(ln, context.tableDirections);
    if (tableDir) return tableDir;
    const explicit = detectExplicitMarkdownLineDirection(doc.line(ln).text);
    if (explicit) return explicit;
  }
  return "ltr";
}

function collectLineIsolates(lineText, isRTL, codeSpans) {
  const spans = [];

  if (isRTL) {
    const fixed = [];
    if (codeSpans) {
      for (let i = 0; i < codeSpans.length; i++) {
        fixed.push({
          start: codeSpans[i].start,
          end: codeSpans[i].end,
          isolate: codeSpans[i].forceLtr,
        });
      }
    }

    const overlapsFixed = (s, e) => {
      for (let i = 0; i < fixed.length; i++) {
        if (s < fixed[i].end && e > fixed[i].start) return true;
      }
      return false;
    };

    // Keep `[!NOTE]`, `[!tip]+`, etc. intact as LTR tokens on RTL callout lines.
    const calloutMatch = CALLOUT_TAG_RE.exec(lineText);
    if (calloutMatch) {
      const s = calloutMatch[0].length - calloutMatch[1].length;
      const e = calloutMatch[0].length;
      if (!overlapsFixed(s, e)) fixed.push({ start: s, end: e, isolate: true });
    }

    // Keep `[x]`, `[-]`, `[/]`, etc. intact as LTR tokens on RTL task lines.
    const taskMatch = TASK_MARKER_RE.exec(lineText);
    if (taskMatch && taskMatch[1] !== "[ ]") {
      const s = taskMatch[0].length - taskMatch[1].length;
      const e = taskMatch[0].length;
      if (!overlapsFixed(s, e)) fixed.push({ start: s, end: e, isolate: true });
    }

    // Keep footnote definitions and references `[^fn1]` intact as LTR tokens.
    if (lineText.includes("[^")) {
      FOOTNOTE_REF_RE.lastIndex = 0;
      let m;
      while ((m = FOOTNOTE_REF_RE.exec(lineText)) !== null) {
        const s = m.index;
        const e = s + m[0].length;
        if (!overlapsFixed(s, e)) fixed.push({ start: s, end: e, isolate: true });
      }
    }

    fixed.sort((a, b) => a.start - b.start);

    // Run `findIsolateRuns` on every uncovered gap between fixed syntax spans.
    let cursor = 0;
    for (let i = 0; i < fixed.length; i++) {
      const f = fixed[i];
      if (f.start > cursor) {
        const slice = lineText.slice(cursor, f.start);
        for (const run of findIsolateRuns(slice, "rtl")) {
          spans.push({ start: cursor + run.start, end: cursor + run.end });
        }
      }
      if (f.isolate && f.end > f.start) {
        spans.push({ start: f.start, end: f.end });
      }
      if (f.end > cursor) cursor = f.end;
    }
    if (cursor < lineText.length) {
      const slice = lineText.slice(cursor);
      for (const run of findIsolateRuns(slice, "rtl")) {
        spans.push({ start: cursor + run.start, end: cursor + run.end });
      }
    }
    return spans;
  }

  // On LTR lines, skip InlineCode spans so inline code stays untouched LTR
  // (matching Read mode), and isolate RTL runs in prose gaps.
  if (!codeSpans || codeSpans.length === 0) {
    return findIsolateRuns(lineText, "ltr");
  }
  const sortedCode = codeSpans.slice().sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (let i = 0; i < sortedCode.length; i++) {
    const c = sortedCode[i];
    if (c.start > cursor) {
      const slice = lineText.slice(cursor, c.start);
      for (const run of findIsolateRuns(slice, "ltr")) {
        spans.push({ start: cursor + run.start, end: cursor + run.end });
      }
    }
    if (c.end > cursor) cursor = c.end;
  }
  if (cursor < lineText.length) {
    const slice = lineText.slice(cursor);
    for (const run of findIsolateRuns(slice, "ltr")) {
      spans.push({ start: cursor + run.start, end: cursor + run.end });
    }
  }
  return spans;
}

function visibleRangesSignature(ranges) {
  let sig = "";
  for (let i = 0; i < ranges.length; i++) {
    sig += `${ranges[i].from}:${ranges[i].to};`;
  }
  return sig;
}

function buildDecorations(view, { isHtml = false, textDirection = "auto" } = {}) {
  const lineDecos = [];
  const isolateDecos = [];
  const doc = view.state.doc;
  const visible = view.visibleRanges;

  if (!visible.length) {
    return {
      decorations: Decoration.none,
      isolates: RangeSet.empty,
    };
  }

  // Compute syntax context once across the full visible span.
  const spanFrom = visible[0].from;
  const spanTo = visible[visible.length - 1].to;
  const context = isHtml
    ? null
    : collectSyntaxBidiContext(view.state, spanFrom, spanTo, textDirection);

  // Deduplicate by line number: Live Preview's `Decoration.replace` (hidden
  // link URLs, wikilink brackets, inline code backticks) splits a single line
  // across multiple `visibleRanges`. Without deduplicating, the same line gets
  // processed twice and pushes out-of-order ranges into `RangeSet.of`.
  let lastLineNumber = -1;

  for (let r = 0; r < visible.length; r++) {
    const { from, to } = visible[r];
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      if (line.number <= lastLineNumber) {
        pos = line.to + 1;
        continue;
      }
      lastLineNumber = line.number;

      // HTML source, code blocks, YAML frontmatter, and math stay strictly LTR.
      if (isHtml || (context && isLineInRanges(line.number, context.ltrRanges))) {
        lineDecos.push(ltrLineDeco.range(line.from));
        pos = line.to + 1;
        continue;
      }

      const tableDir = context ? directionForLineIn(line.number, context.tableDirections) : null;
      let isRTL;
      if (tableDir) {
        isRTL = tableDir === "rtl";
      } else if (textDirection === "rtl") {
        isRTL = true;
      } else if (textDirection === "ltr") {
        isRTL = false;
      } else if (context && context.horizontalRuleLines.has(line.number)) {
        isRTL = false;
      } else {
        const explicit = detectExplicitMarkdownLineDirection(line.text);
        if (explicit !== null) {
          isRTL = explicit === "rtl";
        } else {
          isRTL = context ? inferInheritedDirection(doc, line.number, context) === "rtl" : false;
        }
      }

      if (isRTL) {
        lineDecos.push(rtlLineDeco.range(line.from));
      } else if (textDirection === "ltr") {
        lineDecos.push(ltrLineDeco.range(line.from));
      }

      if (line.length) {
        const deco = isRTL ? ltrIsolateDeco : rtlIsolateDeco;
        const codeSpans = context?.inlineCodeByLine.get(line.number) || null;
        for (const run of collectLineIsolates(line.text, isRTL, codeSpans)) {
          if (run.end > run.start) {
            isolateDecos.push(deco.range(line.from + run.start, line.from + run.end));
          }
        }
      }
      pos = line.to + 1;
    }
  }

  return {
    // Isolates are mark decorations and line decorations sit at line starts, so
    // the combined set needs sorting.
    decorations: Decoration.set([...lineDecos, ...isolateDecos], true),
    isolates: RangeSet.of(isolateDecos, true),
  };
}

/**
 * ViewPlugin that applies syntax-aware per-line RTL/LTR direction and wraps
 * opposite-direction runs inside each line in bidi isolates so mixed
 * English/Persian lines keep the order they were typed in, while keeping code,
 * frontmatter, math, and HTML source strictly LTR.
 */
function createBidiPlugin({ isHtml = false, textDirection = "auto" } = {}) {
  return ViewPlugin.define(
    (view) => ({
      ...buildDecorations(view, { isHtml, textDirection }),
      visSig: visibleRangesSignature(view.visibleRanges),
      update(update) {
        const nextVisSig = visibleRangesSignature(update.view.visibleRanges);
        if (
          update.docChanged ||
          update.viewportChanged ||
          nextVisSig !== this.visSig ||
          syntaxTree(update.startState) !== syntaxTree(update.state)
        ) {
          Object.assign(this, buildDecorations(update.view, { isHtml, textDirection }));
          this.visSig = nextVisSig;
        }
      },
    }),
    {
      decorations: (v) => v.decorations,
      provide: (plugin) =>
        EditorView.bidiIsolatedRanges.of(
          (view) => view.plugin(plugin)?.isolates ?? Decoration.none
        ),
    }
  );
}

export function createExtensions(options = {}) {
  const {
    readOnly = false,
    placeholderText = "",
    onUpdate = () => {},
    onVimModeChange = () => {},
    enableLineNumbers = true,
    enableSearch = true,
    editorSearchKeymap = null,
    enableAutocomplete = false,
    enableWikiLinkAutocomplete = true,
    enableVimMode = false,
    enableTypewriterMode = false,
    enableLivePreview = false,
    formattingKeymaps = {},
    getNotes = () => [],
    getTags = () => [],
    saveImage = null,
    onImageError = null,
    // "markdown" (notes) or "html" (an HTML document's Source view). HTML
    // gets the HTML grammar and none of the markdown machinery: no live
    // preview, wiki links, slash commands, table editing, image paste or
    // markdown formatting keys.
    language = "markdown",
    // "\r\n" keeps a CRLF file's line endings through an edit; CodeMirror
    // otherwise splits on any break and joins with "\n".
    lineSeparator = null,
    // Global or per-note base direction: "auto" | "ltr" | "rtl"
    textDirection = "auto",
    // Optional pre-loaded dynamic modules (lazy-loaded on demand to keep startup fast)
    htmlLangExtension = null,
    vimExtension = null,
    vimBlockStepSyncExtension = null,
    getVimCM = null,
    onNavigateWikiLink = null,
  } = options;
  const isHtml = language === "html";

  const filteredSearchKeymap = searchKeymap.filter((binding) => binding.key !== "Mod-f");
  let lastVimMode = null;
  let lastVimKeyBuffer = null;

  const extensions = [
    // Theme and highlighting
    markyTheme,
    markySyntaxHighlighting,

    // Language support
    isHtml
      ? [htmlLangExtension ? htmlLangExtension : [], markyHtmlSyntaxHighlighting]
      : markdown({
          base: markdownLanguage,
          codeLanguages: [], // Can add language support for code blocks later
          // `![[image.png]]` — Obsidian's embed syntax, which the base grammar
          // parses as loose text. Live preview needs a node to render against.
          extensions: [wikiEmbedSyntax],
        }),
    lineSeparator ? EditorState.lineSeparator.of(lineSeparator) : [],

    // BiDi support - syntax-aware RTL/LTR per line, isolate mixed-script runs
    EditorView.perLineTextDirection.of(true),
    createBidiPlugin({ isHtml, textDirection }),

    // Soft-wrap long lines (no horizontal scroll / cut-off text) — Notion-style.
    EditorView.lineWrapping,

    // Render tooltips (wiki-link + slash-command completions) into <body>
    // rather than into `.cm-editor`. The editor sits inside `EditorScrollFade`,
    // whose `mask-image` clips its descendants and neutralises their
    // `backdrop-filter` — a tooltip opened near the top or bottom of the
    // viewport would fade out along with the text behind it.
    tooltips({ parent: document.body }),

    // Visual enhancements
    highlightSpecialChars(),
    drawSelection(),
    dropCursor(),
    rectangularSelection(),
    highlightSelectionMatches(), // Highlight other instances of selected text

    // Toggle .cm-has-selection class so active line bg hides when selecting
    ViewPlugin.define((view) => {
      const sync = (state) => {
        const has = state.selection.ranges.some((r) => !r.empty);
        view.dom.classList.toggle("cm-has-selection", has);
      };
      sync(view.state);
      return {
        update(update) {
          if (update.selectionSet || update.docChanged) {
            sync(update.state);
          }
        },
      };
    }),

    // Editing features
    history(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),

    // Open the "/" slash-command menu as soon as "/" is typed at line start.
    // autocompletion's activateOnTyping only fires on word characters, so "/"
    // needs an explicit trigger.
    EditorView.updateListener.of((update) => {
      if (!update.docChanged || isHtml) return;
      let typedSlash = false;
      update.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
        if (inserted.length === 1 && inserted.sliceString(0) === "/") typedSlash = true;
      });
      if (!typedSlash) return;
      const view = update.view;
      const pos = view.state.selection.main.head;
      const line = view.state.doc.lineAt(pos);
      if (/^\s*\/$/.test(view.state.sliceDoc(line.from, pos))) {
        // Defer: can't dispatch during an update.
        Promise.resolve().then(() => startCompletion(view));
      }
    }),

    // Update listener for React state sync
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        onUpdate(update.state.doc.toString());
      }

      // Track vim mode changes (deduplicated to avoid re-renders on every event)
      if (enableVimMode && getVimCM && update.view) {
        try {
          const cm = getVimCM(update.view);
          if (cm) {
            const mode = cm.state.vim?.mode || "normal";
            const keyBuffer = cm.state.vim?.inputState?.keyBuffer || "";
            if (mode !== lastVimMode || keyBuffer !== lastVimKeyBuffer) {
              lastVimMode = mode;
              lastVimKeyBuffer = keyBuffer;
              onVimModeChange({ mode, keyBuffer });
            }
          }
        } catch (e) {
          // Vim not initialized yet
        }
      }
    }),
  ];

  // Optional features
  // Line numbers, fold arrows and the active-line highlight are the "code IDE"
  // chrome — grouped so the clean Notion look (default) omits them together.
  if (enableLineNumbers) {
    extensions.push(
      lineNumbers(),
      highlightActiveLineGutter(),
      foldGutter(),
      highlightActiveLine()
    );
  }

  // Live Preview — Obsidian-style inline rendering. Decoration layer only, so
  // it composes with vim, RTL, autocomplete etc. Pushed before keymaps.
  if (enableLivePreview && !isHtml) {
    extensions.push(livePreview({ onNavigateWikiLink, textDirection }));
  }

  if (readOnly) {
    extensions.push(EditorState.readOnly.of(true));
  }

  if (placeholderText) {
    extensions.push(placeholder(placeholderText));
  }

  if (enableAutocomplete) {
    extensions.push(autocompletion());
  }

  // Pasting or dropping an image writes it into the vault and links it.
  // Registered before the keymaps because it is a DOM handler, not a binding.
  if (saveImage && !isHtml) {
    extensions.push(imagePaste({ saveImage, onError: onImageError }));
    // The caret that shows where a file dragged in from the OS will land. Its
    // position comes from Tauri's drag stream, not the DOM — see
    // hooks/useExternalImageDrop.js.
    extensions.push(dropIndicator());
  }

  // Wiki link autocomplete for [[note]] syntax
  if (enableWikiLinkAutocomplete && !isHtml) {
    extensions.push(createWikiLinkAutocomplete(getNotes, getTags));
  }

  // Vim mode (lazy-loaded only when enabled).
  if (enableVimMode && vimExtension) {
    extensions.push(vimExtension);
    // Only Live Preview rewrites a motion's landing place, so only it can leave
    // vim's visual selection stale.
    if (enableLivePreview && !isHtml && vimBlockStepSyncExtension) {
      extensions.push(vimBlockStepSyncExtension);
    }
  }

  // Typewriter mode
  if (enableTypewriterMode) {
    extensions.push(...typewriterMode());
  }

  // Keymaps (order matters - later overrides earlier)
  extensions.push(
    // Custom keymaps highest priority. The formatting keys write markdown, so
    // an HTML document keeps only Tab and the search key.
    Prec.high(keymap.of(buildMarkyKeymaps(editorSearchKeymap, isHtml ? {} : formattingKeymaps))),
    keymap.of(closeBracketsKeymap),
    keymap.of(foldKeymap),
    keymap.of(historyKeymap),
    keymap.of(defaultKeymap),
    keymap.of([indentWithTab])
  );

  if (enableSearch) {
    extensions.push(keymap.of(filteredSearchKeymap));
  }

  return extensions;
}
