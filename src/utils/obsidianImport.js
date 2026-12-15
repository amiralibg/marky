import { exists, readTextFile } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import { joinPath } from "./attachments";
import { RTL_CHAR } from "./bidi";

/**
 * Extract file paths from Obsidian's `.obsidian/bookmarks.json` (nested groups supported)
 * or legacy `.obsidian/starred.json`.
 */
export function extractObsidianBookmarkPaths(bookmarksJson, starredJson) {
  const paths = [];
  const seen = new Set();
  const pushPath = (p) => {
    if (!p || typeof p !== "string") return;
    const cleaned = p.replace(/\\/g, "/").replace(/^\/+/, "").trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      paths.push(cleaned);
    }
  };

  const walk = (items) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "file" && item.path) {
        pushPath(item.path);
      } else if (Array.isArray(item.items)) {
        walk(item.items);
      }
    }
  };

  if (bookmarksJson && Array.isArray(bookmarksJson.items)) {
    walk(bookmarksJson.items);
  }
  if (starredJson && Array.isArray(starredJson.items)) {
    for (const item of starredJson.items) {
      if (item?.type === "file" && item.path) pushPath(item.path);
    }
  }
  return paths;
}

/**
 * Pure parser for raw `.obsidian/*.json` file contents.
 * Maps Obsidian preferences cleanly onto Marky's workspace settings.
 */
export function parseObsidianConfig(rawFiles = {}) {
  const safeParse = (text) => {
    if (!text || typeof text !== "string") return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };

  const app = safeParse(rawFiles["app.json"]) || {};
  const dailyNotes = safeParse(rawFiles["daily-notes.json"]) || {};
  const templates = safeParse(rawFiles["templates.json"]) || {};
  const appearance = safeParse(rawFiles["appearance.json"]) || {};
  const bookmarks = safeParse(rawFiles["bookmarks.json"]);
  const starred = safeParse(rawFiles["starred.json"]);
  const communityPlugins = safeParse(rawFiles["community-plugins.json"]);

  // Obsidian defaults to wikilinks (`useMarkdownLinks` omitted or false)
  const imageLinkStyle = app.useMarkdownLinks === true ? "markdown" : "wikilink";

  // Obsidian `attachmentFolderPath`:
  // - "/" or "" -> vault root
  // - "./" -> same folder as current note
  // - "./assets" -> subfolder under current note
  // - "Attachments" -> vault-root folder
  let attachmentFolder = null;
  if (typeof app.attachmentFolderPath === "string") {
    const trimmed = app.attachmentFolderPath.trim();
    attachmentFolder = trimmed === "/" ? "" : trimmed;
  }

  const ignoreFilters = Array.isArray(app.userIgnoreFilters)
    ? app.userIgnoreFilters.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const bookmarkPaths = extractObsidianBookmarkPaths(bookmarks, starred);
  const plugins = Array.isArray(communityPlugins) ? communityPlugins.map((p) => String(p)) : [];

  const colorScheme =
    appearance.theme === "obsidian" ? "dark" : appearance.theme === "moonstone" ? "light" : null;

  return {
    attachmentFolder,
    imageLinkStyle,
    ignoreFilters,
    showLineNumbers: typeof app.showLineNumber === "boolean" ? app.showLineNumber : null,
    dailyNotesFolder: typeof dailyNotes.folder === "string" ? dailyNotes.folder.trim() : "",
    dailyNotesFormat:
      typeof dailyNotes.format === "string" && dailyNotes.format.trim()
        ? dailyNotes.format.trim()
        : "YYYY-MM-DD",
    dailyNotesTemplate: typeof dailyNotes.template === "string" ? dailyNotes.template.trim() : "",
    templatesFolder: typeof templates.folder === "string" ? templates.folder.trim() : "",
    bookmarkPaths,
    colorScheme,
    plugins,
    hasRtlPlugin: plugins.some((p) => /rtl|bidi|persian|farsi/i.test(p)),
    hasExcalidrawPlugin: plugins.some((p) => /excalidraw/i.test(p)),
    hasDataviewPlugin: plugins.some((p) => /dataview/i.test(p)),
  };
}

/**
 * Inspect an Obsidian vault's `.obsidian` folder (strictly read-only).
 * Returns `{ isObsidianVault: boolean, config: object | null }`.
 */
