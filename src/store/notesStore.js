import { noteRenamed } from "../utils/noteIdentity";
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import {
  readMarkdownFile,
  createFolderOnDisk,
  createMarkdownFileOnDisk,
  renameEntryOnDisk,
  deleteEntryOnDisk,
  moveEntryOnDisk,
  readWorkspaceFiles,
  scanWorkspaceAttachments,
  writeMarkdownFileOnDisk,
} from "../utils/fileSystem";
import { setAttachmentIndex } from "../utils/attachments";
import { resolveTemplateById } from "../data/templates";
import { addMinutes, calculateNextRun } from "../utils/schedule";
import { buildDailyNoteContent, formatDailyNoteTitle } from "../utils/dailyNotes";
import { getNoteProperties, mergeNoteProperties } from "../utils/frontmatter";
import useSettingsStore, { parseIgnorePatterns, normalizeSaveMode } from "./settingsStore";
import { folderNameOf, notesStorageKey, windowVaultPath } from "../utils/windowVault";
import {
  documentKindFromPath,
  documentKindOf,
  isHtmlDocument,
  isHtmlPath,
  stripDocumentExtension,
} from "../utils/documentKind";
// History and drafts live on disk (see utils/sideStore.js). They used to sit in
// `localStorage`, where they shared a ~5 MB quota and failed silently.
import {
  addNoteHistorySnapshot,
  removeNoteHistory,
  moveNoteHistory,
  getDraftCacheEntry,
  setDraftCacheEntry,
  removeDraftCacheEntry,
  moveDraftCacheEntry,
  clearDraftCache,
  clearNoteHistory,
  ensureDraftsHydrated,
} from "../utils/sideStore";

export { getNoteHistorySnapshots } from "../utils/sideStore";

// Safe as a static import: settingsStore pulls nothing from here, so there is
// no cycle. Read at scan time rather than captured, so editing the patterns and
// refreshing picks up the change without a reload.
const getIgnorePatterns = () => parseIgnorePatterns(useSettingsStore.getState().ignorePatterns);

/**
 * Refresh the index of media files the vault's notes can embed.
 *
 * Kicked off without awaiting: the notes are what the UI is waiting on, and an
 * image that resolves a moment after the tree appears is invisible to the user.
 * Failures are already swallowed inside the scan — a missing index costs broken
 * images, never a failed workspace load.
 */
const refreshAttachmentIndex = (folderPath) => {
  if (!folderPath) {
    setAttachmentIndex([], null);
    return;
  }
  scanWorkspaceAttachments(folderPath, getIgnorePatterns()).then((files) => {
    // The workspace may have been switched while the walk was running.
    if (useNotesStore.getState().rootFolderPath === folderPath) {
      setAttachmentIndex(files, folderPath);
    }
  });
};

// Special ID for the Settings tab
export const SETTINGS_TAB_ID = "settings::special";

const normalizePath = (value) => (value ? value.replace(/\\/g, "/") : "");
const buildId = (type, path) => `${type}::${normalizePath(path)}`;
const buildViewId = () =>
  `view::${Date.now().toString(36)}::${Math.random().toString(36).slice(2, 8)}`;
// Display names drop the extension of every document kind, so `Q3 report.html`
// reads as "Q3 report". Ids stay path based, so a note and an HTML document
// with the same base name remain two items.
const stripExtension = (name) => stripDocumentExtension(name);
const sanitizeNoteTitle = (value) =>
  value
    ? value
        .replace(/[\\/:*?"<>|]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
const normalizeItemNameInput = (value) =>
  Array.from((value || "").normalize("NFC"))
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .trim();
const folderNameFromPath = (path) => {
  const normalized = normalizePath(path);
  if (!normalized) return path;
  const parts = normalized.split("/");
  return parts[parts.length - 1] || path;
};

const escapeHtmlText = (value) =>
  String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The smallest complete page a new HTML document starts as. */
export const buildHtmlDocumentTemplate = (title) => {
  const text = escapeHtmlText(title || "Untitled");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${text}</title>
</head>
<body>
  <h1>${text}</h1>
  <p>Start writing…</p>
</body>
</html>
`;
};

const stripCodeBlocks = (content) => {
  if (!content) return "";
  if (!/[`%]/.test(content)) return content;
  // Remove fenced code blocks, inline code, and Obsidian %%comments%%
  let stripped = content.replace(/```[\s\S]*?```/g, "");
  stripped = stripped.replace(/`[^`\n]+`/g, "");
  stripped = stripped.replace(/%%[\s\S]*?%%/g, "");
  return stripped;
};

// Unicode- and nested-tag aware hashtag extraction (supports `#یادداشت` and `#work/project`)
const INLINE_TAG_EXTRACT_RE = /(?:^|[\s([{،؛:])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu;

// Extract hashtags from markdown content
const extractTags = (content) => {
  if (!content) return [];
  const cleanContent = content.includes("#") ? stripCodeBlocks(content) : "";
  const tags = new Set();
  INLINE_TAG_EXTRACT_RE.lastIndex = 0;
  let match;

  while ((match = INLINE_TAG_EXTRACT_RE.exec(cleanContent)) !== null) {
    const tag = normalizeTagValue(match[1]);
    if (tag) tags.add(tag);
  }

  getNoteProperties(content).tags.forEach((tag) => {
    const normalized = normalizeTagValue(tag);
    if (normalized) tags.add(normalized);
  });

  return Array.from(tags).sort();
};

const normalizeTagValue = (value) => {
  const cleaned = String(value || "")
    .trim()
    .replace(/^#+/, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_/-]+/gu, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[-_/]+|[-_/]+$/g, "");
  return cleaned;
};

const replaceTagInContent = (content, sourceTag, targetTag = null) => {
  if (!content || !sourceTag) return content;

  const normalizedSource = normalizeTagValue(sourceTag);
  const normalizedTarget = targetTag ? normalizeTagValue(targetTag) : null;
  const tagRegex = /(^|[\s([{،؛:])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gmu;

  let changed = false;
  let next = content.replace(tagRegex, (full, prefix, tagName) => {
    if (normalizeTagValue(tagName) !== normalizedSource) {
      return full;
    }

    changed = true;
    if (!normalizedTarget) {
      return prefix;
    }

    return `${prefix}#${normalizedTarget}`;
  });

  // Also update YAML frontmatter `tags:` list if it contains sourceTag
  const props = getNoteProperties(next);
  if (props.hasFrontmatter && props.tags.some((t) => normalizeTagValue(t) === normalizedSource)) {
    const nextFmTags = [];
    const seen = new Set();
    for (const t of props.tags) {
      const norm = normalizeTagValue(t);
      const mapped = norm === normalizedSource ? normalizedTarget : t;
      if (mapped && !seen.has(normalizeTagValue(mapped))) {
        seen.add(normalizeTagValue(mapped));
        nextFmTags.push(mapped);
      }
    }
    next = mergeNoteProperties(next, { tags: nextFmTags });
    changed = true;
  }

  if (!changed) return content;
  return next;
};

const normalizeLinkTarget = (value) => (value ? value.trim().toLowerCase() : "");
const stripWikiFragment = (value = "") => {
  const hashIdx = value.indexOf("#");
  return (hashIdx >= 0 ? value.slice(0, hashIdx) : value).trim();
};
const buildNoteLinkKey = (name) => {
  const withoutHash = stripWikiFragment(String(name || ""));
  if (!withoutHash) return "";
  return normalizeLinkTarget(stripExtension(withoutHash).replace(/\\/g, "/").replace(/^\/+/, ""));
};

const extractWikiLinks = (content) => {
  if (!content || !content.includes("[[")) return [];

  const cleanContent = stripCodeBlocks(content);
  // Skip `![[...]]` embeds so embedded images/files are never counted as broken wikilinks.
  const wikiLinkRegex = /(?<!!)\[\[([^\]]+)\]\]/g;
  const links = [];
  const seen = new Set();
  let match;

  while ((match = wikiLinkRegex.exec(cleanContent)) !== null) {
    const inner = match[1].trim();
    if (!inner) continue;

    const pipeIdx = inner.indexOf("|");
    const targetRaw = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
    const aliasRaw = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : "";
    const withoutFragment = stripWikiFragment(targetRaw);
    // Local heading/block links (`[[#Heading]]`, `[[#^block]]`) stay within the current note.
    if (!withoutFragment) continue;

    const target = stripExtension(withoutFragment);
    if (!target) continue;

    const key = buildNoteLinkKey(target);
    // `[[Q3 report.html]]` asks for the HTML document even when a note shares
    // its name; a bare `[[Q3 report]]` prefers the note (see resolveLink).
    const kind = isHtmlPath(withoutFragment) ? "html" : null;
    const seenKey = `${key}\u0000${kind || ""}`;
    if (!key || seen.has(seenKey)) continue;

    seen.add(seenKey);
    links.push({
      key,
      target,
      alias: aliasRaw || null,
      ...(kind ? { kind } : {}),
    });
  }

  return links;
};

// HTML documents carry no wiki links, hashtags or front matter of their own:
// `#fff` in a stylesheet is not a tag, and a `---` is not a properties block.
const EMPTY_PROPERTIES = getNoteProperties("");

const htmlMetadata = (item) => ({
  ...item,
  kind: "html",
  linkKey: buildNoteLinkKey(item.name),
  links: [],
  tags: [],
  properties: EMPTY_PROPERTIES,
});

const ensureNoteMetadata = (item) => {
  if (!item || item.type !== "note") {
    return item;
  }
  if (isHtmlDocument(item)) return htmlMetadata(item);

  const linkKey = item.linkKey || buildNoteLinkKey(item.name);
  const links = item.links || extractWikiLinks(item.content);
  const tags = item.tags || extractTags(item.content);
  const properties = item.properties || getNoteProperties(item.content);

  return {
    ...item,
    linkKey,
    links,
    tags,
    properties,
  };
};

const recalculateNoteMetadata = (item) => {
  if (!item || item.type !== "note") {
    return item;
  }
  if (isHtmlDocument(item)) return htmlMetadata(item);

  return {
    ...item,
    linkKey: buildNoteLinkKey(item.name),
    links: extractWikiLinks(item.content),
    tags: extractTags(item.content),
    properties: getNoteProperties(item.content),
  };
};

const collectAncestorIds = (itemId, items) => {
  const result = [];
  const parentMap = new Map(items.map((item) => [item.id, item.parentId]));
  let current = itemId;
  const guard = new Set();
  while (current && parentMap.has(current)) {
    if (guard.has(current)) break;
    guard.add(current);
    const parent = parentMap.get(current);
    if (!parent) break;
    result.push(parent);
    current = parent;
  }
  return result;
};

const vaultIndexCache = new WeakMap();

const registerIndexKey = (index, key, kind, item, overwrite = false) => {
  if (!key) return;
  const entry = index.get(key) || { markdown: null, html: null };
  if (overwrite || !entry[kind]) {
    entry[kind] = item;
  }
  index.set(key, entry);
};

/** Every key a wiki link can reach `item` by, its own name first. */
const linkKeysOf = (item, normalizedRoot) => {
  const bareKey = item.linkKey || buildNoteLinkKey(item.name);
  const keys = [bareKey];
  if (!item.filePath) return keys;
  const normFile = normalizePath(item.filePath);
  let rel = normFile;
  if (normalizedRoot && normFile.toLowerCase().startsWith(`${normalizedRoot}/`)) {
    rel = normFile.slice(normalizedRoot.length + 1);
  }
  // Relative vault path & suffix subpaths (`sub/note` for `a/b/sub/note`),
  // which is how Obsidian writes `[[Folder/Sub/Note]]`.
  const relNoExt = stripExtension(rel).toLowerCase();
  if (relNoExt && relNoExt !== bareKey) {
    keys.push(relNoExt);
    const parts = relNoExt.split("/");
    for (let s = 1; s < parts.length - 1; s++) keys.push(parts.slice(s).join("/"));
  }
  return keys;
};

const sameJson = (a, b) => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Carry the index over to `nextItems`, where `next` stands in for `previous`
 * and says the same things about itself: only its text is new.
 *
 * Every pause in typing puts a new `items` array in the store. Rebuilding an
 * index of the whole vault for it, backlinks and all, was most of what a pause
 * cost in a large vault. When the note's name, place, links and aliases are
 * unchanged the index is too, except for the object standing for that note.
 */
const carryVaultIndexes = (items, nextItems, previous, next) => {
  const cached = vaultIndexCache.get(items);
  if (!cached || !previous || !next) return;
  if (
    previous.id !== next.id ||
    previous.type !== next.type ||
    previous.name !== next.name ||
    previous.linkKey !== next.linkKey ||
    previous.filePath !== next.filePath ||
    previous.parentId !== next.parentId ||
    previous.order !== next.order ||
    !Array.isArray(previous.links) ||
    !sameJson(previous.links, next.links) ||
    !sameJson(previous.properties?.aliases, next.properties?.aliases)
  ) {
    return;
  }

  const { indexes, rootFolderPath } = cached;
  const swap = (list) => {
    const at = list ? list.indexOf(previous) : -1;
    if (at !== -1) list[at] = next;
  };
  indexes.itemById.set(next.id, next);
  swap(indexes.childrenByParentId.get(next.parentId ?? null));

  const normalizedRoot = rootFolderPath ? normalizePath(rootFolderPath).toLowerCase() : "";
  const kind = documentKindOf(next) === "html" ? "html" : "markdown";
  const aliases = Array.isArray(next.properties?.aliases) ? next.properties.aliases : [];
  for (const key of [...linkKeysOf(next, normalizedRoot), ...aliases.map(buildNoteLinkKey)]) {
    const entry = indexes.linkIndex.get(key);
    if (entry?.[kind] === previous) entry[kind] = next;
  }
  for (const link of next.links) {
    const target = resolveLink(indexes.linkIndex, link);
    if (target) swap(indexes.backlinksById.get(target.id));
  }
  // The old array is on its way out; two arrays must not share one index.
  vaultIndexCache.delete(items);
  vaultIndexCache.set(nextItems, cached);
};

/**
 * Memoized O(N) vault index built ONCE per `items` array reference.
 * Gives O(1) lookups for:
 * - `itemById`
 * - `childrenByParentId`
 * - `linkIndex` (bare name, vault-relative paths & suffixes, frontmatter aliases)
 * - `backlinksById` and `backlinkCountById`
 */
export const getVaultIndexes = (items, rootFolderPath = null) => {
  if (!Array.isArray(items)) {
    return {
      itemById: new Map(),
      childrenByParentId: new Map(),
      linkIndex: new Map(),
      backlinksById: new Map(),
      backlinkCountById: new Map(),
    };
  }
  const cached = vaultIndexCache.get(items);
  if (cached && cached.rootFolderPath === rootFolderPath) {
    return cached.indexes;
  }

  const itemById = new Map();
  const childrenByParentId = new Map();
  const linkIndex = new Map();
  const normalizedRoot = rootFolderPath ? normalizePath(rootFolderPath).toLowerCase() : "";

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    itemById.set(item.id, item);

    const pKey = item.parentId ?? null;
    let children = childrenByParentId.get(pKey);
    if (!children) {
      children = [];
      childrenByParentId.set(pKey, children);
    }
    children.push(item);

    if (item.type !== "note") continue;
    const kind = documentKindOf(item) === "html" ? "html" : "markdown";

    for (const key of linkKeysOf(item, normalizedRoot)) {
      registerIndexKey(linkIndex, key, kind, item);
    }
  }

  // 3. Frontmatter aliases (registered after primary names so real note names take precedence)
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type !== "note") continue;
    const aliases = item.properties?.aliases;
    if (!Array.isArray(aliases) || aliases.length === 0) continue;
    const kind = documentKindOf(item) === "html" ? "html" : "markdown";
    for (let a = 0; a < aliases.length; a++) {
      const aliasKey = buildNoteLinkKey(aliases[a]);
      if (aliasKey) {
        registerIndexKey(linkIndex, aliasKey, kind, item, false);
      }
    }
  }

  // 4. Precompute backlinks for every note in one O(N) pass (fixes O(V*N) in sidebar TreeItem!)
  const backlinksById = new Map();
  const backlinkCountById = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type !== "note") continue;
    const links = Array.isArray(item.links) ? item.links : extractWikiLinks(item.content);
    if (!links || links.length === 0) continue;
    const seenTargets = new Set();
    for (let j = 0; j < links.length; j++) {
      const target = resolveLink(linkIndex, links[j]);
      if (!target || target.id === item.id || seenTargets.has(target.id)) continue;
      seenTargets.add(target.id);
      let list = backlinksById.get(target.id);
      if (!list) {
        list = [];
        backlinksById.set(target.id, list);
      }
      list.push(item);
    }
  }
  const collator = new Intl.Collator();
  for (const [id, list] of backlinksById.entries()) {
    list.sort((a, b) => collator.compare(a.name, b.name));
    backlinkCountById.set(id, list.length);
  }

  const indexes = {
    itemById,
    childrenByParentId,
    linkIndex,
    backlinksById,
    backlinkCountById,
  };
  vaultIndexCache.set(items, { rootFolderPath, indexes });
  return indexes;
};

/**
 * key → { markdown, html }: the note and the HTML document a wiki link key
 * can name. First item of each kind wins, matching the old first-match rule.
 */
const buildLinkIndex = (items, rootFolderPath = null) =>
  getVaultIndexes(items, rootFolderPath).linkIndex;

/**
 * What a link resolves to. `[[X.html]]` only ever names an HTML document; a
 * bare `[[X]]` names the note called X, or the HTML document when there is no
 * such note.
 */
const resolveLink = (index, link) => {
  const entry = index.get(link?.key);
  if (!entry) return null;
  if (link.kind === "html") return entry.html;
  return entry.markdown || entry.html;
};

/** Rewrite incoming `[[oldName...]]` wikilinks to `[[newName...]]` in markdown content. */
const rewriteWikiLinkTargetInContent = (content, oldName, newName) => {
  if (!content || !oldName || !newName) return content;
  const oldLower = buildNoteLinkKey(oldName);
  if (!oldLower || oldLower === buildNoteLinkKey(newName)) return content;

  let changed = false;
  const next = content.replace(/(?<!!)\[\[([^\]]+)\]\]/g, (full, inner) => {
    const pipeIdx = inner.indexOf("|");
    const targetRaw = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
    const aliasPart = pipeIdx >= 0 ? inner.slice(pipeIdx) : "";
    const hashIdx = targetRaw.indexOf("#");
    const notePart = (hashIdx >= 0 ? targetRaw.slice(0, hashIdx) : targetRaw).trim();
    const fragPart = hashIdx >= 0 ? targetRaw.slice(hashIdx) : "";

    const noteLower = buildNoteLinkKey(notePart);
    if (noteLower === oldLower) {
      changed = true;
      return `[[${newName}${fragPart}${aliasPart}]]`;
    }
    // Path-qualified link ending in `/oldName`
    if (notePart.includes("/")) {
      const lastSlash = notePart.lastIndexOf("/");
      const leaf = notePart.slice(lastSlash + 1);
      if (buildNoteLinkKey(leaf) === oldLower) {
        changed = true;
        return `[[${notePart.slice(0, lastSlash + 1)}${newName}${fragPart}${aliasPart}]]`;
      }
    }
    return full;
  });
  return changed ? next : content;
};

let lastDeletedClearTimer = null;

const createNameReservationSet = (names) => {
  const result = new Set();
  names.filter(Boolean).forEach((name) => result.add(name.toLowerCase()));
  return result;
};

const reserveUniqueName = (baseName, reservedNames) => {
  let candidate = baseName;
  let counter = 1;
  while (reservedNames.has(candidate.toLowerCase())) {
    candidate = `${baseName} ${counter}`;
    counter += 1;
  }
  reservedNames.add(candidate.toLowerCase());
  return candidate;
};

const pendingWriteTimers = new Map();
const pendingMetadataTimers = new Map();

const scheduleMetadataUpdate = (noteId) => {
  const existing = pendingMetadataTimers.get(noteId);
  if (existing) {
    clearTimeout(existing);
  }

  const timer = setTimeout(() => {
    try {
      const state = useNotesStore.getState();
      state.updateNoteMetadata(noteId);
    } catch (error) {
      console.error("Failed to update note metadata:", error);
    } finally {
      pendingMetadataTimers.delete(noteId);
    }
  }, 1000); // Wait 1 second after typing stops

  pendingMetadataTimers.set(noteId, timer);
};

const cancelPendingNoteWrite = (filePath) => {
  if (!filePath) return;
  const key = normalizePath(filePath);
  const timer = pendingWriteTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    pendingWriteTimers.delete(key);
  }
};

