import { marked } from "marked";
import hljs from "highlight.js/lib/common";
import markedFootnote from "marked-footnote";
import useNotesStore from "../../store/notesStore";
import { slugify } from "../../utils/slugify";
import { parseFrontmatter } from "../../utils/frontmatter";
import { insertBlankLineSpacers } from "../../utils/blankLineSpacers";
import { detectBaseDirection, detectDocumentDirection } from "../../utils/bidi";
import { applyTextDirection, isolateCodeHtml, numeralStyle } from "../../utils/bidiDom";
import { sanitizeToFragment } from "../../utils/sanitizeHtml";
import { BLOCK_MATH_RE, INLINE_MATH_RE, renderMath } from "../../utils/math";
import { dropTaskLines, markTaskLines, placeTaskLines } from "../../utils/taskList";
import { parseFenceInfo, splitHighlightedLines } from "../../utils/codeFence";
import {
  isAudioPath,
  isImagePath,
  isPdfPath,
  isVideoPath,
  parseEmbedCaption,
  parseEmbedSize,
  resolveMediaSrc,
  stripEmbedModifiers,
} from "../../utils/attachments";

const LEADING_CHECKBOX = /^(<input\b[^>]*type="checkbox"[^>]*>)\s+/;
const BLOCK_ID_SUFFIX_RE = /(?:^|\s)\^([a-zA-Z0-9-]+)\s*$/;
const CUSTOM_TASK_PREFIX_RE = /^\[([-/>!?*])\]\s+/;

// Obsidian callout type normalization (maps aliases to canonical theme types)
export const CALLOUT_TYPE_ALIASES = {
  note: "note",
  abstract: "abstract",
  summary: "abstract",
  tldr: "abstract",
  info: "info",
  todo: "todo",
  tip: "tip",
  hint: "tip",
  important: "tip",
  success: "success",
  check: "success",
  done: "success",
  question: "question",
  help: "question",
  faq: "question",
  warning: "warning",
  caution: "warning",
  attention: "warning",
  failure: "failure",
  fail: "failure",
  missing: "failure",
  danger: "danger",
  error: "danger",
  bug: "bug",
  example: "example",
  quote: "quote",
  cite: "quote",
};

export const CALLOUT_ICONS = {
  note: '<path d="M12 20h9M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
  abstract:
    '<path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2M9 5h6M9 12h6M9 16h4"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  todo: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  tip: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
  success: '<path d="M20 6 9 17l-5-5"/>',
  question:
    '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01"/>',
  warning:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3ZM12 9v4M12 17h.01"/>',
  failure: '<path d="M18 6 6 18M6 6l12 12"/>',
  danger: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  bug: '<path d="m8 2 1.88 1.88M14.12 3.88 16 2M9 7.13v-1a3 3 0 1 1 6 0v1M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6ZM12 20v-9M6.53 9C4.6 8.8 3 7.1 3 5M6 13H2M3 21c0-2.1 1.7-3.9 3.8-4M20.97 5c0 2.1-1.6 3.8-3.5 4M22 13h-4M17.2 17c2.1.1 3.8 1.9 3.8 4"/>',
  example: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  quote:
    '<path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V21ZM15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1Z"/>',
};

// Track transclusion recursion depth so cyclic embeds (`A -> ![[B]] -> ![[A]]`) stay safe.
let transclusionDepth = 0;
const activeTransclusions = new Set();

// Set only for the duration of a synchronous `renderMarkdownMiniature` call.
// Home's document cards render a note's opening through this same pipeline,
// many at a time, so the expensive or remote parts are left out there: no
// syntax highlighting, no KaTeX, no mermaid, and no image is loaded — each
// leaves a tinted block in its place instead.
let miniatureMode = false;
let activeTextDirection = "auto";
const MINIATURE_MEDIA = '<span class="mini-media"></span>';

const isForcedDirection = () => activeTextDirection === "rtl" || activeTextDirection === "ltr";

// Directions are written once, on the finished fragment, by
// `applyTextDirection`. What the renderer emits is only the forced direction,
// and `dir="auto"` in miniatures, which stay strings and skip that pass.
const dirAttr = () =>
  isForcedDirection() ? ` dir="${activeTextDirection}"` : miniatureMode ? ' dir="auto"' : "";

const resolveBlockDir = (html) => {
  if (isForcedDirection()) return activeTextDirection;
  return miniatureMode ? detectBaseDirection(html.replace(/<[^>]*>/g, "")) : "ltr";
};

const escapeHtml = (value = "") =>
  value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });

const highlightCache = new Map();
const HIGHLIGHT_CACHE_LIMIT = 300;
// Guessing a language runs the text through every grammar in the bundle. On a
// pasted log of a few thousand lines that is seconds spent on a wrong answer.
const DETECT_LIMIT = 4000;