export async function inspectObsidianVault(vaultPath) {
  if (!vaultPath || typeof vaultPath !== "string") {
    return { isObsidianVault: false, config: null };
  }

  const obsidianDir = joinPath(vaultPath, ".obsidian");
  let hasDir = false;
  try {
    hasDir = await exists(obsidianDir);
  } catch {
    return { isObsidianVault: false, config: null };
  }

  if (!hasDir) {
    return { isObsidianVault: false, config: null };
  }

  const fileNames = [
    "app.json",
    "daily-notes.json",
    "templates.json",
    "appearance.json",
    "bookmarks.json",
    "starred.json",
    "community-plugins.json",
  ];

  const rawFiles = {};
  await Promise.all(
    fileNames.map(async (name) => {
      const fullPath = joinPath(obsidianDir, name);
      try {
        if (await exists(fullPath)) {
          rawFiles[name] = await readTextFile(fullPath);
        }
      } catch {
        // Skip unreadable/missing optional config files
      }
    })
  );

  return {
    isObsidianVault: true,
    config: parseObsidianConfig(rawFiles),
  };
}

/**
 * Analyze loaded vault notes for an Obsidian compatibility & health summary.
 */
export function analyzeObsidianNotes(items = []) {
  let noteCount = 0;
  let folderCount = 0;
  let wikiLinkCount = 0;
  let calloutCount = 0;
  let highlightCount = 0;
  let aliasCount = 0;
  let rtlNoteCount = 0;
  let excalidrawCount = 0;
  let dataviewBlockCount = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type === "folder") {
      folderCount++;
      continue;
    }
    if (item.type !== "note") continue;
    noteCount++;

    if (/\.excalidraw$/i.test(item.name || "") || /\.excalidraw\.md$/i.test(item.filePath || "")) {
      excalidrawCount++;
    }

    if (Array.isArray(item.links)) {
      wikiLinkCount += item.links.length;
    }
    if (Array.isArray(item.properties?.aliases)) {
      aliasCount += item.properties.aliases.length;
    }

    const content = typeof item.content === "string" ? item.content : "";
    if (!content) continue;

    if (RTL_CHAR.test(content)) rtlNoteCount++;
    const callouts = content.match(/^\s*>\s*\[![a-zA-Z0-9_-]+\]/gm);
    if (callouts) calloutCount += callouts.length;
    const highlights = content.match(/==(?=\S)[^=\n]*?\S==/g);
    if (highlights) highlightCount += highlights.length;
    const dataview = content.match(/```(?:dataview|dataviewjs|tasks)\b/gi);
    if (dataview) dataviewBlockCount += dataview.length;
  }

  return {
    noteCount,
    folderCount,
    wikiLinkCount,
    calloutCount,
    highlightCount,
    aliasCount,
    rtlNoteCount,
    excalidrawCount,
    dataviewBlockCount,
  };
}

/**
 * Copy an Obsidian vault into a fresh Marky folder on disk (skips `.obsidian` and `.trash`).
 */
export async function copyObsidianVaultToFolder(sourcePath, destinationPath) {
  return invoke("copy_vault_without_obsidian", {
    sourcePath,
    destinationPath,
  });
}

/**
 * Map Obsidian bookmark relative paths onto loaded Marky note IDs.
 */
export function resolveBookmarkNoteIds(bookmarkPaths = [], items = [], rootFolderPath = "") {
  if (!bookmarkPaths.length || !items.length) return [];
  const normRoot = (rootFolderPath || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const byRelPath = new Map();
  const byName = new Map();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type !== "note") continue;
    if (item.filePath) {
      const normFile = item.filePath.replace(/\\/g, "/").toLowerCase();
      const rel =
        normRoot && normFile.startsWith(`${normRoot}/`)
          ? normFile.slice(normRoot.length + 1)
          : normFile;
      byRelPath.set(rel, item.id);
      byRelPath.set(rel.replace(/\.md$/i, ""), item.id);
    }
    if (item.name) {
      byName.set(item.name.toLowerCase(), item.id);
    }
  }

  const ids = [];
  const seen = new Set();
  for (const bm of bookmarkPaths) {
    const key = bm.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    const id =
      byRelPath.get(key) ||
      byRelPath.get(key.replace(/\.md$/i, "")) ||
      byName.get(key.split("/").pop().replace(/\.md$/i, ""));
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}