const cancelAllPendingNoteWrites = () => {
  pendingWriteTimers.forEach((timer) => {
    clearTimeout(timer);
  });
  pendingWriteTimers.clear();
};

// ── Auto-save scheduling ──────────────────────────────────────────
// This lives in the store rather than in the editor component on purpose. When
// it was a `useEffect`, its cleanup ran on every note switch and cancelled the
// pending write — so switching tabs within the delay window left the note dirty
// and the file on disk stale. The store outlives any mounted editor, so a note
// you have navigated away from still reaches disk.

const getSaveMode = () => normalizeSaveMode(useSettingsStore.getState().saveMode);

const getAutosaveDelay = () => {
  const delay = useSettingsStore.getState().autosaveDelay;
  return Number.isFinite(delay) && delay > 0 ? delay : 2000;
};

/** Writes that have been started but not yet settled, keyed by normalized path. */
const inFlightSaves = new Map();

/**
 * The editor keeps the text you are typing in local component state and pushes
 * it into the store on a short debounce, so a keystroke does not re-render the
 * tree. That means the store can briefly be a few characters behind the screen
 * — and a save fired from outside the editor (leaving the window, quitting)
 * would write those stale bytes. The mounted editor registers a flusher here,
 * and every save path drains it first.
 */
// A set rather than one slot: the markdown editor and an HTML document's
// editor can both be mounted (the latter inside the former), and each holds
// its own unpushed edits.
const pendingEditFlushers = new Set();

export const registerPendingEditFlusher = (flush) => {
  pendingEditFlushers.add(flush);
  return () => {
    pendingEditFlushers.delete(flush);
  };
};

const drainPendingEditorEdits = () => {
  for (const flush of pendingEditFlushers) {
    try {
      flush();
    } catch (error) {
      console.error("Failed to flush pending editor edits:", error);
    }
  }
};

/** Scratch buffers currently being turned into files, so it happens once. */
const materializingScratchIds = new Set();

/**
 * Give a scratch buffer a real file so auto-save has somewhere to write.
 *
 * A note that exists only in memory is the one place saving would still be the
 * user's problem, so the first thing typed into one turns it into an ordinary
 * Markdown file in the vault — the same thing New Note does, just deferred
 * until there is something worth keeping. With no vault open there is nowhere
 * to put it, and the buffer stays in memory until it is saved by hand.
 */
