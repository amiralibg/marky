import {
  EditorView,
  ViewPlugin,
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
import { EditorState, Prec } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput, foldGutter, foldKeymap } from "@codemirror/language";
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
import { bidiSupport } from "./bidiPlugin";
import { mathSyntax } from "./mathSyntax";
import { codeHighlighting } from "./codeHighlighting";

// One grammar for every editor. A new one per editor is a new language to
// CodeMirror, which then parses the whole note again to change a setting.
const markdownSupport = markdown({
  base: markdownLanguage,
  // `![[image.png]]` — Obsidian's embed syntax, which the base grammar
  // parses as loose text. Live preview needs a node to render against.
  // Maths likewise: see `mathSyntax.js`.
  extensions: [wikiEmbedSyntax, mathSyntax],
});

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
    onOpenExternal = null,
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
      : markdownSupport,
    // Colour in fenced code, wherever its source is showing.
    isHtml ? [] : codeHighlighting(),
    lineSeparator ? EditorState.lineSeparator.of(lineSeparator) : [],

    // Text direction: RTL/LTR per block, mixed-script phrases isolated.
    bidiSupport({ isHtml, textDirection }),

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
        onUpdate(update.state);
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
    extensions.push(livePreview({ onNavigateWikiLink, onOpenExternal, textDirection }));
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
