import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

// Syntax highlight palettes keyed by theme type.
// Each palette defines colors for the main token categories.
export const SYNTAX_PALETTES = {
  dark: {
    emphasis: "#d4d4d4",
    strong: "#d4d4d4",
    monospace: "#ce9178",
    quote: "#858585",
    list: "#d4d4d4",
    meta: "#858585",
    keyword: "#569cd6",
    string: "#ce9178",
    comment: "#858585",
  },
  light: {
    emphasis: "#374151",
    strong: "#374151",
    monospace: "#b45309",
    quote: "#6b7280",
    list: "#374151",
    meta: "#9ca3af",
    keyword: "#1d4ed8",
    string: "#b45309",
    comment: "#9ca3af",
  },
  "gruvbox-dark": {
    emphasis: "#ebdbb2",
    strong: "#ebdbb2",
    monospace: "#d65d0e",
    quote: "#928374",
    list: "#ebdbb2",
    meta: "#928374",
    keyword: "#458588",
    string: "#d65d0e",
    comment: "#928374",
  },
  "gruvbox-light": {
    emphasis: "#3c3836",
    strong: "#3c3836",
    monospace: "#af3a03",
    quote: "#7c6f64",
    list: "#3c3836",
    meta: "#7c6f64",
    keyword: "#076678",
    string: "#af3a03",
    comment: "#7c6f64",
  },
};

// Returns a syntaxHighlighting extension built from the given palette.
// Token colors read the `--marky-syntax-*` CSS variables that `applyTheme`
// keeps in sync with the active theme, so one extension instance serves every
// theme and light/dark switches restyle the text without rebuilding the editor.
const syntaxColor = (key) => {
  const fallback = SYNTAX_PALETTES.dark[key];
  return `var(--marky-syntax-${key}, ${fallback})`;
};
export const buildSyntaxHighlighting = (accentColor = "var(--color-accent)") => {
  return syntaxHighlighting(
    HighlightStyle.define([
      { tag: t.heading, color: "var(--color-text-primary)", fontWeight: "bold" },
      { tag: t.emphasis, fontStyle: "italic", color: syntaxColor("emphasis") },
      { tag: t.strong, fontWeight: "bold", color: syntaxColor("strong") },
      { tag: t.link, color: accentColor, textDecoration: "underline" },
      { tag: t.url, color: accentColor },
      { tag: t.monospace, color: syntaxColor("monospace") },
      { tag: t.quote, color: syntaxColor("quote") },
      { tag: t.special(t.string), color: syntaxColor("string") },
      { tag: t.list, color: syntaxColor("list") },
      { tag: t.meta, color: syntaxColor("meta") },
      { tag: t.keyword, color: syntaxColor("keyword") },
      { tag: t.string, color: syntaxColor("string") },
      { tag: t.comment, color: syntaxColor("comment"), fontStyle: "italic" },
    ])
  );
};

// HTML source: tags, attributes and values in the same palette roles the
// markdown highlighting uses (keyword, meta, string, comment), so an HTML
// document's Source view reads as part of the same editor.
export const markyHtmlSyntaxHighlighting = syntaxHighlighting(
  HighlightStyle.define([
    { tag: t.tagName, color: syntaxColor("keyword") },
    { tag: t.angleBracket, color: syntaxColor("meta") },
    { tag: t.attributeName, color: syntaxColor("emphasis") },
    { tag: t.attributeValue, color: syntaxColor("string") },
    { tag: t.documentMeta, color: syntaxColor("meta") },
    { tag: t.processingInstruction, color: syntaxColor("meta") },
    { tag: t.character, color: syntaxColor("string") },
    { tag: t.comment, color: syntaxColor("comment"), fontStyle: "italic" },
  ])
);