/**
 * Highlight one code block's body to HTML.
 *
 * Shared with the live-preview code widget so a block looks identical whether
 * it is being read or typed into.
 *
 * `detectLanguage` exists for that live path. `highlightAuto` re-guesses the
 * language from scratch on every keystroke, so a block being typed strobes
 * between colour schemes as the guess changes — an unlabelled block is left
 * plain instead.
 */
export const highlightCode = (text, lang, { detectLanguage = true } = {}) => {
  const key = `${lang || (detectLanguage ? "?" : "")}\u0000${text}`;
  const hit = highlightCache.get(key);
  if (hit !== undefined) {
    // Re-inserted, so the map's order is least recently used first.
    highlightCache.delete(key);
    highlightCache.set(key, hit);
    return hit;
  }
  let html;
  if (lang && hljs.getLanguage(lang)) {
    html = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  } else if (detectLanguage && !lang && text.length <= DETECT_LIMIT) {
    html = hljs.highlightAuto(text).value;
  } else {
    html = escapeHtml(text);
  }
  html = isolateCodeHtml(html);
  highlightCache.set(key, html);
  if (highlightCache.size > HIGHLIGHT_CACHE_LIMIT) {
    highlightCache.delete(highlightCache.keys().next().value);
  }
  return html;
};

/** A block's code as HTML, in marked or numbered lines when its fence asks. */
export const codeBodyHtml = (text, info) => {
  const html = highlightCode(text, info.lang);
  if (!info.lineNumbers && info.marked.size === 0) return html;
  return splitHighlightedLines(html)
    .map((line, index) => {
      const cls = info.marked.has(index + 1) ? "code-line is-marked" : "code-line";
      return `<span class="${cls}">${line}</span>`;
    })
    .join("\n");
};

/**
 * Highlight.js's guess at what an unlabelled block is written in.
 *
 * The live code widget needs the answer once, when a block is first edited, so
 * that it can keep highlighting with a fixed language instead of re-guessing
 * (and re-colouring) on every keystroke.
 */
export const detectCodeLanguage = (text) => hljs.highlightAuto(text ?? "").language ?? "";

const parseWikiTargetParts = (rawTarget = "") => {
  const hashIdx = rawTarget.indexOf("#");
  if (hashIdx === -1) {
    return { noteTarget: rawTarget.trim(), subpath: "" };
  }
  return {
    noteTarget: rawTarget.slice(0, hashIdx).trim(),
    subpath: rawTarget.slice(hashIdx + 1).trim(),
  };
};

const defaultWikiLabel = (target) => {
  const { noteTarget, subpath } = parseWikiTargetParts(target);
  if (!noteTarget && subpath) return subpath.replace(/^\^/, "");
  if (subpath) {
    const cleanSub = subpath.replace(/^\^/, "");
    return `${baseNameOf(noteTarget)} › ${cleanSub}`;
  }
  return noteTarget;
};

const extractSectionByHeading = (body = "", headingQuery = "") => {
  const targetSlug = slugify(headingQuery);
  if (!targetSlug) return body;
  const lines = body.split("\n");
  let startLine = -1;
  let startLevel = 0;
  let endLine = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(lines[i]);
    if (!m) continue;
    const level = m[1].length;
    if (startLine === -1) {
      if (slugify(m[2]) === targetSlug) {
        startLine = i;
        startLevel = level;
      }
    } else if (level <= startLevel) {
      endLine = i;
      break;
    }
  }
  if (startLine === -1) return body;
  return lines.slice(startLine, endLine).join("\n");
};

const extractBlockById = (body = "", blockId = "") => {
  const suffix = `^${blockId}`;
  const blocks = body.split(/\n{2,}/);
  for (const block of blocks) {
    if (block.trim().endsWith(suffix)) {
      return block;
    }
  }
  const line = body.split("\n").find((l) => l.trim().endsWith(suffix));
  return line || body;
};

const obsidianCommentBlockExtension = {
  name: "obsidianCommentBlock",
  level: "block",
  start(src) {
    return src.indexOf("%%");
  },
  tokenizer(src) {
    const match = /^%%[\s\S]*?%%(?:\n|$)/.exec(src);
    if (match) {
      return { type: "obsidianCommentBlock", raw: match[0] };
    }
    return undefined;
  },
  renderer() {
    return "";
  },
};

const obsidianCommentInlineExtension = {
  name: "obsidianCommentInline",
  level: "inline",
  start(src) {
    return src.indexOf("%%");
  },
  tokenizer(src) {
    const match = /^%%[\s\S]*?%%/.exec(src);
    if (match) {
      return { type: "obsidianCommentInline", raw: match[0] };
    }
    return undefined;
  },
  renderer() {
    return "";
  },
};

