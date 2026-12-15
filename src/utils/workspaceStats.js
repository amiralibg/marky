import { stripDocumentExtension } from "./documentKind";

/** Zero-allocation word counter (avoids allocating a giant word array per note). */
export const countWords = (text = "") => {
  if (!text) return 0;
  let count = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isSpace =
      code === 32 ||
      code === 10 ||
      code === 13 ||
      code === 9 ||
      code === 12 ||
      code === 11 ||
      code === 160;
    if (isSpace) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      count++;
    }
  }
  return count;
};

const stripCodeBlocks = (content = "") =>
  content
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]+`/g, "")
    .replace(/%%[\s\S]*?%%/g, "");

const extractTags = (content = "") => {
  const tagRegex = /(?:^|[\s([{،؛:])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu;
  const tags = [];
  let match;

  while ((match = tagRegex.exec(stripCodeBlocks(content))) !== null) {
    tags.push(match[1].toLowerCase());
  }

  return tags;
};

const stripExtension = (name = "") => stripDocumentExtension(name);

const buildLinkKey = (value = "") => {
  const raw = String(value || "");
  const hashIdx = raw.indexOf("#");
  const clean = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  return stripExtension(clean).trim().toLowerCase();
};

const extractWikiLinks = (content = "") => {
  const wikiLinkRegex = /(?<!!)\[\[([^\]]+)\]\]/g;
  const links = [];
  let match;

  while ((match = wikiLinkRegex.exec(stripCodeBlocks(content))) !== null) {
    const [targetRaw] = match[1].trim().split("|");
    const key = buildLinkKey(targetRaw);
    if (key) links.push(key);
  }

  return [...new Set(links)];
};

const getNoteLinkKeys = (note) =>
  Array.isArray(note.links)
    ? note.links.map((link) => link.key).filter(Boolean)
    : extractWikiLinks(note.content || "");

export const calculateWorkspaceStats = (notes, referenceDate = new Date()) => {
  const noteKeys = new Set();
  for (let i = 0; i < notes.length; i++) {
    const k = buildLinkKey(notes[i].name);
    if (k) noteKeys.add(k);
    const aliases = notes[i].properties?.aliases;
    if (Array.isArray(aliases)) {
      for (let a = 0; a < aliases.length; a++) {
        const ak = buildLinkKey(aliases[a]);
        if (ak) noteKeys.add(ak);
      }
    }
  }
  const incomingCounts = new Map();
  const tagCounts = new Map();
  const brokenLinks = new Map();
  const outgoingCounts = new Array(notes.length);
  const sevenDaysAgo = referenceDate.getTime() - 7 * 86400000;
  let outgoingLinkCount = 0;
  let recentlyUpdatedCount = 0;
  let latestUpdatedAt = null;
  let latestUpdatedMs = 0;

  notes.forEach((note, idx) => {
    const noteTags = Array.isArray(note.tags) ? note.tags : extractTags(note.content || "");
    for (let i = 0; i < noteTags.length; i++) {
      const tag = noteTags[i];
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }

    const noteLinks = getNoteLinkKeys(note);
    outgoingCounts[idx] = noteLinks.length;
    outgoingLinkCount += noteLinks.length;

    for (let i = 0; i < noteLinks.length; i++) {
      const key = noteLinks[i];
      if (noteKeys.has(key)) {
        incomingCounts.set(key, (incomingCounts.get(key) || 0) + 1);
      } else {
        brokenLinks.set(key, (brokenLinks.get(key) || 0) + 1);
      }
    }

    const updatedAt = note.updatedAt || note.createdAt;
    const updatedTime = updatedAt ? new Date(updatedAt).getTime() : NaN;
    if (!Number.isNaN(updatedTime)) {
      if (updatedTime >= sevenDaysAgo) recentlyUpdatedCount += 1;
      if (!latestUpdatedAt || updatedTime > latestUpdatedMs) {
        latestUpdatedAt = updatedAt;
        latestUpdatedMs = updatedTime;
      }
    }
  });

  let orphanCount = 0;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    const key = buildLinkKey(note.name);
    if ((outgoingCounts[i] || 0) === 0 && !incomingCounts.has(key)) {
      orphanCount++;
    }
  }

  return {
    brokenLinkCount: brokenLinks.size,
    latestUpdatedAt,
    orphanCount,
    recentlyUpdatedCount,
    topTags: Array.from(tagCounts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((first, second) => second.count - first.count || first.tag.localeCompare(second.tag))
      .slice(0, 6),
    wikiLinkCount: outgoingLinkCount,
  };
};