// Theme using Marky's CSS variables for dynamic theme support
export const markyTheme = EditorView.theme(
  {
    "&": {
      // Same surface as the preview so the split reads as one calm document.
      backgroundColor: "var(--color-bg-editor)",
      color: "var(--color-text-primary)",
      height: "100%",
      // CodeMirror measures in px so character metrics stay on whole pixels;
      // --marky-font-scale is how it follows the app-wide text size, which the
      // rest of the UI gets for free from the root font size.
      // --marky-editor-font-scale is the editor-only adjustment on top (see
      // applyEditorFontScale), so notes can be sized independently of the UI.
      fontSize: "calc(13.5px * var(--marky-editor-font-scale, 1) * var(--marky-font-scale, 1))",
      fontFamily: "var(--font-family-mono)",
    },
    // CodeMirror's base theme rings the focused editor with `1px dotted
    // #212121`. On this dark surface only the bottom edge reads — and in
    // auto-height mode that edge sits wherever the content ends plus the 40vh
    // tail, so an empty note drew a stray rule across the middle of the page.
    // The caret already says where focus is.
    "&.cm-focused": {
      outline: "none",
    },
    ".cm-content": {
      caretColor: "var(--color-accent)",
      // The 40vh tail is deliberate: it lets the last line of a note scroll up
      // to the middle of the window instead of sticking to the bottom edge, so
      // you're never typing at the rim of the screen.
      //
      // The side gutter is a variable so Live mode can widen it for the hanging
      // heading hashes (see `liveGutterTheme` in livePreview.js). It has to be a
      // variable rather than an override: this rule comes from
      // `EditorView.theme`, which outranks anything the live-preview extension
      // can declare, so a plain `.cm-content { padding-inline }` there loses.
      // The top pad is a variable for the same reason: Live mode raises it to
      // Read mode's head room.
      padding: "var(--marky-editor-top, 2rem) var(--marky-editor-gutter, 2.25rem) 40vh",
      // Variables for the same reason as the gutter: Live mode sets prose at
      // the Read sheet's size and rhythm, so the two modes never reflow.
      fontSize: "var(--marky-content-font-size, inherit)",
      lineHeight: "var(--marky-content-line-height, 1.9)",
      // `.cm-content` is a flex item of `.cm-scroller`, so it starts at
      // `min-width: auto` — it refuses to shrink below its own min-content
      // width. Ordinary lines make that harmless, because line wrapping brings
      // `overflow-wrap: anywhere` and their min-content is one character.
      //
      // Live mode's rendered blocks are the exception. `.markdown-preview`
      // deliberately resets `overflow-wrap`/`word-break` back to `normal` (see
      // the comment on that rule in MarkdownPreview.css — `anywhere` was
      // collapsing table columns), so a fenced block's min-content becomes its
      // longest unbreakable line, clamped by that rule's `max-width:
      // var(--editor-measure)`. The `pre` inside still scrolls on its own, but
      // the whole editor was scrolling with it: whenever the editor pane was
      // narrower than the configured measure, `.cm-content` held itself at the
      // measure and the difference became horizontal scroll across the note.
      //
      // Zero lets it shrink to the scroller. `flex-grow: 2` still fills.
      minWidth: 0,
    },
    ".cm-rtl-line": {
      textAlign: "right",
      // Persian letters stack dots and marks above and below the line, and need
      // more room between lines than Latin does. Read mode does the same.
      lineHeight: "var(--marky-rtl-line-height, inherit)",
      letterSpacing: "0 !important",
    },
    ".cm-ltr-line": {
      textAlign: "left",
      direction: "ltr",
    },
    // Runs that go against their line's base direction. The `dir` attribute
    // already triggers isolation via the UA stylesheet; this makes it explicit
    // and immune to a resetting `unicode-bidi` rule further up the cascade.
    ".cm-bidi-isolate": {
      unicodeBidi: "isolate",
    },
    "&.cm-focused .cm-cursor, .cm-cursor, &.cm-focused .cm-dropCursor, .cm-dropCursor": {
      borderInlineStartColor: "var(--color-accent)",
      borderInlineStartWidth: "2px",
    },
    // Selection backgrounds - softer, calmer accent wash
    ".cm-selectionBackground": {
      backgroundColor: "color-mix(in srgb, var(--color-accent) 22%, transparent) !important",
      color: "var(--color-text-primary) !important",
    },
    "&.cm-focused .cm-selectionBackground": {
      backgroundColor: "color-mix(in srgb, var(--color-accent) 28%, transparent) !important",
      color: "var(--color-text-primary) !important",
    },
    // Override browser default selection. Plain rgba only — see the note on
    // --color-accent-selection in settingsStore.
    "& ::selection": {
      backgroundColor: "var(--color-accent-selection, rgba(109, 92, 224, 0.3)) !important",
      color: "var(--color-text-primary) !important",
    },
    // Live-preview rendered blocks (tables, code fences) are non-editable
    // widget DOM. drawSelection() forces every native ::selection inside the
    // editor to `transparent !important` so its own overlay is the only
    // highlight on editable lines — but that overlay never covers widget DOM,
    // so selecting across a rendered table or code block highlighted nothing.
    // Re-enable the accent wash there specifically; higher specificity than
    // the base theme's rule, so it wins regardless of style order.
    ".cm-lp-render ::selection, .cm-lp-render::selection, .cm-lp-inline-render ::selection, .cm-lp-inline-render::selection":
      {
        backgroundColor: "var(--color-accent-selection, rgba(109, 92, 224, 0.3)) !important",
        color: "var(--color-text-primary) !important",
      },
    ".cm-gutters": {
      backgroundColor: "var(--color-bg-editor)",
      color: "var(--color-text-muted)",
      border: "none",
      paddingInlineEnd: "0.125rem",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--color-item-hover)",
    },
    // Hide active line gutter highlight when there's a selection
    "&.cm-has-selection .cm-activeLineGutter": {
      backgroundColor: "transparent",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      paddingBlock: "0",
      paddingInlineStart: "0.75rem",
      paddingInlineEnd: "0.5rem",
      fontSize: "13px",
      color: "var(--color-text-muted)",
      opacity: "0.55",
    },
    ".cm-foldGutter .cm-gutterElement": {
      width: "0.75rem",
      paddingInline: "0",
      textAlign: "center",
    },
    // Active line background - visible when no selection exists
    ".cm-activeLine": {
      backgroundColor: "var(--color-item-hover)",
    },
    // Hide active line background when there's a selection so selection is visible
    "&.cm-has-selection .cm-activeLine": {
      backgroundColor: "transparent !important",
    },
    ".cm-searchMatch": {
      backgroundColor: "rgba(251, 191, 36, 0.3)",
      outline: "1px solid rgba(251, 191, 36, 0.5)",
    },
    ".cm-searchMatch-selected": {
      backgroundColor: "rgba(251, 191, 36, 0.5)",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "rgba(251, 191, 36, 0.6)",
    },
    ".cm-matchingBracket": {
      backgroundColor: "color-mix(in srgb, var(--color-accent) 20%, transparent)",
      outline: "1px solid var(--color-accent)",
    },
    ".cm-nonmatchingBracket": {
      backgroundColor: "rgba(239, 68, 68, 0.2)",
      outline: "1px solid rgba(239, 68, 68, 0.5)",
    },
    ".cm-placeholder": {
      color: "var(--color-text-muted)",
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "var(--color-overlay-light)",
      border: "1px solid var(--color-border)",
      color: "var(--color-text-primary)",
      padding: "0 0.5em",
      borderRadius: "6px",
    },
    // ── Autocomplete / slash-command / wiki-link menus ──────────────
    // Frosted like every surface that floats above the sheet (`.glass-panel`
    // in index.css): the raised colour at 70% blurred behind, the pop shadow
    // carrying the hairline, radius 14. UI sans, mono syntax hints.
    ".cm-tooltip": {
      backgroundColor: "var(--color-frost)",
      backdropFilter: "blur(24px) saturate(1.6)",
      WebkitBackdropFilter: "blur(24px) saturate(1.6)",
      border: "none",
      borderRadius: "14px",
      color: "var(--color-text-primary)",
      fontFamily: "var(--font-family-sans)",
      boxShadow: "var(--pop-shadow)",
      overflow: "hidden",
    },
    ".cm-tooltip.cm-tooltip-autocomplete": {
      padding: "6px",
    },
    ".cm-tooltip-autocomplete > ul": {
      maxHeight: "18rem",
      fontFamily: "var(--font-family-sans)",
    },
    ".cm-tooltip-autocomplete > ul > li": {
      display: "flex",
      alignItems: "center",
      gap: "10px",
      minHeight: "auto",
      padding: "7px 10px",
      borderRadius: "8px",
      margin: "1px 0",
      fontSize: "13px",
      lineHeight: "1.3",
      color: "var(--color-text-primary)",
      cursor: "pointer",
    },
    ".cm-tooltip-autocomplete > ul > li:hover": {
      backgroundColor: "var(--color-item-hover)",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "var(--color-item-hover)",
      color: "var(--color-text-primary)",
      fontWeight: "500",
    },
    // Drop CodeMirror's built-in completion type icons (the "abc"/key glyphs).
    ".cm-completionIcon": {
      display: "none",
    },
    ".cm-completionLabel": {
      fontFamily: "var(--font-family-sans)",
    },
    ".cm-completionMatchedText": {
      color: "var(--color-accent)",
      textDecoration: "none",
      fontWeight: "700",
    },
    // The right-aligned hint (markdown syntax for blocks, "Note"/"Tag" for links).
    ".cm-completionDetail": {
      marginInlineStart: "auto",
      paddingInlineStart: "14px",
      fontFamily: "var(--font-family-mono)",
      fontSize: "11px",
      fontStyle: "normal",
      color: "var(--color-text-muted)",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail": {
      color: "color-mix(in srgb, var(--color-accent) 65%, var(--color-text-muted))",
    },
    // ── "/" block menu — richer rows: icon tile + name + description + hint ──
    ".cm-tooltip-autocomplete > ul > li.cm-slash-option": {
      gap: "11px",
      padding: "6px 9px",
      margin: "1px 0",
      borderRadius: "8px",
    },
    ".cm-slash-tile": {
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      width: "28px",
      height: "28px",
      flexShrink: 0,
      borderRadius: "8px",
      backgroundColor: "var(--color-item-hover)",
      color: "var(--color-text-secondary)",
      transition: "background-color 0.12s ease, color 0.12s ease",
    },
    // The selected row's icon takes the accent tint, not a filled tile: a
    // view gets one filled accent at most, and a menu row isn't it.
    ".cm-tooltip-autocomplete > ul > li[aria-selected] .cm-slash-tile": {
      backgroundColor: "var(--color-accent-dim)",
      color: "var(--color-accent)",
    },
    "li.cm-slash-option .cm-completionLabel": {
      fontWeight: "500",
      fontSize: "13.5px",
      flexShrink: 0,
    },
    ".cm-slash-desc": {
      flex: "1 1 auto",
      minWidth: 0,
      marginInlineStart: "2px",
      fontSize: "11.5px",
      color: "var(--color-text-muted)",
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
    },
    "li[aria-selected] .cm-slash-desc": {
      color: "color-mix(in srgb, var(--color-accent) 55%, var(--color-text-muted))",
    },
    // The syntax hint becomes a small mono badge on block rows.
    "li.cm-slash-option .cm-completionDetail": {
      flexShrink: 0,
      marginInlineStart: "0",
      paddingInline: "6px",
      paddingBlock: "1px",
      borderRadius: "6px",
      backgroundColor: "var(--color-item-hover)",
      color: "var(--color-text-muted)",
      fontSize: "11px",
    },
    "li[aria-selected].cm-slash-option .cm-completionDetail": {
      backgroundColor: "transparent",
      borderColor: "color-mix(in srgb, var(--color-accent) 30%, transparent)",
      color: "color-mix(in srgb, var(--color-accent) 70%, var(--color-text-muted))",
    },

    // Side info panel (e.g. a note's path on wiki-link completion).
    ".cm-completionInfo": {
      backgroundColor: "var(--color-frost)",
      backdropFilter: "blur(24px) saturate(1.6)",
      WebkitBackdropFilter: "blur(24px) saturate(1.6)",
      border: "none",
      borderRadius: "14px",
      padding: "8px 12px",
      marginInline: "6px",
      fontFamily: "var(--font-family-sans)",
      fontSize: "12px",
      lineHeight: "1.5",
      color: "var(--color-text-secondary)",
      boxShadow: "var(--pop-shadow)",
      maxWidth: "260px",
    },

    // Search panel styling for CodeMirror's built-in find/replace UI
    ".cm-panels-top, .cm-panels-bottom": {
      padding: "0.75rem",
      border: "none",
      background: "transparent",
    },
    ".cm-panel.cm-search": {
      width: "min(760px, calc(100% - 1rem))",
      margin: "0 auto",
      padding: "16px",
    },
    ".cm-search": {
      position: "relative",
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "0.625rem",
      "--search-accent": "var(--color-accent)",
      "--search-accent-hover": "var(--color-accent-hover)",
      backgroundColor: "var(--color-frost)",
      backdropFilter: "blur(24px) saturate(1.6)",
      WebkitBackdropFilter: "blur(24px) saturate(1.6)",
      border: "none",
      borderRadius: "14px",
      paddingBlock: "3.75rem 1rem",
      paddingInline: "0.875rem 5.5rem",
      boxShadow: "var(--pop-shadow)",
    },
    ".cm-search br": {
      flexBasis: "100%",
      height: 0,
      content: '""',
    },
    '.cm-search input:not([type="checkbox"])': {
      appearance: "none",
      WebkitAppearance: "none",
      height: "2.5rem",
      backgroundColor: "var(--color-overlay-subtle)",
      border: "1px solid var(--color-overlay-subtle)",
      borderRadius: "14px",
      color: "var(--color-text-primary)",
      padding: "0 0.95rem",
      fontSize: "13px",
      fontWeight: "400",
      outline: "none",
      unicodeBidi: "plaintext",
      transition: "border-color 0.14s ease, box-shadow 0.14s ease, background-color 0.14s ease",
    },
    '.cm-search input[name="search"]': {
      flex: "1 1 18rem",
      minWidth: "12rem",
    },
    '.cm-search input[name="replace"]': {
      flex: "1 1 16rem",
      minWidth: "12rem",
    },
    '.cm-search input:not([type="checkbox"])::placeholder': {
      color: "var(--color-text-muted)",
    },
    '.cm-search input:not([type="checkbox"]):hover': {
      backgroundColor: "var(--color-overlay-light)",
      borderColor: "var(--color-overlay-light)",
    },
    '.cm-search input:not([type="checkbox"]):focus': {
      backgroundColor: "color-mix(in srgb, var(--color-overlay-light) 88%, transparent)",
      borderColor: "color-mix(in srgb, var(--search-accent) 50%, transparent)",
      boxShadow: "0 0 0 3px color-mix(in srgb, var(--search-accent) 12%, transparent)",
    },
    ".cm-search button": {
      appearance: "none",
      WebkitAppearance: "none",
      backgroundImage: "none",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      height: "2.5rem",
      borderRadius: "999px",
      border: "1px solid var(--color-overlay-subtle)",
      backgroundColor: "var(--color-overlay-subtle)",
      color: "var(--color-text-primary)",
      padding: "0 1.2rem",
      fontSize: "12.5px",
      fontWeight: "600",
      letterSpacing: "0",
      lineHeight: 1,
      whiteSpace: "nowrap",
      cursor: "pointer",
      transition: "border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease",
      boxShadow: "none",
    },
    ".cm-search button:hover": {
      transform: "none",
      borderColor: "var(--color-overlay-light)",
      backgroundColor: "var(--color-overlay-light)",
    },
    ".cm-search button:active": {
      transform: "translateY(0)",
      boxShadow: "none",
    },
    ".cm-search button:focus-visible": {
      outline: "none",
      borderColor: "color-mix(in srgb, var(--search-accent) 50%, transparent)",
      boxShadow: "0 0 0 3px color-mix(in srgb, var(--search-accent) 12%, transparent)",
    },
    '.cm-search button[name="next"], .cm-search button[name="replace"]': {
      minWidth: "8.75rem",
      borderColor: "var(--search-accent)",
      backgroundColor: "var(--search-accent)",
      color: "#ffffff",
    },
    '.cm-search button[name="next"]:hover, .cm-search button[name="replace"]:hover': {
      borderColor: "var(--search-accent-hover)",
      backgroundColor: "var(--search-accent-hover)",
    },
    '.cm-search button[name="prev"], .cm-search button[name="replaceAll"]': {
      minWidth: "11rem",
      borderColor: "color-mix(in srgb, var(--search-accent) 28%, transparent)",
      backgroundColor: "var(--color-overlay-subtle)",
      color: "var(--search-accent)",
    },
    '.cm-search button[name="prev"]:hover, .cm-search button[name="replaceAll"]:hover': {
      borderColor: "color-mix(in srgb, var(--search-accent) 36%, transparent)",
      backgroundColor: "var(--color-overlay-light)",
      color: "color-mix(in srgb, var(--search-accent) 90%, white)",
    },
    '.cm-search button[name="select"]': {
      borderColor: "transparent",
      backgroundColor: "transparent",
      color: "var(--search-accent)",
      paddingInline: "0.25rem",
    },
    '.cm-search button[name="select"]:hover': {
      borderColor: "transparent",
      backgroundColor: "transparent",
      color: "color-mix(in srgb, var(--search-accent) 90%, white)",
    },
    '.cm-search button[name="close"]': {
      display: "none",
    },
    '.cm-search button[name="close"]:hover': {
      background: "var(--color-overlay-light)",
      color: "var(--color-text-primary)",
      transform: "none",
      boxShadow: "none",
    },
    ".cm-search label": {
      display: "inline-flex",
      alignItems: "center",
      gap: "0.5rem",
      minHeight: "2.25rem",
      padding: "0.4rem 0.7rem",
      borderRadius: "999px",
      border: "1px solid var(--color-overlay-subtle)",
      background: "var(--color-overlay-subtle)",
      color: "var(--color-text-secondary)",
      fontSize: "12px",
      fontWeight: "600",
      whiteSpace: "nowrap",
      cursor: "pointer",
      transition: "border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease",
    },
    ".cm-search label:hover": {
      color: "var(--color-text-primary)",
      borderColor: "var(--color-overlay-light)",
      background: "var(--color-overlay-light)",
    },
    ".cm-search label:has(input:checked)": {
      color: "var(--search-accent)",
      borderColor: "color-mix(in srgb, var(--search-accent) 28%, transparent)",
      background: "color-mix(in srgb, var(--search-accent) 14%, transparent)",
    },
    '.cm-search label input[type="checkbox"]': {
      appearance: "none",
      margin: 0,
      width: "1rem",
      height: "1rem",
      borderRadius: "999px",
      border: "1px solid var(--color-overlay-medium)",
      background: "transparent",
      display: "grid",
      placeItems: "center",
      cursor: "pointer",
      transition: "border-color 0.16s ease, background-color 0.16s ease, box-shadow 0.16s ease",
    },
    '.cm-search label input[type="checkbox"]::before': {
      content: '""',
      width: "0.45rem",
      height: "0.45rem",
      borderRadius: "999px",
      background: "#ffffff",
      transform: "scale(0)",
      transition: "transform 0.16s ease",
    },
    '.cm-search label input[type="checkbox"]:checked': {
      background: "var(--search-accent)",
      borderColor: "var(--search-accent)",
      boxShadow: "0 0 0 3px color-mix(in srgb, var(--search-accent) 10%, transparent)",
    },
    '.cm-search label input[type="checkbox"]:checked::before': {
      transform: "scale(1)",
    },
    '.cm-search label input[type="checkbox"]:focus-visible': {
      outline: "none",
      boxShadow: "0 0 0 3px color-mix(in srgb, var(--search-accent) 10%, transparent)",
    },
    ".cm-panels-bottom": {
      borderRadius: "14px",
    },
  },
  { dark: true }
);