const obsidianHighlightExtension = {
  name: "obsidianHighlight",
  level: "inline",
  start(src) {
    return src.indexOf("==");
  },
  tokenizer(src) {
    const match = /^==(?=\S)([\s\S]*?\S)==/.exec(src);
    if (!match) return undefined;
    return {
      type: "obsidianHighlight",
      raw: match[0],
      text: match[1],
      tokens: this.lexer.inlineTokens(match[1]),
    };
  },
  renderer(token) {
    return `<mark>${this.parser.parseInline(token.tokens)}</mark>`;
  },
};

const inlineTagExtension = {
  name: "inlineTag",
  level: "inline",
  start(src) {
    const idx = src.indexOf("#");
    return idx;
  },
  tokenizer(src, tokens) {
    // Only match `#tag` at start of string or after whitespace/opening punct
    const prev = tokens && tokens.length > 0 ? tokens[tokens.length - 1]?.raw || "" : "";
    if (prev && !/[\s([{،؛:]$/.test(prev)) return undefined;
    // Require at least one letter (avoids `#123` or hex colors like `#fff`? Wait: hex has letters;
    // skip `#` followed by 3/6 hex digits if preceded by nothing? Inline tags rarely are `#ffffff`
    // in prose, and in code they're already skipped by marked's code tokenizer.)
    const match = /^#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/u.exec(src);
    if (!match) return undefined;
    const tag = match[1].replace(/\/+$/, "");
    if (!tag) return undefined;
    return {
      type: "inlineTag",
      raw: `#${tag}`,
      tag,
    };
  },
  renderer(token) {
    return `<a class="md-tag" data-tag="${escapeHtml(token.tag)}" href="#">#${escapeHtml(
      token.tag
    )}</a>`;
  },
};

const wikiLinkExtension = {
  name: "wikilink",
  level: "inline",
  start(src) {
    return src.indexOf("[[");
  },
  tokenizer(src) {
    const rule = /^\[\[([^\]]+)\]\]/;
    const match = rule.exec(src);
    if (match) {
      const inner = match[1].trim();
      if (!inner) return undefined;
      const pipeIdx = inner.indexOf("|");
      const target = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
      const aliasPart = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : "";
      if (!target) return undefined;

      return {
        type: "wikilink",
        raw: match[0],
        target,
        text: aliasPart || defaultWikiLabel(target),
        tokens: [],
      };
    }
    return undefined;
  },
  renderer(token) {
    const label = token.text || token.target;
    const attrs = [
      'class="wikilink"',
      `data-wikilink-target="${escapeHtml(token.target)}"`,
      'href="#"',
    ];

    if (typeof token.exists === "boolean") {
      attrs.push(`data-wikilink-exists="${token.exists ? "true" : "false"}"`);
    }

    return `<a ${attrs.join(" ")}>${escapeHtml(label)}</a>`;
  },
};

const unescapeHtml = (value = "") =>
  value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

const baseNameOf = (value = "") => value.replace(/\\/g, "/").split("/").pop() || value;

// A URL scheme that would execute rather than load. `marked`'s own image
// renderer screens these out; ours replaces it, so it has to do the same.
const isUnsafeUrl = (value) => /^\s*(javascript|vbscript|data:text\/html)/i.test(value || "");

const buildImageTag = (target, alt = "", title = "") => {
  if (isUnsafeUrl(target)) return escapeHtml(alt);
  if (miniatureMode) return MINIATURE_MEDIA;

  const src = resolveMediaSrc(target);
  const size = parseEmbedSize(target);
  const attrs = [
    `src="${escapeHtml(src)}"`,
    // `alt` arrives already escaped from marked's tokenizer for markdown
    // images; embeds pass their own raw text, so both paths escape here and
    // the tokenizer's escaping is undone first to avoid doubling it.
    `alt="${escapeHtml(unescapeHtml(alt))}"`,
    'class="md-image"',
    `data-md-src="${escapeHtml(target)}"`,
    'loading="lazy"',
    'decoding="async"',
  ];
  if (title) attrs.push(`title="${escapeHtml(unescapeHtml(title))}"`);
  if (size?.width) attrs.push(`width="${size.width}"`);
  if (size?.height) attrs.push(`height="${size.height}"`);
  return `<img ${attrs.join(" ")}>`;
};

// A broken image otherwise collapses to nothing, which reads as "the app
// dropped my picture". Marked instead, so the note shows what it looked for.
// Load and error do not bubble, but they can be captured on the way down, so
// one pair of listeners covers every image in both modes. Inline handlers
// would need the sanitiser to let `onerror` through.
if (typeof document !== "undefined") {
  const markMissing = (missing) => (event) => {
    if (event.target?.classList?.contains("md-image")) {
      event.target.classList.toggle("md-image-missing", missing);
    }
  };
  document.addEventListener("error", markMissing(true), true);
  document.addEventListener("load", markMissing(false), true);
}

/**
 * Obsidian's embed syntax, `![[target]]`.
 *
 * Registered ahead of the wiki-link extension so the `!` is consumed as part of
 * the embed; left to itself the link extension matches the `[[…]]` and the note
 * renders a stray `!` in front of a link where an image belongs.
 */
const wikiEmbedExtension = {
  name: "wikiembed",
  level: "inline",
  start(src) {
    return src.indexOf("![[");
  },
  tokenizer(src) {
    const match = /^!\[\[([^\]]+)\]\]/.exec(src);
    if (!match) return undefined;
    const target = match[1].trim();
    if (!target) return undefined;
    return { type: "wikiembed", raw: match[0], target, tokens: [] };
  },
  renderer(token) {
    const path = stripEmbedModifiers(token.target);
    const caption = parseEmbedCaption(token.target);
    if (isImagePath(path)) {
      return buildImageTag(token.target, caption || baseNameOf(path));
    }
    if (miniatureMode) {
      return MINIATURE_MEDIA;
    }
    if (isAudioPath(path)) {
      const src = resolveMediaSrc(path);
      return `<div class="md-media-embed" dir="ltr"><audio class="md-audio" controls preload="metadata" src="${escapeHtml(
        src
      )}"></audio></div>`;
    }
    if (isVideoPath(path)) {
      const src = resolveMediaSrc(path);
      return `<div class="md-media-embed" dir="ltr"><video class="md-video" controls preload="metadata" src="${escapeHtml(
        src
      )}"></video></div>`;
    }
    if (isPdfPath(path)) {
      const src = resolveMediaSrc(path);
      const label = caption || baseNameOf(path);
      return (
        '<div class="md-pdf-embed" dir="ltr">' +
        `<div class="md-pdf-header"><span>${escapeHtml(label)}</span>` +
        `<a href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer">Open PDF</a></div>` +
        `<iframe class="md-pdf-frame" src="${escapeHtml(src)}" title="${escapeHtml(label)}"></iframe>` +
        "</div>"
      );
    }

    // Obsidian note transclusion: `![[Other Note]]`, `![[Other Note#Heading]]`, `![[Other Note#^block]]`
    const { noteTarget, subpath } = parseWikiTargetParts(path);
    const state = useNotesStore.getState();
    const targetNote = noteTarget ? state.findNoteByLinkTarget?.(noteTarget) : null;
    if (
      targetNote &&
      typeof targetNote.content === "string" &&
      transclusionDepth < 2 &&
      !activeTransclusions.has(targetNote.id)
    ) {
      transclusionDepth += 1;
      activeTransclusions.add(targetNote.id);
      try {
        const parsed = parseFrontmatter(targetNote.content);
        let snippet = parsed.body || "";
        if (subpath) {
          snippet = subpath.startsWith("^")
            ? extractBlockById(snippet, subpath.slice(1))
            : extractSectionByHeading(snippet, subpath);
        }
        const rendered = renderBody(snippet);
        const title = caption || defaultWikiLabel(path);
        const dir = detectBaseDirection(snippet || title);
        return (
          `<section class="md-transclusion" dir="${dir}">` +
          `<header class="md-transclusion-header"><a class="wikilink" data-wikilink-target="${escapeHtml(
            path
          )}" data-wikilink-exists="true" href="#">${escapeHtml(title)}</a></header>` +
          `<div class="md-transclusion-body">${rendered}</div>` +
          "</section>"
        );
      } finally {
        activeTransclusions.delete(targetNote.id);
        transclusionDepth -= 1;
      }
    }

    const exists = Boolean(targetNote);
    return `<a class="wikilink" data-wikilink-target="${escapeHtml(
      path
    )}" data-wikilink-exists="${exists ? "true" : "false"}" href="#">${escapeHtml(
      caption || defaultWikiLabel(path)
    )}</a>`;
  },
};

const miniatureMath = (token) => `<span class="mini-math">${escapeHtml(token.tex)}</span>`;

const blockMathExtension = {
  name: "blockMath",
  level: "block",
  start: (src) => src.indexOf("$$"),
  tokenizer(src) {
    const match = BLOCK_MATH_RE.exec(src);
    return match && { type: "blockMath", raw: match[0], tex: match[1].trim() };
  },
  renderer(token) {
    return miniatureMode
      ? `<p>${miniatureMath(token)}</p>`
      : `<p>${renderMath(token.tex, true)}</p>`;
  },
};

const inlineMathExtension = {
  name: "inlineMath",
  level: "inline",
  start: (src) => src.indexOf("$"),
  tokenizer(src) {
    const match = INLINE_MATH_RE.exec(src);
    return (
      match && {
        type: "inlineMath",
        raw: match[0],
        tex: match[2].trim(),
        display: match[1] === "$$",
      }
    );
  },
  renderer(token) {
    return miniatureMode ? miniatureMath(token) : renderMath(token.tex, token.display);
  },
};

const stripBlockId = (html = "") => {
  const match = BLOCK_ID_SUFFIX_RE.exec(html);
  if (!match) return { html, blockId: null };
  return {
    html: html.slice(0, match.index),
    blockId: match[1],
  };
};

let extensionsRegistered = false;

if (!extensionsRegistered) {
  // Register footnotes before the custom renderer block
  marked.use(markedFootnote());

  marked.use({
    extensions: [
      blockMathExtension,
      inlineMathExtension,
      obsidianCommentBlockExtension,
      obsidianCommentInlineExtension,
      wikiEmbedExtension,
      wikiLinkExtension,
      obsidianHighlightExtension,
      inlineTagExtension,
    ],
    walkTokens(token) {
      if (token.type === "wikilink") {
        const { noteTarget, subpath } = parseWikiTargetParts(token.target);
        if (!noteTarget && subpath) {
          token.exists = true;
          return;
        }
        const state = useNotesStore.getState();
        const note = state.findNoteByLinkTarget?.(noteTarget || token.target);
        token.exists = Boolean(note);
      }
    },
    renderer: {
      // Every image target in a vault is a file path — relative to the note or
      // to the vault root — and a webview served from `tauri://localhost` can
      // load none of them. Resolve to a real path and hand it to the asset
      // protocol; remote and data URLs pass straight through.
      image(href, title, text) {
        const isToken = href && typeof href === "object";
        return buildImageTag(
          isToken ? href.href : href,
          isToken ? href.text : text,
          (isToken ? href.title : title) || ""
        );
      },
      heading(token) {
        const text = typeof token === "object" ? token.text : token;
        const depth = typeof token === "object" ? token.depth : arguments[1];
        const plain = text.replace(/<[^>]*>/g, "");
        const id = slugify(plain);
        return `<h${depth} id="${escapeHtml(id)}"${dirAttr()}>${text}</h${depth}>\n`;
      },
      paragraph(token) {
        const rawText = typeof token === "object" ? token.text : token;
        const { html, blockId } = stripBlockId(rawText);
        const blockAttrs = blockId
          ? ` id="block-${escapeHtml(blockId)}" data-block-id="${escapeHtml(blockId)}"`
          : "";
        // A task item in a loose list gets its checkbox prepended to this
        // paragraph with a newline after it — and paragraphs preserve newlines
        // (`white-space: break-spaces`), so the box sat on a line of its own.
        return `<p${dirAttr()}${blockAttrs}>${html.replace(LEADING_CHECKBOX, "$1 ")}</p>\n`;
      },
      list(body, ordered, start) {
        const isToken = body && typeof body === "object";
        const content = isToken ? body.raw || "" : body;
        const isOrdered = isToken ? body.ordered : ordered;
        const startNum = isToken ? body.start : start;
        const dir = resolveBlockDir(content);
        const tag = isOrdered ? "ol" : "ul";
        const startAttr = isOrdered && startNum && startNum !== 1 ? ` start="${startNum}"` : "";
        return `<${tag} dir="${dir}"${startAttr}>\n${content}</${tag}>\n`;
      },
      listitem(token) {
        const rawText = typeof token === "object" ? token.text : token;
        const isTask = typeof token === "object" ? token.task : false;
        const isChecked = typeof token === "object" ? token.checked : false;
        const { html: text, blockId } = stripBlockId(rawText);
        const blockAttrs = blockId
          ? ` id="block-${escapeHtml(blockId)}" data-block-id="${escapeHtml(blockId)}"`
          : "";

        if (isTask) {
          const checkbox = `<input type="checkbox"${isChecked ? ' checked=""' : ""} disabled="">`;
          return `<li${dirAttr()}${blockAttrs}>${checkbox} ${text}</li>\n`;
        }

        // Obsidian custom task statuses: `- [-]`, `- [/]`, `- [>]`, `- [!]`, `- [?]`, `- [*]`
        const customMatch = CUSTOM_TASK_PREFIX_RE.exec(text);
        if (customMatch) {
          const status = customMatch[1];
          const rest = text.slice(customMatch[0].length);
          const checkbox = `<input type="checkbox" class="md-task-custom" data-task-status="${escapeHtml(
            status
          )}" disabled="">`;
          return `<li${dirAttr()} class="md-task-item-custom" data-task-status="${escapeHtml(
            status
          )}"${blockAttrs}>${checkbox} ${rest}</li>\n`;
        }

        return `<li${dirAttr()}${blockAttrs}>${text}</li>\n`;
      },
      blockquote(token) {
        const body = typeof token === "object" ? token.text : token;

        // Obsidian callouts: `> [!note] Optional title`, `> [!info]+`, `> [!warning]-`
        const calloutMatch =
          /^<p\b[^>]*>\s*\[!([a-zA-Z0-9_-]+)\]([+-])?(?:[ \t]*([^\n<]*))?(?:\n([\s\S]*?))?<\/p>([\s\S]*)$/.exec(
            body.trim()
          );
        if (calloutMatch) {
          const rawType = calloutMatch[1].toLowerCase();
          const type = CALLOUT_TYPE_ALIASES[rawType] || "note";
          const fold = calloutMatch[2] || "";
          const customTitle = (calloutMatch[3] || "").trim();
          const firstParaRest = (calloutMatch[4] || "").trim();
          const trailingBody = (calloutMatch[5] || "").trim();

          const titleText = customTitle || rawType.charAt(0).toUpperCase() + rawType.slice(1);
          const titleSpan = `<span class="callout-label"${
            customTitle ? "" : " data-default-title"
          }>${titleText}</span>`;
          const contentHtml =
            (firstParaRest ? `<p${dirAttr()}>${firstParaRest}</p>\n` : "") + trailingBody;
          // Resolve direction from custom title + body (ignoring English [!type] tag)
          const dirSample = `${customTitle} ${firstParaRest} ${trailingBody}`;
          const dir = resolveBlockDir(dirSample);
          const iconPath = CALLOUT_ICONS[type] || CALLOUT_ICONS.note;
          const iconSvg =
            '<svg class="callout-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            iconPath +
            "</svg>";

          if (fold) {
            const openAttr = fold === "+" ? " open" : "";
            const chevron =
              '<svg class="callout-fold-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
            return (
              `<details class="callout callout-${escapeHtml(type)}" data-callout="${escapeHtml(
                type
              )}" dir="${dir}"${openAttr}>` +
              `<summary class="callout-title">${iconSvg}${titleSpan}${chevron}</summary>` +
              (contentHtml ? `<div class="callout-content">${contentHtml}</div>` : "") +
              "</details>\n"
            );
          }

          return (
            `<div class="callout callout-${escapeHtml(type)}" data-callout="${escapeHtml(
              type
            )}" dir="${dir}">` +
            `<div class="callout-title">${iconSvg}${titleSpan}</div>` +
            (contentHtml ? `<div class="callout-content">${contentHtml}</div>` : "") +
            "</div>\n"
          );
        }

        const dir = resolveBlockDir(body);
        return `<blockquote dir="${dir}">${body}</blockquote>\n`;
      },
      // Wrap tables so a wide one scrolls inside its own box instead of
      // stretching the reading column. The wrapper also carries the rounded
      // border, which a <table> can't clip on its own.
      table(header, body) {
        const tbody = body ? `<tbody>${body}</tbody>` : "";
        const dir = resolveBlockDir(`${header} ${body}`);
        return `<div class="table-wrap" dir="${dir}"><table dir="${dir}"><thead>${header}</thead>${tbody}</table></div>\n`;
      },
      // marked 9 calls this as `tablecell(content, { header, align })`; newer
      // versions pass a single token. Reading only the token shape dropped both
      // flags, so every header cell rendered as a <td> and the column alignment
      // from `|:---:|` was thrown away.
      tablecell(token, flags) {
        const isToken = typeof token === "object";
        const content = isToken ? token.text : token;
        const isHeader = isToken ? token.header : Boolean(flags?.header);
        const align = (isToken ? token.align : flags?.align) || "";
        const tag = isHeader ? "th" : "td";
        const alignAttr = align ? ` style="text-align:${align}"` : "";
        return `<${tag}${dirAttr()}${alignAttr}>${content}</${tag}>\n`;
      },
      codespan(code) {
        const text = typeof code === "object" ? code.text : code;
        return `<code dir="ltr">${text}</code>`;
      },
      code(code, language) {
        const text = typeof code === "object" ? code.text : code;
        const info = parseFenceInfo(typeof code === "object" ? code.lang : language);
        const { lang } = info;

        if (miniatureMode) {
          return lang === "mermaid"
            ? MINIATURE_MEDIA
            : `<pre><code>${escapeHtml(text)}</code></pre>`;
        }

        // Mermaid diagrams: render as placeholder for post-processing
        if (lang === "mermaid") {
          return `<div class="mermaid-wrapper" dir="ltr"><div class="mermaid">${escapeHtml(text)}</div></div>`;
        }

        const langLabel = lang || "text";
        const highlighted = codeBodyHtml(text, info);
        const label = info.title
          ? `<span class="code-block-title" dir="${detectBaseDirection(info.title)}">${escapeHtml(info.title)}</span>` +
            `<span class="code-block-lang">${escapeHtml(langLabel)}</span>`
          : `<span class="code-block-lang">${escapeHtml(langLabel)}</span>`;
        // Full entity escaping, not just the quotes: a `&` left raw meant a
        // block containing `&quot;` was handed back to the copy button decoded
        // as `"`.
        const escapedCode = escapeHtml(text);

        // Emitted without whitespace between tags. Indenting this template put
        // real newlines in the DOM, and in Live mode the widget inherits
        // `white-space: break-spaces` from `.cm-content`, which renders each
        // one as a blank line inside the block.
        const copyIcon =
          '<svg class="copy-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
          '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>' +
          '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>' +
          "</svg>";
        const checkIcon =
          '<svg class="check-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="display:none">' +
          '<polyline points="20 6 9 17 4 12"></polyline>' +
          "</svg>";

        return (
          `<div class="code-block-wrapper${info.lineNumbers ? " has-line-numbers" : ""}" dir="ltr">` +
          '<div class="code-block-header">' +
          label +
          `<button type="button" class="code-copy-btn" data-code="${escapedCode}" title="Copy code" aria-label="Copy code">${copyIcon}${checkIcon}</button>` +
          "</div>" +
          `<pre dir="ltr"><code class="hljs language-${escapeHtml(langLabel)}">${highlighted}</code></pre>` +
          "</div>"
        );
      },
    },
  });
  extensionsRegistered = true;
}

/**
 * The note's YAML front matter, rendered as a properties panel instead of
 * being silently dropped. Lists become chips; everything else is a key/value
 * row. Empty values are skipped so an unfinished field doesn't show.
 *
 * This is also Marky's template-header surface: journal dailies, meeting notes
 * and any templated note that opens with front matter get this same panel,
 * which is what makes those templates read like documents rather than config.
 */
export const renderFrontmatterCard = (attributes = {}) => {
  const entries = Object.entries(attributes).filter(([, value]) =>
    Array.isArray(value) ? value.length > 0 : String(value ?? "").trim() !== ""
  );
  if (entries.length === 0) return "";

  const rows = entries
    .map(([key, value]) => {
      const valueHtml = Array.isArray(value)
        ? `<div class="frontmatter-chips">${value
            .map(
              (item) =>
                `<span class="frontmatter-chip" dir="auto">${escapeHtml(String(item))}</span>`
            )
            .join("")}</div>`
        : `<span class="frontmatter-value" dir="auto">${escapeHtml(String(value))}</span>`;
      return `<div class="frontmatter-row"><dt class="frontmatter-key" dir="auto">${escapeHtml(
        key
      )}</dt><dd class="frontmatter-val">${valueHtml}</dd></div>`;
    })
    .join("");

  return (
    '<section class="frontmatter-card" aria-label="Note properties">' +
    '<header class="frontmatter-header">' +
    '<svg class="frontmatter-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M4 6h16M4 12h16M4 18h10"/>' +
    "</svg>" +
    "<span>Properties</span>" +
    `<span class="frontmatter-count">${entries.length}</span>` +
    "</header>" +
    `<dl class="frontmatter-grid">${rows}</dl>` +
    "</section>"
  );
};

/** The body's block tokens, ready for `marked.parser`. */
const lexBody = (previewMarkdown) => {
  const tokens = marked.lexer(previewMarkdown);

  // The footnote extension emits its section as the first token and relies on
  // `marked.parse()` to place it. Rendering through `lexer` + `parser` (which
  // we do, to turn blank lines into spacers) skips that step, so the notes
  // landed above the document title. Move the section to the end ourselves.
  const footnotesIndex = tokens.findIndex((token) => token.type === "footnotes");
  if (footnotesIndex !== -1) {
    tokens.push(...tokens.splice(footnotesIndex, 1));
  }

  const tokensWithBlankLines = insertBlankLineSpacers(tokens);

  // Code and formulas are rendered from their own text, by something that would
  // take a task's number for part of it.
  marked.walkTokens(tokensWithBlankLines, (token) => {
    if (token.type === "code" && token.text) token.text = dropTaskLines(token.text);
    if (token.tex) token.tex = dropTaskLines(token.tex);
  });

  // Run the registered `walkTokens` hooks — the wikilink resolver above, and
  // whatever the extensions installed. `marked.parse()` does this; `lexer` +
  // `parser` do not, and marked-footnote depends on it: it latches a
  // "this document has footnotes" flag while lexing and clears it from its
  // walkTokens hook. Left latched, the next document never got its footnotes
  // token seeded at index 0, and the footnote *reference* tokenizer — which
  // reads `lexer.tokens[0]` unguarded — threw on any note carrying a `[^1]`.
  // A note with footnotes rendered once, then failed every time after.
  if (marked.defaults.walkTokens) {
    marked.walkTokens(tokensWithBlankLines, marked.defaults.walkTokens);
  }
  return tokensWithBlankLines;
};

const renderBody = (previewMarkdown) => marked.parser(lexBody(previewMarkdown));

const withDirection = (textDirection, render) => {
  const previous = activeTextDirection;
  activeTextDirection = textDirection || "auto";
  try {
    return render();
  } finally {
    activeTextDirection = previous;
  }
};

const countNewlines = (text = "") => {
  let count = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) count += 1;
  return count;
};