const materializeScratchNote = (noteId) => {
  if (materializingScratchIds.has(noteId)) return;
  if (getSaveMode() !== "auto") return;

  const state = useNotesStore.getState();
  if (!state.rootFolderPath || !state.rootFolderId) return;

  const note = state.items.find((item) => item.id === noteId && item.type === "note");
  if (!note || note.filePath) return;
  // An empty buffer is not yet a note; naming a file after nothing is worse
  // than waiting for the first keystroke.
  if (!(note.content || "").trim()) return;

  materializingScratchIds.add(noteId);

  (async () => {
    try {
      const current = useNotesStore.getState();
      const rootPath = current.rootFolderPath;
      if (!rootPath) return;

      const siblings = current.items.filter(
        (entry) => entry.parentId === current.rootFolderId && entry.type === "note"
      );
      const reserved = createNameReservationSet(siblings.map((entry) => entry.name));
      // The note's own name is whatever the buffer was called ("Untitled"),
      // which is exactly what Obsidian uses until you rename it.
      const desiredBase = sanitizeNoteTitle(note.name) || "Untitled";

      let candidate = reserveUniqueName(desiredBase, reserved);
      let attempt = 0;
      while (attempt < 100) {
        try {
          const newPath = await createMarkdownFileOnDisk(
            rootPath,
            `${candidate}.md`,
            note.content || ""
          );
          useNotesStore.getState().updateNotePath(noteId, newPath);
          // Keystrokes that landed while the file was being created are still
          // only in memory, and the file was written from the older snapshot.
          scheduleAutoSave(buildId("note", newPath), newPath);
          return;
        } catch (error) {
          if (error?.message && /exists/i.test(error.message)) {
            candidate = reserveUniqueName(desiredBase, reserved);
            attempt += 1;
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      // Not fatal: the buffer keeps its text and stays saveable by hand.
      console.error("Failed to turn scratch note into a file:", error);
    } finally {
      materializingScratchIds.delete(noteId);
    }
  })();
};

/**
 * Schedule `noteId` to be written after the configured idle delay. Repeated
 * calls (i.e. every keystroke) push the write out; the note is written once,
 * once typing stops.
 */
const scheduleAutoSave = (noteId, filePath) => {
  if (!filePath || getSaveMode() !== "auto") return;
  const key = normalizePath(filePath);
  cancelPendingNoteWrite(filePath);

  const timer = setTimeout(() => {
    pendingWriteTimers.delete(key);
    // Failures surface through the store's `saveError`; there is no user
    // gesture here to attach a rejection to.
    useNotesStore
      .getState()
      .saveNoteToDisk(noteId)
      .catch(() => {});
  }, getAutosaveDelay());

  pendingWriteTimers.set(key, timer);
};

/**
 * Write whatever is unsaved in these notes and in the notes inside these
 * folders, before something reads them back from disk. A failed write throws,
 * which stops the rename or move that asked, with nothing lost.
 */
const settleUnsaved = async (ids) => {
  drainPendingEditorEdits();
  const { items, dirtyNoteIds, saveNoteToDisk } = useNotesStore.getState();
  const dirty = new Set(dirtyNoteIds);
  for (const id of new Set(ids)) {
    const item = items.find((entry) => entry.id === id);
    if (!item?.filePath) continue;
    const folder = item.type === "folder" ? `${normalizePath(item.filePath)}/` : null;
    for (const note of items) {
      if (note.type !== "note" || !note.filePath || !dirty.has(note.id)) continue;
      if (note.id === id || (folder && normalizePath(note.filePath).startsWith(folder))) {
        await saveNoteToDisk(note.id, { forceSnapshot: true });
      }
    }
  }
};

// ── Notes on the move ─────────────────────────────────────────────
// A note's id is its path, so for a moment during a rename there are people
// holding the old id: the editor, a timer, a save. These keep them on the note.

/** Old id → new id, for whoever still asks by the old one. */
const movedIds = new Map();
/** Renames and moves the disk is busy with, by the id the note had. */
const movesInFlight = new Map();
/** Counts paths made and changed, so a scan can tell one was under it. */
let pathEpoch = 0;

const currentIdOf = (noteId) => {
  const { items } = useNotesStore.getState();
  let id = noteId;
  for (let hops = 0; hops < 10; hops++) {
    if (items.some((item) => item.id === id)) return id;
    if (!movedIds.has(id)) break;
    id = movedIds.get(id);
  }
  return noteId;
};

/** An id that is a note again leads nowhere else, whoever had it before. */
const idsInUse = (items) => {
  for (const item of items) movedIds.delete(item.id);
};

/**
 * Move a note's file and, the moment the disk answers, the note itself. No scan
 * stands in between: a letter typed during one used to go to the old path.
 */
const relocateNote = async (noteId, work, changes) => {
  // Until no write runs: one that began as the last one settled would land
  // after the move and leave a copy of the note at the old path.
  for (;;) {
    await settleUnsaved([noteId]);
    const note = useNotesStore.getState().items.find((item) => item.id === noteId);
    const save = inFlightSaves.get(normalizePath(note?.filePath));
    if (!save) break;
    await save.promise.catch(() => {});
  }
  const task = (async () => {
    const newPath = await work();
    drainPendingEditorEdits();
    useNotesStore.getState().updateNotePath(noteId, newPath, changes(newPath));
    return newPath;
  })();
  movesInFlight.set(noteId, task);
  try {
    return await task;
  } finally {
    movesInFlight.delete(noteId);
  }
};

// ── Writes a scan may have missed ─────────────────────────────────
// A scan answers with files as they were when it read them. A save that ends
// while it runs is newer than what it brings back.
let writeCount = 0;
const lastWrites = new Map();
const noteWritten = (filePath) => {
  writeCount += 1;
  lastWrites.set(normalizePath(filePath), writeCount);
};

const cancelAllPendingMetadataUpdates = () => {
  pendingMetadataTimers.forEach((timer) => {
    clearTimeout(timer);
  });
  pendingMetadataTimers.clear();
};

/**
 * The notes we hold text for, keyed by normalized path.
 *
 * The workspace refresh runs on *every* watcher event — including the ones
 * Marky's own saves produce — and it used to re-read every file in the vault
 * each time. Comparing the scan's `modified`/`size` against what we already
 * hold turns that into reading only what actually changed.
 *
 * Whether a file is reused is decided where the scan is asked for, by the stats
 * sent along (`buildKnownFiles`). Once an entry says "as you have it", what we
 * have is the answer, stats or no stats: anything else would empty the note.
 */
const buildReusableContentMap = (previousItems = []) => {
  const map = new Map();
  for (const item of previousItems) {
    if (item.type !== "note" || !item.normalizedPath) continue;
    if (item.content == null) continue;
    map.set(item.normalizedPath, item);
  }
  return map;
};

/**
 * The stats for notes we already hold content for, in the shape the Rust bulk
 * read expects. Sending these lets it skip re-reading files that cannot have
 * changed and return `content: null` for them instead.
 */
const buildKnownFiles = (items = []) =>
  items
    .filter(
      (item) =>
        item.type === "note" && item.filePath && item.content != null && item.modified && item.size
    )
    .map((item) => ({ path: item.filePath, modified: item.modified, size: item.size }));

const buildItemsFromFolderData = async (
  { folderPath, folderName, files },
  onProgress,
  previousItems = []
) => {
  const reusable = buildReusableContentMap(previousItems);
  const now = new Date().toISOString();
  const normalizedRoot = normalizePath(folderPath);
  const rootId = buildId("folder", folderPath);
  const inferredName = folderName || folderNameFromPath(folderPath);
  const items = [
    {
      id: rootId,
      name: inferredName,
      parentId: null,
      type: "folder",
      filePath: folderPath,
      normalizedPath: normalizedRoot,
      content: null,
      createdAt: now,
    },
  ];

  const pathToId = new Map([[normalizedRoot, rootId]]);

  // One collator for the whole sort: `localeCompare` sets one up per call,
  // which on a few thousand paths takes longer than the sort does.
  const collator = new Intl.Collator();
  const sortedEntries = files
    .map((entry) => ({ entry, key: entry.path.toLowerCase() }))
    .sort((a, b) => {
      if (a.entry.is_dir !== b.entry.is_dir) return a.entry.is_dir ? -1 : 1;
      return collator.compare(a.key, b.key);
    })
    .map(({ entry }) => entry);

  // Contents arrive with the walk, in the same payload. An entry whose
  // `content` is null was unchanged since we last read it, so the cached copy
  // stands — that is what keeps a single save from re-reading the whole vault.
  // Anything still missing (a file that appeared without stats, or a read that
  // failed on the Rust side) falls back to empty rather than blocking the load.
  const noteContentMap = new Map();
  const noteEntries = sortedEntries.filter((entry) => !entry.is_dir);
  const total = noteEntries.length;

  for (const entry of noteEntries) {
    if (entry.content != null) {
      noteContentMap.set(entry.path, entry.content);
    } else {
      const cached = reusable.get(normalizePath(entry.path));
      noteContentMap.set(entry.path, cached ? cached.content : "");
    }
  }
  // Once, not per batch: nothing can paint while this runs, and every report
  // is a store update that saves the vault's outline again.
  if (total > 0) onProgress?.({ current: total, total, phase: "Loading notes" });

  sortedEntries.forEach((entry) => {
    const normalizedEntry = normalizePath(entry.path);
    const parentNormalized = normalizedEntry.split("/").slice(0, -1).join("/");
    const parentId = pathToId.get(parentNormalized) || rootId;

    if (entry.is_dir) {
      const folderId = buildId("folder", entry.path);
      items.push({
        id: folderId,
        name: entry.name,
        parentId,
        type: "folder",
        filePath: entry.path,
        normalizedPath: normalizedEntry,
        content: null,
        createdAt: now,
      });
      pathToId.set(normalizedEntry, folderId);
    } else {
      const noteId = buildId("note", entry.path);
      const cached = reusable.get(normalizedEntry);
      const noteContent = noteContentMap.get(entry.path) || "";
      const isUnchanged = entry.content == null && cached && cached.content != null;
      // Stats vouch for a text. Ours, kept over a file with other stats, is not
      // what they were taken from, and zeros have the next scan read the file.
      const isOther =
        isUnchanged && (cached.modified !== entry.modified || cached.size !== entry.size);
      items.push({
        id: noteId,
        name: stripExtension(entry.name),
        parentId,
        type: "note",
        kind: documentKindFromPath(entry.path),
        filePath: entry.path,
        normalizedPath: normalizedEntry,
        content: noteContent,
        createdAt: isUnchanged && cached.createdAt ? cached.createdAt : now,
        updatedAt: isUnchanged && cached.updatedAt ? cached.updatedAt : now,
        linkKey: isUnchanged && cached.linkKey ? cached.linkKey : buildNoteLinkKey(entry.name),
        links:
          isUnchanged && cached.links
            ? cached.links
            : isHtmlPath(entry.path)
              ? []
              : extractWikiLinks(noteContent),
        tags: isUnchanged && cached.tags ? cached.tags : undefined,
        properties: isUnchanged && cached.properties ? cached.properties : undefined,
        // Carried so the next refresh can tell whether this file changed.
        modified: isOther ? 0 : entry.modified,
        size: isOther ? 0 : entry.size,
      });
    }
  });

  return { items, rootId };
};

const resolveFolderPath = (folderId, items, rootFolderPath) => {
  if (!folderId) return rootFolderPath;
  const folder = items.find((item) => item.id === folderId && item.type === "folder");
  return folder ? folder.filePath : null;
};

const useNotesStore = create(
  persist(
    (set, get) => ({
      items: [],
      currentNoteId: null,
      openNoteIds: [], // Currently open tabs
      dirtyNoteIds: [], // Notes not yet written to disk (not persisted)
      recoveredDrafts: {}, // { [noteId]: { filePath, recoveredAt, savedAt } }
      saveError: null, // { noteId, message } — last write that failed
      lastSavedAt: null, // ISO timestamp of the most recent successful write
      sidebarWidth: 280, // Saved sidebar width
      editorSplitRatio: 50, // Saved split ratio percentage
      expandedFolders: [],
      rootFolderPath: null,
      rootFolderId: null,
      isLoading: false,
      loadingProgress: null, // { current: number, total: number, phase: string }
      lastDeletedSnapshot: null, // { items: Array<{filePath, content, type, name, parentPath}> }
      recentNotes: [], // Array of {id, name, filePath, lastOpenedAt}
      pinnedNotes: [], // Array of note IDs that are pinned
      selectedTags: [], // Array of tag strings for filtering
      savedWorkspaceViews: [], // Array of saved sidebar search/tag/sort view presets
      customTemplates: [], // Array of {id, name, icon, description, content}
      scheduledNotes: [], // Array of scheduled note configurations
      recentWorkspaces: [], // Array of { path, name, lastOpenedAt }

      // A one-shot "show me this row" request. Creating a folder deep in a big
      // vault used to leave you looking at the same screen with no sign
      // anything had happened; the sidebar watches this and scrolls the new row
      // into view. The nonce makes two creations in a row two separate events.
      revealRequest: null,
      // `options.rename` asks the sidebar to drop the new row straight into its
      // inline name field (VS Code explorer behavior) instead of just marking it.
      revealItem: (id, options = {}) =>
        set({
          revealRequest: id ? { id, nonce: Date.now(), rename: Boolean(options.rename) } : null,
        }),
      clearReveal: () => set({ revealRequest: null }),

      setRootFolder: async (folderData) => {
        set({ isLoading: true, loadingProgress: null });
        await ensureDraftsHydrated();
        // Callers hand over the folder's identity; reading it happens here so
        // the user's ignore patterns are applied on the very first open too.
        const files =
          folderData.files ??
          (await readWorkspaceFiles(folderData.folderPath, getIgnorePatterns()));
        const { items: fsItems, rootId } = await buildItemsFromFolderData(
          { ...folderData, files },
          (progress) => {
            set({ loadingProgress: progress });
          }
        );
        const previousItems = get().items;
        const scannedPaths = new Set(
          fsItems.filter((item) => item.normalizedPath).map((item) => item.normalizedPath)
        );
        // Keep unsaved scratch buffers and loose files (and their tabs) when a
        // vault is opened, so opening a workspace doesn't close what you're editing.
        const preservedItems = previousItems.filter(
          (item) => !item.filePath || (item.isLoose && !scannedPaths.has(item.normalizedPath))
        );
        const preservedIds = new Set(preservedItems.map((item) => item.id));
        const combinedItems = [...fsItems, ...preservedItems].map(ensureNoteMetadata);
        idsInUse(combinedItems);
        set((current) => ({
          rootFolderPath: folderData.folderPath,
          rootFolderId: rootId,
          items: combinedItems,
          currentNoteId: preservedIds.has(current.currentNoteId) ? current.currentNoteId : null,
          openNoteIds: current.openNoteIds.filter((id) => preservedIds.has(id)),
          expandedFolders: [rootId],
          isLoading: false,
          loadingProgress: null,
        }));

        // Record in recent workspaces (most-recent first, capped at 10)
        const workspacePath = normalizePath(folderData.folderPath);
        const workspaceName =
          folderData.folderName || workspacePath.split("/").pop() || workspacePath;
        set((state) => {
          const filtered = state.recentWorkspaces.filter(
            (ws) => normalizePath(ws.path) !== workspacePath
          );
          return {
            recentWorkspaces: [
              {
                path: folderData.folderPath,
                name: workspaceName,
                lastOpenedAt: new Date().toISOString(),
              },
              ...filtered,
            ].slice(0, 10),
          };
        });

        return rootId;
      },

      loadFolderFromSystem: (folderData) => get().setRootFolder(folderData),

      // Rebuild the index of embeddable media in the workspace. Called when the
      // workspace changes — including the restore on launch, which never goes
      // through `setRootFolder` because the tree is rehydrated from storage.
      refreshAttachmentIndex: () => refreshAttachmentIndex(get().rootFolderPath),

      refreshRootFromDisk: async (options = {}) => {
        const { focusPath, ensureExpandedPath, silent = false } = options;
        const { rootFolderPath } = get();
        if (!rootFolderPath) return [];

        // `silent` keeps the tree mounted (no loading spinner) so the sidebar
        // scroll position survives in-place refreshes like drag-moves.
        if (!silent) set({ isLoading: true, loadingProgress: null });
        try {
          // Drafts must be in memory before the item map below reads them
          // synchronously; a no-op once hydrated.
          await ensureDraftsHydrated();
          let files;
          let epoch;
          let writesBefore;
          do {
            // A rename under a scan leaves it with a file that is not there any
            // more, so it is asked again.
            epoch = pathEpoch;
            writesBefore = writeCount;
            files = await readWorkspaceFiles(
              rootFolderPath,
              getIgnorePatterns(),
              buildKnownFiles(get().items)
            );
            // A move the disk has made and the store has not: the note is still
            // under its old id, and its unsaved letters with it.
            while (movesInFlight.size > 0) {
              await Promise.allSettled(movesInFlight.values());
            }
          } while (epoch !== pathEpoch);

          // The store as it is now. The scan took time, and people type.
          const state = get();
          if (state.rootFolderPath !== rootFolderPath) return state.items;
          const folderData = {
            folderPath: rootFolderPath,
            folderName: folderNameFromPath(rootFolderPath),
            // A file saved while the scan ran: what we wrote is newer than what
            // it read, and `null` means "as we have it".
            files: files.map((entry) => {
              const path = normalizePath(entry.path);
              const isNewer =
                entry.content != null &&
                lastWrites.get(path) > writesBefore &&
                state.items.some((item) => item.normalizedPath === path && item.content != null);
              return isNewer ? { ...entry, content: null } : entry;
            }),
          };
          const previousItems = state.items;
          const { items: fsItems, rootId } = await buildItemsFromFolderData(
            folderData,
            silent
              ? undefined
              : (progress) => {
                  set({ loadingProgress: progress });
                },
            previousItems
          );
          // Paths that the fresh disk scan already covers — used to avoid keeping a
          // duplicate loose entry for a file that now lives inside the vault.
          const scannedPaths = new Set(
            fsItems.filter((item) => item.normalizedPath).map((item) => item.normalizedPath)
          );
          // Preserve unsaved scratch buffers (no filePath) and loose files opened
          // from outside the vault, so a rescan/refresh never wipes them.
          const ephemeralItems = previousItems.filter(
            (item) => !item.filePath || (item.isLoose && !scannedPaths.has(item.normalizedPath))
          );
          // Preserve manual sibling order (set by drag-reorder) across disk refreshes.
          const previousOrderById = new Map(
            previousItems
              .filter((item) => item.order !== undefined)
              .map((item) => [item.id, item.order])
          );
          const previousNotesById = new Map(
            previousItems.filter((item) => item.type === "note").map((item) => [item.id, item])
          );
          const dirtyNoteIdsSet = new Set(state.dirtyNoteIds);
          const nextRecoveredDrafts = {};
          const recoveredDirtyIds = new Set(state.dirtyNoteIds);

          const combinedItems = fsItems
            .map((item) => {
              const draftEntry = item.type === "note" ? getDraftCacheEntry(item.filePath) : null;

              if (
                item.type === "note" &&
                draftEntry &&
                draftEntry.content !== (item.content || "")
              ) {
                nextRecoveredDrafts[item.id] = {
                  filePath: item.filePath,
                  recoveredAt: new Date().toISOString(),
                  savedAt: draftEntry.updatedAt,
                };
                recoveredDirtyIds.add(item.id);
                return ensureNoteMetadata({
                  ...item,
                  content: draftEntry.content,
                  updatedAt: draftEntry.updatedAt || item.updatedAt || new Date().toISOString(),
                });
              }

              // A note with edits not yet on disk keeps the editor's text. The
              // pending write is what disk is about to say anyway, usually
              // within a couple of seconds — reloading here would yank text out
              // from under whoever is typing.
              if (item.type === "note" && dirtyNoteIdsSet.has(item.id)) {
                const previousNote = previousNotesById.get(item.id);
                if (previousNote) {
                  return ensureNoteMetadata({
                    ...item,
                    content: previousNote.content || "",
                    updatedAt: previousNote.updatedAt,
                  });
                }
              }

              if (item.type === "note") {
                return ensureNoteMetadata({
                  ...item,
                });
              }
              return ensureNoteMetadata(item);
            })
            .concat(ephemeralItems.map(ensureNoteMetadata))
            .map((item) =>
              previousOrderById.has(item.id)
                ? { ...item, order: previousOrderById.get(item.id) }
                : item
            );
          const validFolderIds = new Set(
            combinedItems.filter((item) => item.type === "folder").map((item) => item.id)
          );
          const expandedSet = new Set(
            state.expandedFolders.filter((folderId) => validFolderIds.has(folderId))
          );
          expandedSet.add(rootId);

          const applyExpand = (path) => {
            if (!path) return;
            const folderId = buildId("folder", path);
            if (!validFolderIds.has(folderId)) return;
            expandedSet.add(folderId);
            collectAncestorIds(folderId, combinedItems).forEach((ancestor) => {
              if (validFolderIds.has(ancestor)) {
                expandedSet.add(ancestor);
              }
            });
          };

          applyExpand(ensureExpandedPath);

          const findItemById = (id) => combinedItems.find((item) => item.id === id);
          let currentNoteId = state.currentNoteId;
          let openNoteIds = state.openNoteIds.filter(
            (id) => id === SETTINGS_TAB_ID || findItemById(id)
          );

          if (focusPath) {
            const normalizedFocus = normalizePath(focusPath);
            const target = combinedItems.find((item) => item.normalizedPath === normalizedFocus);
            if (target && target.type === "note") {
              currentNoteId = target.id;
              if (!state.openNoteIds.includes(target.id)) {
                openNoteIds = [...openNoteIds, target.id];
              }
            } else if (currentNoteId && !findItemById(currentNoteId)) {
              currentNoteId = null;
            }
          } else if (currentNoteId && !findItemById(currentNoteId)) {
            currentNoteId = null;
          }

          idsInUse(combinedItems);
          set({
            items: combinedItems,
            rootFolderId: rootId,
            expandedFolders: Array.from(expandedSet),
            currentNoteId,
            openNoteIds,
            dirtyNoteIds: Array.from(recoveredDirtyIds),
            recoveredDrafts: nextRecoveredDrafts,
          });

          // Images added or removed outside Marky show up on the same refresh
          // the watcher already triggers for notes.
          refreshAttachmentIndex(rootFolderPath);

          return combinedItems;
        } finally {
          if (!silent) set({ isLoading: false, loadingProgress: null });
        }
      },

      createFolder: async (parentId = null) => {
        const state = get();
        const { rootFolderPath, rootFolderId } = state;

        if (!rootFolderPath || !rootFolderId) {
          throw new Error("Select a workspace folder before creating new folders.");
        }

        const resolvedParentId = parentId || rootFolderId;
        const parentPath = resolveFolderPath(resolvedParentId, state.items, rootFolderPath);
        if (!parentPath) {
          throw new Error("Parent folder not found");
        }

        const folderSiblings = state.items.filter(
          (entry) => entry.parentId === resolvedParentId && entry.type === "folder"
        );
        const reservedFolderNames = createNameReservationSet(
          folderSiblings.map((entry) => entry.name)
        );
        let candidateName = reserveUniqueName("New Folder", reservedFolderNames);
        let attempt = 0;
        let lastError = null;
        while (attempt < 100) {
          try {
            const newPath = await createFolderOnDisk(parentPath, candidateName);
            await get().refreshRootFromDisk({
              ensureExpandedPath: parentPath,
              focusPath: newPath,
            });
            const folderId = buildId("folder", newPath);
            // A new folder opens nothing, so without this there is no feedback
            // that it exists — least of all when it lands off-screen. Naming
            // it right away finishes the gesture the way explorers do.
            get().revealItem(folderId, { rename: true });
            return folderId;
          } catch (error) {
            lastError = error;
            if (error?.message && /exists/i.test(error.message)) {
              candidateName = reserveUniqueName("New Folder", reservedFolderNames);
              attempt += 1;
              continue;
            }
            throw error;
          }
        }

        throw lastError || new Error("Unable to create folder");
      },

      createNote: async (parentId = null, templateContent = null, noteName = null) => {
        const state = get();
        const { rootFolderPath, rootFolderId } = state;

        if (!rootFolderPath || !rootFolderId) {
          throw new Error("Select a workspace folder before creating new notes.");
        }

        const resolvedParentId = parentId || rootFolderId;
        const parentPath = resolveFolderPath(resolvedParentId, state.items, rootFolderPath);
        if (!parentPath) {
          throw new Error("Parent folder not found");
        }

        // Only notes compete for a note's name: an HTML document called the
        // same is a different file (`.html`), and stays its own item.
        const noteSiblings = state.items.filter(
          (entry) =>
            entry.parentId === resolvedParentId && entry.type === "note" && !isHtmlDocument(entry)
        );
        const reservedNoteNames = createNameReservationSet(noteSiblings.map((entry) => entry.name));
        const desiredBase = sanitizeNoteTitle(noteName) || "New Note";
        let noteBaseName = reserveUniqueName(desiredBase, reservedNoteNames);
        let attempt = 0;
        let lastError = null;
        let newPath = null;

        // Use template content or default
        const initialContent =
          templateContent !== null && templateContent !== undefined
            ? templateContent
            : `# ${noteBaseName}\n\nStart writing...`;

        while (attempt < 100) {
          const fileName = `${noteBaseName}.md`;

          try {
            newPath = await createMarkdownFileOnDisk(parentPath, fileName, initialContent);
            pathEpoch += 1;
            break;
          } catch (error) {
            lastError = error;
            if (error?.message && /exists/i.test(error.message)) {
              noteBaseName = reserveUniqueName("New Note", reservedNoteNames);
              attempt += 1;
              continue;
            }
            throw error;
          }
        }

        if (!newPath) {
          throw lastError || new Error("Unable to create note");
        }

        await get().refreshRootFromDisk({
          ensureExpandedPath: parentPath,
          focusPath: newPath,
        });

        const noteId = buildId("note", newPath);
        get().revealItem(noteId, { rename: true });

        const refreshedItem = get().items.find((item) => item.filePath === newPath);
        if (!refreshedItem || typeof refreshedItem.content !== "string") {
          try {
            const content = await readMarkdownFile(newPath);
            set((current) => ({
              items: current.items.map((item) =>
                item.filePath === newPath ? ensureNoteMetadata({ ...item, content }) : item
              ),
            }));
          } catch (error) {
            console.error("Failed to read new note content:", error);
          }
        }

        set({ currentNoteId: noteId });
        return noteId;
      },

      createDailyNote: async (date = new Date(), parentId = null) => {
        const settings = useSettingsStore.getState();
        const format = settings.dailyNotesFormat || "YYYY-MM-DD";
        const folderSetting = (settings.dailyNotesFolder || "")
          .trim()
          .replace(/^[/\\]+|[/\\]+$/g, "");
        const title = formatDailyNoteTitle(date, format);
        const existing = get().findNoteByLinkTarget(title);
        if (existing) {
          get().selectNote(existing.id);
          return existing.id;
        }

        let targetParentId = parentId;
        if (!targetParentId && folderSetting && get().rootFolderPath) {
          const normalizedRoot = normalizePath(get().rootFolderPath);
          const wantedPath = `${normalizedRoot}/${folderSetting.replace(/\\/g, "/")}`.toLowerCase();
          const folderItem = get().items.find(
            (i) =>
              i.type === "folder" && normalizePath(i.filePath || "").toLowerCase() === wantedPath
          );
          if (folderItem) {
            targetParentId = folderItem.id;
          } else {
            try {
              const createdFolderPath = await createFolderOnDisk(
                get().rootFolderPath,
                folderSetting.replace(/\\/g, "/")
              );
              await get().refreshRootFromDisk({
                ensureExpandedPath: createdFolderPath,
                silent: true,
              });
              targetParentId = buildId("folder", createdFolderPath);
            } catch {
              // Fall back to workspace root if nested creation fails
            }
          }
        }

        return get().createNote(targetParentId, buildDailyNoteContent(date), title);
      },

      /**
       * Create a minimal, valid HTML document beside the notes and open it.
       * The same flow as `createNote` — a unique name, written through the
       * same Rust command, revealed for renaming — with an `.html` file.
       */
      createHtmlDocument: async (parentId = null, name = null) => {
        const state = get();
        const { rootFolderPath, rootFolderId } = state;

        if (!rootFolderPath || !rootFolderId) {
          throw new Error("Select a workspace folder before creating new documents.");
        }

        const resolvedParentId = parentId || rootFolderId;
        const parentPath = resolveFolderPath(resolvedParentId, state.items, rootFolderPath);
        if (!parentPath) {
          throw new Error("Parent folder not found");
        }

        const siblings = state.items.filter(
          (entry) =>
            entry.parentId === resolvedParentId && entry.type === "note" && isHtmlDocument(entry)
        );
        const reserved = createNameReservationSet(siblings.map((entry) => entry.name));
        const desiredBase = sanitizeNoteTitle(name) || "New HTML document";
        let baseName = reserveUniqueName(desiredBase, reserved);
        let newPath = null;
        let lastError = null;

        for (let attempt = 0; attempt < 100 && !newPath; attempt += 1) {
          try {
            newPath = await createMarkdownFileOnDisk(
              parentPath,
              `${baseName}.html`,
              buildHtmlDocumentTemplate(baseName)
            );
            pathEpoch += 1;
          } catch (error) {
            lastError = error;
            if (error?.message && /exists/i.test(error.message)) {
              baseName = reserveUniqueName(desiredBase, reserved);
              continue;
            }
            throw error;
          }
        }

        if (!newPath) {
          throw lastError || new Error("Unable to create document");
        }

        await get().refreshRootFromDisk({ ensureExpandedPath: parentPath, focusPath: newPath });
        const id = buildId("note", newPath);
        get().revealItem(id, { rename: true });
        set({ currentNoteId: id });
        return id;
      },

      loadNoteFromFile: (fileData, parentId = null) => {
        const { content, path, name } = fileData;
        const normalized = normalizePath(path);

        // De-dupe: if this file is already open (loose or in-tree), just focus it.
        const existing = get().items.find(
          (item) => item.type === "note" && item.normalizedPath === normalized
        );
        if (existing) {
          set((current) => ({
            currentNoteId: existing.id,
            openNoteIds: current.openNoteIds.includes(existing.id)
              ? current.openNoteIds
              : [...current.openNoteIds, existing.id],
          }));
          return existing.id;
        }

        const timestamp = new Date().toISOString();
        const noteId = Date.now();

        const newNote = {
          id: noteId,
          name: stripExtension(name) || "Untitled",
          parentId,
          type: "note",
          kind: documentKindFromPath(path || name),
          // A loose file lives outside the vault tree: no parent, opened in place.
          isLoose: !parentId,
          content,
          filePath: path,
          normalizedPath: normalized,
          createdAt: timestamp,
          updatedAt: timestamp,
        };

        const enrichedNote = ensureNoteMetadata(newNote);

        set((current) => ({
          items: [...current.items, enrichedNote],
          currentNoteId: enrichedNote.id,
          openNoteIds: current.openNoteIds.includes(noteId)
            ? current.openNoteIds
            : [...current.openNoteIds, noteId],
          expandedFolders: parentId
            ? Array.from(new Set([...current.expandedFolders, parentId]))
            : current.expandedFolders,
        }));

        return noteId;
      },

      // Create an in-memory, unsaved "scratch" note (no file path). Used when
      // there is no vault, or for quick throwaway buffers. Saving triggers Save-As.
      createScratchNote: () => {
        const timestamp = new Date().toISOString();
        const noteId = Date.now();
        const newNote = ensureNoteMetadata({
          id: noteId,
          name: "Untitled",
          parentId: null,
          type: "note",
          isLoose: true,
          content: "",
          filePath: null,
          normalizedPath: null,
          createdAt: timestamp,
          updatedAt: timestamp,
        });

        set((current) => ({
          items: [...current.items, newNote],
          currentNoteId: noteId,
          openNoteIds: current.openNoteIds.includes(noteId)
            ? current.openNoteIds
            : [...current.openNoteIds, noteId],
        }));

        return noteId;
      },

      updateNote: (askedId, content) => {
        const noteId = currentIdOf(askedId);
        // PERFORMANCE: Update content immediately WITHOUT expensive metadata extraction
        if (!get().items.some((item) => item.id === noteId && item.type === "note")) return;
        set((current) => {
          // Mark note as dirty (has unsaved changes)
          const dirtyNoteIds = current.dirtyNoteIds.includes(noteId)
            ? current.dirtyNoteIds
            : [...current.dirtyNoteIds, noteId];
          const nextItems = current.items.map((item) =>
            item.id === noteId && item.type === "note"
              ? {
                  ...item,
                  content,
                  updatedAt: new Date().toISOString(),
                }
              : item
          );
          const at = current.items.findIndex((item) => item.id === noteId && item.type === "note");
          const nextNote = nextItems[at];
          carryVaultIndexes(current.items, nextItems, current.items[at], nextNote);
          if (nextNote?.filePath) {
            setDraftCacheEntry(nextNote.filePath, content, nextNote.updatedAt);
            // Queued from inside `set` so the scheduler always sees the content
            // it is about to write already in the store.
            scheduleAutoSave(noteId, nextNote.filePath);
          }

          return {
            items: nextItems,
            dirtyNoteIds,
          };
        });

        // After the text is in the store: this asks whether there is anything to
        // keep yet, and used to look a moment too early.
        const written = get().items.find((item) => item.id === noteId);
        if (written && !written.filePath) materializeScratchNote(noteId);

        // Debounce expensive metadata extraction (tags, links)
        scheduleMetadataUpdate(noteId);
      },

      // Reads the note as it is now. This runs a second after typing stops, and
      // the text may have changed on disk in the meantime.
      updateNoteMetadata: (noteId) => {
        // This does the expensive regex operations, called after typing stops
        set((current) => {
          const at = current.items.findIndex((item) => item.id === noteId && item.type === "note");
          if (at === -1) return {};
          const items = current.items.slice();
          items[at] = recalculateNoteMetadata(items[at]);
          carryVaultIndexes(current.items, items, current.items[at], items[at]);
          return { items };
        });
      },

      /**
       * Write one note to disk, whether or not it is the one on screen.
       *
       * Deduplicated per path: a save that arrives while another is in flight
       * for the same file joins it rather than racing it, which matters once
       * the idle timer, a tab switch and a window close can all fire at once.
       */
      saveNoteToDisk: async (askedId, { forceSnapshot = false } = {}) => {
        // Not while its file is changing places: the write would bring the old
        // one back.
        let noteId = currentIdOf(askedId);
        while (movesInFlight.has(noteId)) {
          await movesInFlight.get(noteId).catch(() => {});
          noteId = currentIdOf(askedId);
        }
        const note = get().items.find((item) => item.id === noteId && item.type === "note");

        if (!note?.filePath) {
          throw new Error("Cannot save: note has no file path");
        }

        // Any scheduled write is now redundant — this one carries the same text.
        cancelPendingNoteWrite(note.filePath);

        const key = normalizePath(note.filePath);
        const existing = inFlightSaves.get(key);
        if (existing) {
          await existing.promise;
          // The write under way carried the text it started with. Anything
          // typed since still has to be written, even if the note was closed
          // while we waited.
          const still = get().items.find((item) => item.id === currentIdOf(noteId));
          if (still) {
            if (!get().dirtyNoteIds.includes(still.id)) return true;
            return get().saveNoteToDisk(still.id, { forceSnapshot });
          }
          if (note.content !== existing.content) {
            await writeMarkdownFileOnDisk(note.filePath, note.content);
            addNoteHistorySnapshot(note.filePath, note.content, { force: forceSnapshot });
            removeDraftCacheEntry(note.filePath);
          }
          return true;
        }

        const pending = (async () => {
          try {
            await writeMarkdownFileOnDisk(note.filePath, note.content);
            noteWritten(note.filePath);

            // Record history snapshot before clearing dirty state. Throttled
            // inside, except at the boundaries that are worth a snapshot on
            // their own: leaving the note, closing it, an explicit save.
            addNoteHistorySnapshot(note.filePath, note.content, { force: forceSnapshot });

            // Typed on while the file was being written: what is on disk is not
            // the note any more, so it stays unsaved and keeps its draft.
            const latest = get().items.find((item) => item.id === noteId);
            if (latest && latest.content !== note.content) {
              set({ saveError: null, lastSavedAt: new Date().toISOString() });
              return true;
            }

            // Clear dirty state for this note
            set((current) => ({
              dirtyNoteIds: current.dirtyNoteIds.filter((id) => id !== note.id),
              recoveredDrafts: Object.fromEntries(
                Object.entries(current.recoveredDrafts).filter(([id]) => id !== String(note.id))
              ),
              saveError: null,
              lastSavedAt: new Date().toISOString(),
            }));
            removeDraftCacheEntry(note.filePath);

            return true;
          } catch (error) {
            console.error("Failed to save note to disk:", error);
            // The note stays dirty and its draft stays cached, so nothing is
            // lost — but a silent failure in auto mode would be invisible, so
            // the error is parked where the UI can surface it.
            set({ saveError: { noteId, message: error?.message || String(error) } });
            throw error;
          } finally {
            inFlightSaves.delete(key);
          }
        })();

        inFlightSaves.set(key, { promise: pending, content: note.content });
        return pending;
      },

      saveCurrentNoteToDisk: async () =>
        get().saveNoteToDisk(get().currentNoteId, { forceSnapshot: true }),

      /**
       * Write `noteId` now if it has unsaved changes, skipping the idle delay.
       * Used on the ways out of a note — switching tabs, closing one, leaving
       * the window, quitting — so the file on disk is never behind the editor.
       */
      flushNoteSave: async (askedId) => {
        drainPendingEditorEdits();
        const noteId = currentIdOf(askedId);
        const state = get();
        if (!noteId || !state.dirtyNoteIds.includes(noteId)) return false;
        const note = state.items.find((item) => item.id === noteId && item.type === "note");
        if (!note?.filePath) return false;
        try {
          await state.saveNoteToDisk(noteId, { forceSnapshot: true });
          return true;
        } catch {
          return false;
        }
      },

      /** Write every note with unsaved changes. Used on window close and quit. */
      flushAllPendingSaves: async () => {
        drainPendingEditorEdits();
        const state = get();
        const dirty = state.dirtyNoteIds.filter((noteId) => {
          const note = state.items.find((item) => item.id === noteId && item.type === "note");
          return Boolean(note?.filePath);
        });
        if (dirty.length === 0) return 0;
        const results = await Promise.allSettled(
          dirty.map((noteId) => state.saveNoteToDisk(noteId))
        );
        return results.filter((result) => result.status === "fulfilled").length;
      },

      clearSaveError: () => set({ saveError: null }),

      updateNotePath: (noteId, filePath, changes = {}) => {
        const normalized = normalizePath(filePath);
        const replacementId = buildId("note", filePath);
        const state = get();
        const existing = state.items.find((item) => item.id === noteId && item.type === "note");
        if (existing?.filePath && normalizePath(existing.filePath) !== normalized) {
          cancelPendingNoteWrite(existing.filePath);
          moveDraftCacheEntry(existing.filePath, filePath);
          moveNoteHistory(existing.filePath, filePath);
        }

        if (state.currentNoteId === noteId) noteRenamed(noteId, replacementId);
        if (replacementId !== noteId) {
          movedIds.delete(replacementId);
          movedIds.set(noteId, replacementId);
        }
        pathEpoch += 1;
        set((state) => {
          const items = state.items.map((item) =>
            item.id === noteId && item.type === "note"
              ? ensureNoteMetadata({
                  ...item,
                  ...changes,
                  ...(changes.name ? { linkKey: buildNoteLinkKey(changes.name) } : {}),
                  id: replacementId,
                  filePath,
                  normalizedPath: normalized,
                  updatedAt: new Date().toISOString(),
                })
              : item
          );

          const currentNoteId =
            state.currentNoteId === noteId ? replacementId : state.currentNoteId;
          const recoveredDrafts = Object.fromEntries(
            Object.entries(state.recoveredDrafts).map(([id, draft]) => {
              if (id !== String(noteId)) return [id, draft];
              return [String(replacementId), { ...draft, filePath }];
            })
          );

          // Saving a scratch/loose buffer changes its id (Date.now -> path-based),
          // so keep the open tab pointing at the new id.
          const openNoteIds = state.openNoteIds.map((id) => (id === noteId ? replacementId : id));

          // The same goes for pending changes: a dirty entry left under the old
          // id is one nothing will ever look up again, and the note would sit
          // unwritten until the next keystroke happened to re-mark it.
          const dirtyNoteIds = Array.from(
            new Set(state.dirtyNoteIds.map((id) => (id === noteId ? replacementId : id)))
          );

          const pinnedNotes = state.pinnedNotes.map((id) => (id === noteId ? replacementId : id));

          return {
            items,
            currentNoteId,
            openNoteIds,
            pinnedNotes,
            recoveredDrafts,
            dirtyNoteIds,
          };
        });
        // Its write was cancelled under the old name.
        if (get().dirtyNoteIds.includes(replacementId)) scheduleAutoSave(replacementId, filePath);
      },

      renameItem: async (itemId, newName) => {
        const trimmed = normalizeItemNameInput(newName);
        if (!trimmed) return;

        const state = get();
        const item = state.items.find((entry) => entry.id === itemId);
        if (!item) return;

        if (!item.filePath) {
          set((current) => ({
            items: current.items.map((entry) =>
              entry.id === itemId ? { ...entry, name: trimmed } : entry
            ),
          }));
          return;
        }

        if (item.type === "note") {
          const extMatch = item.filePath.match(/(\.[^./\\]+)$/);
          const defaultExtension = extMatch ? extMatch[1] : ".md";
          if (/[/\\]/.test(trimmed)) {
            throw new Error("Name cannot contain path separators");
          }

          let fileName = trimmed;
          if (!fileName.includes(".")) {
            fileName = `${fileName}${defaultExtension}`;
          }

          const parentPath = resolveFolderPath(item.parentId, state.items, state.rootFolderPath);
          const oldNoteName = item.name;
          const newNoteName = stripExtension(fileName);
          const shouldRewriteLinks =
            useSettingsStore.getState().autoUpdateLinksOnRename !== false &&
            buildNoteLinkKey(oldNoteName) !== buildNoteLinkKey(newNoteName);
          // The vault is read back from disk after the rename, so whatever has
          // not been written by then is gone: this note's edits, and those of
          // every note whose links are about to be rewritten.
          // Their links are about to be rewritten, on disk.
          if (shouldRewriteLinks) {
            await settleUnsaved(
              get()
                .getBacklinks(itemId)
                .map((note) => note.id)
            );
          }
          const linkingNotes = shouldRewriteLinks ? get().getBacklinks(itemId) : [];

          const newPath = await relocateNote(
            itemId,
            () => renameEntryOnDisk(item.filePath, fileName),
            () => ({ name: newNoteName })
          );

          // Rewrite incoming `[[oldName]]` wikilinks across referencing notes (Obsidian parity)
          if (linkingNotes.length > 0) {
            for (const sourceNote of linkingNotes) {
              if (!sourceNote.filePath || typeof sourceNote.content !== "string") continue;
              const rewritten = rewriteWikiLinkTargetInContent(
                sourceNote.content,
                oldNoteName,
                newNoteName
              );
              if (rewritten !== sourceNote.content) {
                try {
                  cancelPendingNoteWrite(sourceNote.filePath);
                  await writeMarkdownFileOnDisk(sourceNote.filePath, rewritten);
                } catch (err) {
                  console.error(`Failed to update wikilinks in ${sourceNote.name}:`, err);
                }
              }
            }
          }

          await get().refreshRootFromDisk({
            ensureExpandedPath: parentPath,
            focusPath: newPath,
          });

          const refreshedRenamed = get().items.find((entry) => entry.filePath === newPath);
          if (!refreshedRenamed || typeof refreshedRenamed.content !== "string") {
            try {
              const content = await readMarkdownFile(newPath);
              set((current) => ({
                items: current.items.map((entry) =>
                  entry.filePath === newPath ? { ...entry, content } : entry
                ),
              }));
            } catch (error) {
              console.error("Failed to load renamed note:", error);
            }
          }

          set({ currentNoteId: buildId("note", newPath) });
        } else {
          await settleUnsaved([itemId]);
          const newPath = await renameEntryOnDisk(item.filePath, trimmed);
          pathEpoch += 1;

          await get().refreshRootFromDisk({
            ensureExpandedPath: newPath,
          });
        }
      },

      deleteItem: async (itemId) => {
        const state = get();
        const item = state.items.find((entry) => entry.id === itemId);
        if (!item) return;

        // Drop the side storage for the item *and everything under it*. Deleting
        // a folder used to clear only its own draft, and history was never
        // cleared at all — so every deleted note left its snapshots behind
        // forever. Back when this lived in localStorage those orphans were a
        // large part of what filled the quota.
        const sideStorePaths = (() => {
          const collect = (id) => {
            const children = state.items.filter((entry) => entry.parentId === id);
            return [id, ...children.flatMap((child) => collect(child.id))];
          };
          return collect(itemId)
            .map((id) => state.items.find((entry) => entry.id === id))
            .filter((entry) => entry?.type === "note" && entry.filePath)
            .map((entry) => entry.filePath);
        })();

        for (const path of sideStorePaths) {
          cancelPendingNoteWrite(path);
          removeDraftCacheEntry(path);
          removeNoteHistory(path);
        }

        if (!item.filePath) {
          const collectDescendants = (id, items) => {
            const children = items.filter((entry) => entry.parentId === id);
            return [id, ...children.flatMap((child) => collectDescendants(child.id, items))];
          };

          const idsToRemove = collectDescendants(itemId, state.items);

          set((current) => {
            const remaining = current.items.filter((entry) => !idsToRemove.includes(entry.id));
            let nextCurrent = current.currentNoteId;
            if (idsToRemove.includes(current.currentNoteId)) {
              const firstNote = remaining.find((entry) => entry.type === "note");
              nextCurrent = firstNote ? firstNote.id : null;
            }
            return {
              items: remaining,
              currentNoteId: nextCurrent,
            };
          });
          return;
        }

        // Snapshot items for undo (file-backed items only)
        const collectDescendants = (id, items) => {
          const children = items.filter((entry) => entry.parentId === id);
          return [id, ...children.flatMap((child) => collectDescendants(child.id, items))];
        };
        const idsToSnapshot = collectDescendants(itemId, state.items);
        const snapshotItems = [];

        for (const id of idsToSnapshot) {
          const entry = state.items.find((e) => e.id === id);
          if (!entry || !entry.filePath) continue;

          if (entry.type === "note") {
            let content = entry.content || "";
            if (!content && entry.filePath) {
              try {
                content = await readMarkdownFile(entry.filePath);
              } catch {
                /* file may already be gone */
              }
            }
            snapshotItems.push({
              filePath: entry.filePath,
              content,
              type: "note",
              name: entry.name,
            });
          } else {
            snapshotItems.push({ filePath: entry.filePath, type: "folder", name: entry.name });
          }
        }

        if (snapshotItems.length > 0) {
          set({ lastDeletedSnapshot: snapshotItems });
          if (lastDeletedClearTimer) clearTimeout(lastDeletedClearTimer);
          lastDeletedClearTimer = setTimeout(() => {
            lastDeletedClearTimer = null;
            set({ lastDeletedSnapshot: null });
          }, 30000);
        }

        const parentPath = resolveFolderPath(item.parentId, state.items, state.rootFolderPath);
        const deletedWasCurrent = state.currentNoteId === itemId;

        await deleteEntryOnDisk(item.filePath);
        await get().refreshRootFromDisk({
          ensureExpandedPath: parentPath || state.rootFolderPath,
        });

        if (deletedWasCurrent) {
          const updatedState = get();
          if (!updatedState.currentNoteId) {
            const normalizedRoot = normalizePath(updatedState.rootFolderPath);
            const fallback = updatedState.items.find(
              (entry) =>
                entry.type === "note" &&
                entry.filePath &&
                normalizePath(entry.filePath).startsWith(normalizedRoot)
            );
            if (fallback) {
              set({ currentNoteId: fallback.id });
            }
          }
        }
      },

      undoLastDelete: async () => {
        const state = get();
        const snapshot = state.lastDeletedSnapshot;
        if (!snapshot || snapshot.length === 0) return false;

        try {
          // Restore folders first (sorted by path depth so parents are created first)
          const folders = snapshot
            .filter((s) => s.type === "folder")
            .sort((a, b) => a.filePath.split("/").length - b.filePath.split("/").length);

          for (const folder of folders) {
            const parts = folder.filePath.replace(/\/$/, "").split("/");
            const folderName = parts.pop();
            const parentPath = parts.join("/");
            try {
              await createFolderOnDisk(parentPath, folderName);
            } catch {
              /* folder might already exist */
            }
          }

          // Restore notes
          const notes = snapshot.filter((s) => s.type === "note");
          for (const note of notes) {
            try {
              await writeMarkdownFileOnDisk(note.filePath, note.content);
            } catch (err) {
              console.error("Failed to restore note:", note.filePath, err);
            }
          }

          set({ lastDeletedSnapshot: null });

          // Refresh to pick up restored files
          await get().refreshRootFromDisk();
          return true;
        } catch (error) {
          console.error("Failed to undo delete:", error);
          return false;
        }
      },

      moveItem: async (itemId, targetFolderId) => {
        const state = get();
        const item = state.items.find((entry) => entry.id === itemId);
        if (!item) return null;

        const { rootFolderId, rootFolderPath } = state;
        const destinationId = targetFolderId || rootFolderId;

        if (!item.filePath) {
          set((current) => ({
            items: current.items.map((entry) =>
              entry.id === itemId ? { ...entry, parentId: destinationId || null } : entry
            ),
          }));
          return itemId;
        }

        cancelPendingNoteWrite(item.filePath);

        if (!rootFolderPath || !destinationId) {
          return itemId;
        }

        const targetPath = resolveFolderPath(destinationId, state.items, rootFolderPath);
        if (!targetPath) {
          throw new Error("Destination folder not found");
        }

        if (item.type === "folder") {
          const normalizedSource = normalizePath(item.filePath);
          const normalizedTarget = normalizePath(targetPath);
          if (normalizedTarget.startsWith(`${normalizedSource}/`)) {
            throw new Error("Cannot move a folder into itself");
          }
        }

        const relocate = () => moveEntryOnDisk(item.filePath, targetPath);
        let newPath;
        if (item.type === "note") {
          newPath = await relocateNote(itemId, relocate, () => ({ parentId: destinationId }));
        } else {
          await settleUnsaved([itemId]);
          newPath = await relocate();
          pathEpoch += 1;
        }

        await get().refreshRootFromDisk({
          ensureExpandedPath: targetPath,
          focusPath: item.type === "note" ? newPath : undefined,
          silent: true,
        });

        if (item.type === "note") {
          const moved = get().items.find((entry) => entry.filePath === newPath);
          if (!moved || typeof moved.content !== "string") {
            try {
              const content = await readMarkdownFile(newPath);
              set((current) => ({
                items: current.items.map((entry) =>
                  entry.filePath === newPath ? { ...entry, content } : entry
                ),
              }));
            } catch (error) {
              console.error("Failed to read moved note:", error);
            }
          }
        }

        return buildId(item.type === "note" ? "note" : "folder", newPath);
      },

      /** Batch-move multiple items with a single vault refresh instead of K rescans. */
      moveItems: async (itemIds = [], targetFolderId) => {
        if (!Array.isArray(itemIds) || itemIds.length === 0) return [];
        if (itemIds.length === 1) {
          const res = await get().moveItem(itemIds[0], targetFolderId);
          return res ? [res] : [];
        }
        const state = get();
        const { rootFolderId, rootFolderPath } = state;
        const destinationId = targetFolderId || rootFolderId;
        const targetPath =
          rootFolderPath && destinationId
            ? resolveFolderPath(destinationId, state.items, rootFolderPath)
            : null;
        if (!targetPath) return [];

        await settleUnsaved(itemIds);
        const results = [];
        for (const id of itemIds) {
          const item = state.items.find((entry) => entry.id === id);
          if (!item || !item.filePath) continue;
          if (item.type === "folder") {
            const normalizedSource = normalizePath(item.filePath);
            const normalizedTarget = normalizePath(targetPath);
            if (normalizedTarget.startsWith(`${normalizedSource}/`)) continue;
          }
          cancelPendingNoteWrite(item.filePath);
          const relocate = () => moveEntryOnDisk(item.filePath, targetPath);
          const newPath =
            item.type === "note"
              ? await relocateNote(id, relocate, () => ({ parentId: destinationId }))
              : await relocate();
          pathEpoch += 1;
          results.push(buildId(item.type === "note" ? "note" : "folder", newPath));
        }

        if (results.length > 0) {
          await get().refreshRootFromDisk({
            ensureExpandedPath: targetPath,
            silent: true,
          });
        }
        return results;
      },

      /** Batch-delete multiple items with a single vault refresh instead of K rescans. */
      deleteItems: async (itemIds = []) => {
        if (!Array.isArray(itemIds) || itemIds.length === 0) return;
        if (itemIds.length === 1) {
          await get().deleteItem(itemIds[0]);
          return;
        }
        const state = get();
        for (const id of itemIds) {
          const item = state.items.find((entry) => entry.id === id);
          if (!item || !item.filePath) continue;
          cancelPendingNoteWrite(item.filePath);
          removeDraftCacheEntry(item.filePath);
          removeNoteHistory(item.filePath);
          await deleteEntryOnDisk(item.filePath);
        }
        await get().refreshRootFromDisk({ silent: true });
      },

      moveItemToRoot: async (itemId) => {
        const { rootFolderId } = get();
        if (!rootFolderId) {
          set((state) => ({
            items: state.items.map((entry) =>
              entry.id === itemId ? { ...entry, parentId: null } : entry
            ),
          }));
          return itemId;
        }
        return get().moveItem(itemId, rootFolderId);
      },

      reorderItems: (itemId, newParentId, newIndex) => {
        set((state) => {
          const items = state.items.map((entry) => ({ ...entry }));
          const item = items.find((entry) => entry.id === itemId);
          if (!item) return state;

          item.parentId = newParentId ?? null;

          // Sort siblings by their current display order so the inserted index
          // matches what the user sees (manual order first, then name).
          const siblings = items
            .filter(
              (entry) => (entry.parentId ?? null) === (newParentId ?? null) && entry.id !== itemId
            )
            .sort((a, b) => {
              const ao = a.order ?? Number.MAX_SAFE_INTEGER;
              const bo = b.order ?? Number.MAX_SAFE_INTEGER;
              if (ao !== bo) return ao - bo;
              return a.name.localeCompare(b.name);
            });

          const idx = Math.max(0, Math.min(newIndex, siblings.length));
          siblings.splice(idx, 0, item);
          siblings.forEach((sibling, index) => {
            sibling.order = index;
          });

          return { items };
        });
      },

      toggleFolder: (folderId) => {
        set((state) => ({
          expandedFolders: state.expandedFolders.includes(folderId)
            ? state.expandedFolders.filter((id) => id !== folderId)
            : [...state.expandedFolders, folderId],
        }));
      },

      selectNote: (noteId) => {
        const state = get();

        // Leaving a note is a save point. Without this, switching tabs inside
        // the idle window left the edit in memory only and the file on disk
        // behind — invisible until git or another editor read the stale copy.
        if (state.currentNoteId && state.currentNoteId !== noteId) {
          void state.flushNoteSave(state.currentNoteId);
        }

        if (!noteId) {
          set({ currentNoteId: null });
          return;
        }

        const note = state.items.find((item) => item.id === noteId && item.type === "note");

        if (note) {
          // Update recent notes list
          const recentNotes = state.recentNotes.filter((r) => r.id !== noteId);
          recentNotes.unshift({
            id: note.id,
            name: note.name,
            filePath: note.filePath,
            lastOpenedAt: new Date().toISOString(),
          });

          // Keep only last 10 recent notes
          const trimmedRecent = recentNotes.slice(0, 10);

          // Manage open tabs
          const openNoteIds = state.openNoteIds.includes(noteId)
            ? state.openNoteIds
            : [...state.openNoteIds, noteId];

          set({
            currentNoteId: noteId,
            recentNotes: trimmedRecent,
            openNoteIds,
          });
        } else {
          // Handle special tabs (like settings) or notes not in items
          const openNoteIds = state.openNoteIds.includes(noteId)
            ? state.openNoteIds
            : [...state.openNoteIds, noteId];

          set({
            currentNoteId: noteId,
            openNoteIds,
          });
        }
      },

      closeNote: (noteId) => {
        // A closing tab is the last chance to write it: a loose note is dropped
        // from the store entirely below.
        void get().flushNoteSave(noteId);

        set((state) => {
          const openNoteIds = state.openNoteIds.filter((id) => id !== noteId);
          let currentNoteId = state.currentNoteId;

          // If we closed the active note, switch to another one if available
          if (currentNoteId === noteId) {
            currentNoteId = openNoteIds.length > 0 ? openNoteIds[openNoteIds.length - 1] : null;
          }

          // Loose files / scratch buffers only exist while open — closing the tab
          // removes them entirely (vault notes stay in the tree).
          const closed = state.items.find((item) => item.id === noteId);
          if (closed?.isLoose) {
            return {
              openNoteIds,
              currentNoteId,
              items: state.items.filter((item) => item.id !== noteId),
              dirtyNoteIds: state.dirtyNoteIds.filter((id) => id !== noteId),
            };
          }

          return { openNoteIds, currentNoteId };
        });
      },

      setSidebarWidth: (width) => {
        set({ sidebarWidth: width });
      },

      setEditorSplitRatio: (ratio) => {
        set({ editorSplitRatio: ratio });
      },

      getCurrentNote: () => {
        const { items, currentNoteId } = get();
        return items.find((item) => item.id === currentNoteId && item.type === "note") || null;
      },

      isNoteDirty: (noteId) => {
        return get().dirtyNoteIds.includes(noteId);
      },

      clearNoteDirty: (noteId) => {
        const note = get().items.find((item) => item.id === noteId && item.type === "note");
        if (note?.filePath) {
          removeDraftCacheEntry(note.filePath);
        }
        set((current) => ({
          dirtyNoteIds: current.dirtyNoteIds.filter((id) => id !== noteId),
          recoveredDrafts: Object.fromEntries(
            Object.entries(current.recoveredDrafts).filter(([id]) => id !== String(noteId))
          ),
        }));
      },

      getRecoveredDraft: (noteId) => {
        return get().recoveredDrafts[noteId] || null;
      },

      discardRecoveredDraft: (noteId) => {
        const state = get();
        const note = state.items.find((item) => item.id === noteId && item.type === "note");
        if (note?.filePath) {
          removeDraftCacheEntry(note.filePath);
        }

        set((current) => ({
          dirtyNoteIds: current.dirtyNoteIds.filter((id) => id !== noteId),
          recoveredDrafts: Object.fromEntries(
            Object.entries(current.recoveredDrafts).filter(([id]) => id !== String(noteId))
          ),
        }));

        state.refreshRootFromDisk?.({
          preserveSelection: true,
        });
      },

      getChildren: (parentId) => {
        const { items, rootFolderPath } = get();
        const { childrenByParentId } = getVaultIndexes(items, rootFolderPath);
        return childrenByParentId.get(parentId ?? null) || [];
      },

      getFolders: () => {
        const { items } = get();
        return items.filter((item) => item.type === "folder");
      },

      getNotes: () => {
        const { items } = get();
        return items.filter((item) => item.type === "note");
      },

      findNoteByLinkTarget: (target) => {
        const raw = String(target || "").trim();
        const withoutFragment = stripWikiFragment(raw);
        const key = buildNoteLinkKey(withoutFragment);
        if (!key) return null;
        const { items, rootFolderPath } = get();
        const link = { key, kind: isHtmlPath(withoutFragment) ? "html" : null };
        return resolveLink(buildLinkIndex(items, rootFolderPath), link);
      },

      getOutgoingLinks: (noteId) => {
        const { items, rootFolderPath } = get();
        const { itemById, linkIndex } = getVaultIndexes(items, rootFolderPath);
        const note = itemById.get(noteId);
        if (!note || note.type !== "note") return [];

        const links = Array.isArray(note.links) ? note.links : extractWikiLinks(note.content);

        return links.map((link) => ({
          ...link,
          note: resolveLink(linkIndex, link),
        }));
      },

      getBrokenWikiLinks: () => {
        const { items, rootFolderPath } = get();
        const { linkIndex } = getVaultIndexes(items, rootFolderPath);
        const brokenByKey = new Map();

        for (let i = 0; i < items.length; i++) {
          const note = items[i];
          if (note.type !== "note") continue;
          const links = Array.isArray(note.links) ? note.links : extractWikiLinks(note.content);

          for (let j = 0; j < links.length; j++) {
            const link = links[j];
            if (!link.key || resolveLink(linkIndex, link)) continue;

            let entry = brokenByKey.get(link.key);
            if (!entry) {
              entry = {
                key: link.key,
                target: link.target,
                alias: link.alias || null,
                sources: [],
              };
              brokenByKey.set(link.key, entry);
            }

            if (!entry.sources.some((source) => source.id === note.id)) {
              entry.sources.push({
                id: note.id,
                name: note.name,
                filePath: note.filePath,
              });
            }
          }
        }

        return Array.from(brokenByKey.values()).sort((a, b) => a.target.localeCompare(b.target));
      },

      getBacklinks: (noteId) => {
        const { items, rootFolderPath } = get();
        const { backlinksById } = getVaultIndexes(items, rootFolderPath);
        return backlinksById.get(noteId) || [];
      },

      getBacklinkCount: (noteId) => {
        const { items, rootFolderPath } = get();
        const { backlinkCountById } = getVaultIndexes(items, rootFolderPath);
        return backlinkCountById.get(noteId) || 0;
      },

      getRecentNotes: () => {
        const { recentNotes, items } = get();
        // Filter out notes that no longer exist
        return recentNotes
          .map((recent) => {
            const note = items.find((item) => item.id === recent.id);
            // `recentNotes` persists only the light fields (id, name, path,
            // timestamp). Content comes from the live item so callers can show a
            // real excerpt; it is `null` until the workspace finishes loading.
            return note
              ? { ...recent, exists: true, content: note.content }
              : { ...recent, exists: false };
          })
          .filter((r) => r.exists);
      },

      togglePinNote: (noteId) => {
        set((state) => {
          const isPinned = state.pinnedNotes.includes(noteId);
          return {
            pinnedNotes: isPinned
              ? state.pinnedNotes.filter((id) => id !== noteId)
              : [...state.pinnedNotes, noteId],
          };
        });
      },

      isPinned: (noteId) => {
        return get().pinnedNotes.includes(noteId);
      },

      getPinnedNotes: () => {
        const { pinnedNotes, items } = get();
        // Return pinned notes that still exist, sorted by name
        return items
          .filter((item) => item.type === "note" && pinnedNotes.includes(item.id))
          .sort((a, b) => a.name.localeCompare(b.name));
      },

      // Tag-related functions
      getAllTags: () => {
        const { items } = get();
        const tagCounts = {};

        items
          .filter((item) => item.type === "note" && item.tags)
          .forEach((note) => {
            note.tags.forEach((tag) => {
              tagCounts[tag] = (tagCounts[tag] || 0) + 1;
            });
          });

        // Return array of {tag, count} sorted by count descending
        return Object.entries(tagCounts)
          .map(([tag, count]) => ({ tag, count }))
          .sort((a, b) => b.count - a.count);
      },

      getNoteTags: (noteId) => {
        const { items } = get();
        const note = items.find((item) => item.id === noteId && item.type === "note");
        return note?.tags || [];
      },

      toggleTagFilter: (tag) => {
        set((state) => {
          const isSelected = state.selectedTags.includes(tag);
          return {
            selectedTags: isSelected
              ? state.selectedTags.filter((t) => t !== tag)
              : [...state.selectedTags, tag],
          };
        });
      },

      clearTagFilters: () => {
        set({ selectedTags: [] });
      },

      setTagFilters: (tags = []) => {
        const normalizedTags = Array.from(
          new Set(tags.map((tag) => normalizeTagValue(tag)).filter(Boolean))
        );
        set({ selectedTags: normalizedTags });
      },

      getSavedWorkspaceViews: () => {
        const workspacePath = normalizePath(get().rootFolderPath);
        if (!workspacePath) return [];
        return get()
          .savedWorkspaceViews.filter((view) => normalizePath(view.workspacePath) === workspacePath)
          .sort(
            (a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt)
          );
      },

      saveWorkspaceView: ({ name, searchQuery = "", selectedTags = [], sortBy = "name-asc" }) => {
        const workspacePath = normalizePath(get().rootFolderPath);
        const trimmedName = (name || "").trim().replace(/\s+/g, " ");
        if (!workspacePath || !trimmedName) return null;

        const normalizedTags = Array.from(
          new Set(selectedTags.map((tag) => normalizeTagValue(tag)).filter(Boolean))
        );
        const now = new Date().toISOString();

        let savedView = null;
        set((state) => {
          const existing = state.savedWorkspaceViews.find(
            (view) =>
              normalizePath(view.workspacePath) === workspacePath &&
              view.name.toLowerCase() === trimmedName.toLowerCase()
          );

          savedView = {
            id: existing?.id || buildViewId(),
            name: trimmedName,
            workspacePath,
            searchQuery: searchQuery.trim(),
            selectedTags: normalizedTags,
            sortBy,
            createdAt: existing?.createdAt || now,
            updatedAt: now,
          };

          return {
            savedWorkspaceViews: existing
              ? state.savedWorkspaceViews.map((view) =>
                  view.id === existing.id ? savedView : view
                )
              : [savedView, ...state.savedWorkspaceViews],
          };
        });

        return savedView;
      },

      deleteWorkspaceView: (viewId) => {
        set((state) => ({
          savedWorkspaceViews: state.savedWorkspaceViews.filter((view) => view.id !== viewId),
        }));
      },

      applyTagOperation: async ({ action, sourceTag, targetTag }) => {
        const normalizedSource = normalizeTagValue(sourceTag);
        const normalizedTarget = normalizeTagValue(targetTag);

        if (!normalizedSource) {
          throw new Error("Source tag is required");
        }

        if ((action === "rename" || action === "merge") && !normalizedTarget) {
          throw new Error("Target tag is required");
        }

        if ((action === "rename" || action === "merge") && normalizedSource === normalizedTarget) {
          throw new Error("Source and target tag are the same");
        }

        const state = get();
        // Never HTML documents: a stylesheet's `#fff` would read as a tag.
        const notes = state.items.filter(
          (item) =>
            item.type === "note" && typeof item.content === "string" && !isHtmlDocument(item)
        );
        const desiredTarget = action === "delete" ? null : normalizedTarget;

        const candidates = notes
          .map((note) => {
            const nextContent = replaceTagInContent(note.content, normalizedSource, desiredTarget);
            if (nextContent === note.content) return null;
            return { note, nextContent };
          })
          .filter(Boolean);

        if (candidates.length === 0) {
          return {
            changedNotes: 0,
            failedNotes: 0,
            sourceTag: normalizedSource,
            targetTag: desiredTarget,
          };
        }

        const successfulUpdates = new Map();
        let failedNotes = 0;

        for (const candidate of candidates) {
          const { note, nextContent } = candidate;
          try {
            if (note.filePath) {
              cancelPendingNoteWrite(note.filePath);
              await writeMarkdownFileOnDisk(note.filePath, nextContent);
            }
            successfulUpdates.set(note.id, nextContent);
          } catch (error) {
            failedNotes += 1;
            console.error(`Failed to apply tag operation to note ${note.name}:`, error);
          }
        }

        if (successfulUpdates.size > 0) {
          set((current) => {
            const updatedItems = current.items.map((item) => {
              if (item.type !== "note") return item;
              const nextContent = successfulUpdates.get(item.id);
              if (nextContent === undefined) return item;

              return ensureNoteMetadata({
                ...item,
                content: nextContent,
                updatedAt: new Date().toISOString(),
              });
            });

            const dirtyNoteIds = current.dirtyNoteIds.filter((id) => !successfulUpdates.has(id));
            const selectedTags = current.selectedTags.filter((tag) => tag !== normalizedSource);
            if (
              desiredTarget &&
              current.selectedTags.includes(normalizedSource) &&
              !selectedTags.includes(desiredTarget)
            ) {
              selectedTags.push(desiredTarget);
            }

            return {
              items: updatedItems,
              dirtyNoteIds,
              selectedTags,
            };
          });
        }

        return {
          changedNotes: successfulUpdates.size,
          failedNotes,
          sourceTag: normalizedSource,
          targetTag: desiredTarget,
        };
      },

      // Custom template management
      addCustomTemplate: (template) => {
        set((state) => ({
          customTemplates: [
            ...state.customTemplates,
            {
              ...template,
              id: `custom-${Date.now()}`,
              isCustom: true,
            },
          ],
        }));
      },

      deleteCustomTemplate: (templateId) => {
        set((state) => ({
          customTemplates: state.customTemplates.filter((t) => t.id !== templateId),
        }));
      },

      updateCustomTemplate: (templateId, updates) => {
        set((state) => ({
          customTemplates: state.customTemplates.map((t) =>
            t.id === templateId ? { ...t, ...updates } : t
          ),
        }));
      },

      addScheduledNote: (config) => {
        const now = new Date();
        const schedule = {
          id: `schedule-${Date.now()}`,
          templateId: config.templateId,
          templateType: config.templateType || null,
          templateName: config.templateName || "Template",
          templateIcon: config.templateIcon || "note",
          noteName: config.noteName ? config.noteName.trim() : null,
          folderId: config.folderId || null,
          frequency: config.frequency,
          timeOfDay: config.timeOfDay || "09:00",
          daysOfWeek: Array.isArray(config.daysOfWeek) ? config.daysOfWeek : [],
          dayOfMonth: config.dayOfMonth || null,
          startDate: config.startDate || null,
          enabled: true,
          createdAt: now.toISOString(),
          lastRunAt: null,
          nextRunAt: null,
        };

        const nextRun = calculateNextRun(schedule, now);
        schedule.nextRunAt = nextRun ? nextRun.toISOString() : null;

        set((state) => ({
          scheduledNotes: [...state.scheduledNotes, schedule],
        }));

        return schedule.id;
      },

      updateScheduledNote: (scheduleId, updates = {}) => {
        set((state) => {
          let changed = false;
          const schedules = state.scheduledNotes.map((schedule) => {
            if (schedule.id !== scheduleId) {
              return schedule;
            }

            changed = true;
            const merged = { ...schedule, ...updates };
            const needsRecalculate = [
              "frequency",
              "timeOfDay",
              "daysOfWeek",
              "dayOfMonth",
              "startDate",
            ].some((key) => key in updates);

            if (needsRecalculate || ("enabled" in updates && updates.enabled)) {
              const nextRun = calculateNextRun(merged, new Date());
              merged.nextRunAt = nextRun ? nextRun.toISOString() : null;
            }

            if ("enabled" in updates && !updates.enabled) {
              merged.nextRunAt = null;
            }

            return merged;
          });

          return changed ? { scheduledNotes: schedules } : {};
        });
      },

      deleteScheduledNote: (scheduleId) => {
        set((state) => ({
          scheduledNotes: state.scheduledNotes.filter((schedule) => schedule.id !== scheduleId),
        }));
      },

      setScheduledNoteEnabled: (scheduleId, enabled) => {
        set((state) => {
          let changed = false;
          const schedules = state.scheduledNotes.map((schedule) => {
            if (schedule.id !== scheduleId) {
              return schedule;
            }

            changed = true;
            const next = { ...schedule, enabled };
            if (enabled) {
              const nextRun = calculateNextRun(next, new Date());
              next.nextRunAt = nextRun ? nextRun.toISOString() : null;
            } else {
              next.nextRunAt = null;
            }
            return next;
          });

          return changed ? { scheduledNotes: schedules } : {};
        });
      },

      processDueSchedules: async () => {
        const state = get();
        const schedules = state.scheduledNotes;
        if (!schedules || schedules.length === 0) {
          return;
        }

        const now = new Date();
        const updatedSchedules = [];
        let hasChanges = false;

        for (const schedule of schedules) {
          if (!schedule.enabled) {
            updatedSchedules.push(schedule);
            continue;
          }

          let nextRun = schedule.nextRunAt ? new Date(schedule.nextRunAt) : null;
          if (!nextRun || Number.isNaN(nextRun.getTime())) {
            const recalculated = calculateNextRun(schedule, now);
            const repairedSchedule = {
              ...schedule,
              nextRunAt: recalculated ? recalculated.toISOString() : null,
            };
            updatedSchedules.push(repairedSchedule);
            hasChanges = true;
            continue;
          }

          if (nextRun > now) {
            updatedSchedules.push(schedule);
            continue;
          }

          let currentSchedule = { ...schedule };
          let safetyCounter = 0;
          const MAX_RUNS = 3;

          while (nextRun && nextRun <= now && safetyCounter < MAX_RUNS) {
            const template = resolveTemplateById(schedule.templateId, state.customTemplates);

            if (!template) {
              currentSchedule = {
                ...currentSchedule,
                enabled: false,
                nextRunAt: null,
              };
              hasChanges = true;
              break;
            }

            const noteName =
              schedule.noteName || template.suggestedTitle || template.name || "New Note";

            try {
              await get().createNote(schedule.folderId, template.content, noteName);
            } catch (error) {
              console.error("Failed to create scheduled note:", error);
              break;
            }

            const executedAt = new Date().toISOString();
            currentSchedule = {
              ...currentSchedule,
              lastRunAt: executedAt,
            };

            const recalculated = calculateNextRun(currentSchedule, addMinutes(nextRun, 1));
            currentSchedule.nextRunAt = recalculated ? recalculated.toISOString() : null;
            nextRun = recalculated ? new Date(recalculated) : null;
            safetyCounter += 1;
            hasChanges = true;

            if (!nextRun) {
              break;
            }
          }

          updatedSchedules.push(currentSchedule);
        }

        if (hasChanges) {
          set({ scheduledNotes: updatedSchedules });
        }
      },

      getFilteredByTags: () => {
        const { items, selectedTags } = get();

        if (selectedTags.length === 0) {
          return items;
        }

        // Return notes that contain ALL selected tags (AND logic), using cached `item.tags`
        return items.filter((item) => {
          if (item.type !== "note") return false;
          if (isHtmlDocument(item)) return false;

          const noteTags = Array.isArray(item.tags) ? item.tags : extractTags(item.content);
          return selectedTags.every((tag) => noteTags.includes(tag));
        });
      },

      resetStore: () => {
        cancelAllPendingNoteWrites();
        cancelAllPendingMetadataUpdates();
        set({
          items: [],
          currentNoteId: null,
          expandedFolders: [],
          rootFolderPath: null,
          rootFolderId: null,
          isLoading: false,
          recentNotes: [],
          pinnedNotes: [],
          openNoteIds: [],
          dirtyNoteIds: [],
          recoveredDrafts: {},
          sidebarWidth: 280,
          editorSplitRatio: 50,
          selectedTags: [],
          savedWorkspaceViews: [],
          customTemplates: [],
          scheduledNotes: [],
        });

        if (typeof window !== "undefined") {
          try {
            window.localStorage.removeItem("marky-storage");
            clearDraftCache();
            clearNoteHistory();
          } catch (error) {
            console.error("Failed to clear persisted store:", error);
          }
        }
      },
    }),
    {
      // Every window shares one `localStorage`, so a window opened on its own
      // vault persists under its own key. The main window keeps the original
      // name, which is what existing installs restore from.
      name: notesStorageKey(),
      storage: createJSONStorage(() => {
        const isTestEnv = Boolean(
          typeof import.meta !== "undefined" && import.meta.env && import.meta.env.VITEST
        );
        let pendingKey = null;
        let pendingVal = null;
        let timer = null;
        let lastWritten = null;

        const flushNow = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (pendingKey !== null && pendingVal !== null && typeof window !== "undefined") {
            try {
              if (pendingVal !== lastWritten) {
                window.localStorage.setItem(pendingKey, pendingVal);
                lastWritten = pendingVal;
              }
            } catch {
              // Ignore quota errors gracefully
            }
          }
          pendingKey = null;
          pendingVal = null;
        };

        if (typeof window !== "undefined" && !isTestEnv) {
          window.addEventListener("beforeunload", flushNow);
          window.addEventListener("pagehide", flushNow);
        }

        return {
          getItem: (name) => {
            if (typeof window === "undefined") return null;
            return window.localStorage.getItem(name);
          },
          setItem: (name, value) => {
            if (typeof window === "undefined") return;
            if (value === lastWritten) return;
            if (isTestEnv) {
              try {
                window.localStorage.setItem(name, value);
                lastWritten = value;
              } catch {
                // ignore
              }
              return;
            }
            pendingKey = name;
            pendingVal = value;
            if (timer !== null) clearTimeout(timer);
            timer = setTimeout(flushNow, 300);
          },
          removeItem: (name) => {
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            pendingKey = null;
            pendingVal = null;
            lastWritten = null;
            if (typeof window !== "undefined") {
              window.localStorage.removeItem(name);
            }
          },
        };
      }),
      partialize: (() => {
        const slimCache = new WeakMap();
        const MAX_PERSISTED_VAULT_ITEMS = 1500;
        const slimItems = (items) => {
          if (!Array.isArray(items)) return [];
          const hit = slimCache.get(items);
          if (hit) return hit;
          const out = [];
          let vaultCount = 0;
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.type === "note" && item.filePath && !item.isLoose) {
              if (vaultCount >= MAX_PERSISTED_VAULT_ITEMS) continue;
              vaultCount++;
              // Slim skeleton only: drops heavy derived arrays (links, tags, properties)
              // and note body so 1,500 items fit in ~150 KB instead of 4+ MB.
              out.push({
                id: item.id,
                name: item.name,
                parentId: item.parentId,
                type: item.type,
                kind: item.kind,
                filePath: item.filePath,
                content: null,
              });
            } else if (item.type === "folder" && item.filePath) {
              if (vaultCount >= MAX_PERSISTED_VAULT_ITEMS) continue;
              vaultCount++;
              out.push({
                id: item.id,
                name: item.name,
                parentId: item.parentId,
                type: item.type,
                filePath: item.filePath,
              });
            } else {
              out.push(item);
            }
          }
          slimCache.set(items, out);
          return out;
        };

        return (state) => ({
          items: slimItems(state.items),
          currentNoteId: state.currentNoteId,
          expandedFolders: state.expandedFolders,
          rootFolderPath: state.rootFolderPath,
          rootFolderId: state.rootFolderId,
          recentNotes: state.recentNotes,
          pinnedNotes: state.pinnedNotes,
          openNoteIds: state.openNoteIds,
          sidebarWidth: state.sidebarWidth,
          editorSplitRatio: state.editorSplitRatio,
          recentWorkspaces: state.recentWorkspaces,
          savedWorkspaceViews: state.savedWorkspaceViews,
        });
      })(),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        // Loose files (opened from anywhere) and scratch buffers live in `items`
        // independent of any vault, so they restore automatically. Keep only those
        // when we drop the vault below.
        const looseItems = (state.items || []).filter((item) => !item.filePath || item.isLoose);
        const looseIds = new Set(looseItems.map((item) => item.id));

        // A window opened for a specific vault always shows that vault, whatever
        // was persisted and whatever "reopen last workspace" says — the user
        // named the folder when they opened the window.
        if (windowVaultPath) {
          if (state.rootFolderPath === windowVaultPath) {
            state.refreshRootFromDisk?.();
          } else {
            state.loadFolderFromSystem?.({
              folderPath: windowVaultPath,
              folderName: folderNameOf(windowVaultPath),
            });
          }
          return;
        }

        if (!state.rootFolderPath) return; // no vault: keep whatever was persisted (loose files)

        // Dynamically read the setting so we don't create a circular dep
        const { openRecentOnStartup } = window.__markySettings?.getState?.() ?? {};
        const shouldReopen = openRecentOnStartup !== false; // default true if setting not yet loaded
        if (shouldReopen) {
          state.refreshRootFromDisk?.();
        } else {
          // Drop the persisted workspace (so the home screen shows) but keep loose files.
          state.rootFolderPath = null;
          state.rootFolderId = null;
          state.items = looseItems;
          state.openNoteIds = (state.openNoteIds || []).filter((id) => looseIds.has(id));
          state.currentNoteId = looseIds.has(state.currentNoteId) ? state.currentNoteId : null;
        }
      },
    }
  )
);

if (typeof window !== "undefined") {
  window.useNotesStore = useNotesStore;
}

export default useNotesStore;