// Markdown syntax highlighting - using only well-defined tags
// Default syntax highlighting (dark palette) — used as initial value before theme is applied.
// Token colors resolve through `--marky-syntax-*` variables, so this single
// instance follows every theme; see applySyntaxPalette in settingsStore.
export const markySyntaxHighlighting = buildSyntaxHighlighting();
// Map a Marky theme to its syntax palette key. Gruvbox keeps its bespoke
// palettes; every other theme follows its light/dark type — so switching to any
// light theme (Vault, Catppuccin Latte, Rosé Pine Dawn, …) gets readable dark
// ink instead of the bright dark-palette tokens.
export const themeIdToPaletteKey = (themeId, themeType) => {
  if (themeId === "gruvbox-dark") return "gruvbox-dark";
  if (themeId === "gruvbox-light") return "gruvbox-light";
  return themeType === "light" ? "light" : "dark";
};

// Stamp the active theme's syntax palette onto the document as CSS variables.
// Called from `applyTheme` alongside the rest of the design tokens.
export const applySyntaxPalette = (themeId, themeType) => {
  const palette = SYNTAX_PALETTES[themeIdToPaletteKey(themeId, themeType)] || SYNTAX_PALETTES.dark;
  for (const [key, value] of Object.entries(palette)) {
    document.documentElement.style.setProperty(`--marky-syntax-${key}`, value);
  }
};

// Default syntax highlighting (dark palette) — used as initial value before theme is applied.