const isSpacer = (token) => token?.type === "html" && token.block && /^\s*$/.test(token.raw || "");

/** Cut the block tokens into stretches of about `size` characters. */
const cutPieces = (tokens, firstLine, size) => {
  const pieces = [];
  let from = 0;
  let taken = 0;
  let line = firstLine;
  let startLine = firstLine;
  for (let i = 0; i < tokens.length; i++) {
    // Only between paragraphs, and never between a heading and what it heads:
    // the stylesheet spaces those by looking at their neighbours.
    const clean = isSpacer(tokens[i - 1]) && tokens[i - 2]?.type !== "heading";
    if (i > from && (taken >= size * 4 || (taken >= size && clean))) {
      pieces.push({ from, to: i, line: startLine });
      from = i;
      taken = 0;
      startLine = line;
    }
    const raw = tokens[i].raw || "";
    taken += raw.length;
    line += countNewlines(raw);
  }
  pieces.push({ from, to: tokens.length, line: startLine });
  return pieces;
};

/**
 * Render a note in pieces.
 *
 * A long note is thousands of elements, and the browser needs far longer to
 * style and lay them out than Marky does to make them. In pieces, the part
 * being read can be on the page at once and the rest can follow between frames,
 * in whatever order suits the reader.
 *
 * Every piece arrives finished: made safe, and laid out for mixed-direction
 * text, while still detached (see `applyTextDirection` for why that matters).
 * Its headings carry `data-line`, the source line they stand on, and with
 * `taskLines` its checkboxes carry `data-task-line`.
 *
 * @returns {{ pieces: { line: number }[], render: (index: number) => DocumentFragment }}
 */
export const startMarkdownRender = (
  markdown,
  { textDirection = "auto", pieceSize = Infinity, taskLines = false } = {}
) => {
  const source = taskLines ? markTaskLines(markdown || "") : markdown || "";
  const parsed = parseFrontmatter(source);
  const card = parsed.hasFrontmatter ? renderFrontmatterCard(parsed.attributes) : "";
  const tokens = withDirection(textDirection, () => lexBody(parsed.body));
  const layout = {
    direction: textDirection,
    context: detectDocumentDirection(source),
    numerals: numeralStyle(source),
  };
  const bodyLine = 1 + countNewlines(source.slice(0, source.length - parsed.body.length));
  const pieces = cutPieces(tokens, bodyLine, pieceSize);

  return {
    pieces,
    render(index) {
      const { from, to, line: startLine } = pieces[index];
      const own = tokens.slice(from, to);
      const html = placeTaskLines(
        (index === 0 ? card : "") + withDirection(textDirection, () => marked.parser(own))
      );
      const fragment = sanitizeToFragment(html);
      applyTextDirection(fragment, layout);

      // Only a page put together from pieces has to find its way by line.
      if (pieceSize === Infinity) return fragment;
      const lines = [];
      let line = startLine;
      for (const token of own) {
        if (token.type === "heading") lines.push(line);
        line += countNewlines(token.raw);
      }
      const headings = [...fragment.children].filter((el) => /^H[1-6]$/.test(el.tagName));
      // A heading written as HTML would shift every one after it.
      if (headings.length === lines.length) {
        headings.forEach((el, i) => el.setAttribute("data-line", lines[i]));
      }
      return fragment;
    },
  };
};

/** A whole note as DOM ready for the page. */
export const renderMarkdownFragment = (markdown, options) =>
  startMarkdownRender(markdown, options).render(0);

/** `renderMarkdownFragment` as a string, for exports. */
export const renderMarkdownPreview = (markdown, options) => {
  const holder = document.createElement("div");
  holder.appendChild(renderMarkdownFragment(markdown, options));
  return holder.innerHTML;
};

/**
 * One block or span of a note, for the Live-mode widgets.
 *
 * @returns {DocumentFragment}
 */
export const renderMarkdownPiece = (
  source,
  { inline = false, textDirection = "auto", context = null } = {}
) => {
  let html = "";
  try {
    html = inline ? marked.parseInline(source) : marked.parse(source);
  } catch {
    html = "";
  }
  const fragment = sanitizeToFragment(html);
  applyTextDirection(fragment, { direction: textDirection, context });
  return fragment;
};

/**
 * Read mode's HTML for a miniature: the same renderer, with code left plain,
 * math as text, and images and diagrams as placeholders (see `miniatureMode`).
 * Takes markdown already trimmed by `miniatureSource`, which has removed the
 * front matter — so a body that happens to open with a `---` rule is not
 * mistaken for a second block of it.
 */
export const renderMarkdownMiniature = (markdown) => {
  miniatureMode = true;
  try {
    return renderBody(markdown || "");
  } finally {
    miniatureMode = false;
  }
};
