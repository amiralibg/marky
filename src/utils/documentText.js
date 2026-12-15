/**
 * The words a document holds, whatever its kind: a note's markdown as it is,
 * an HTML document's visible text (see htmlText.js) — never its tags,
 * scripts or styles. Search, the command palette, Home's word count and
 * excerpts all read documents through here, so an HTML report is found by
 * what it says and not by `class="kpi"`.
 */
import { isHtmlDocument } from "./documentKind";
import { countHtmlWords, extractHtmlText } from "./htmlText";
import { notePreview } from "./notePreview";
import { countWords } from "./workspaceStats";

// Keyed by document id (overwriting old versions in place) so editing a single
// HTML document never leaks thousands of old full-body copies into the cache.
const CACHE_LIMIT = 500;
const cache = new Map();
const wordCountCache = new Map();

export const documentText = (item) => {
  if (!item) return "";
  const content = item.content || "";
  if (!isHtmlDocument(item)) return content;
  const key = item.id ?? content;
  const hit = cache.get(key);
  if (hit !== undefined && hit.content === content) return hit.text;
  const text = extractHtmlText(content);
  cache.set(key, { content, text });
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return text;
};

/** Word count, cached per document content reference to avoid re-scanning unchanged vaults. */
export const documentWordCount = (item) => {
  if (!item) return 0;
  const content = item.content || "";
  if (!content) return 0;
  const key = item.id;
  if (key !== undefined) {
    const hit = wordCountCache.get(key);
    if (hit && hit.content === content) return hit.count;
  }
  const count = isHtmlDocument(item) ? countHtmlWords(content) : countWords(content);
  if (key !== undefined) {
    wordCountCache.set(key, { content, count });
    if (wordCountCache.size > 4000) wordCountCache.delete(wordCountCache.keys().next().value);
  }
  return count;
};

/** A short plain-text excerpt for previews and tooltips. */
export const documentExcerpt = (item, limit = 180) => {
  if (!item) return "";
  if (!isHtmlDocument(item)) return notePreview(item.content, limit);
  const text = documentText(item);
  if (text.length <= limit) return text;
  // Cut at a word boundary: drop the last word only when the limit split it.
  const head = text.slice(0, limit);
  const cut = /\s/.test(text[limit]) ? head : head.replace(/\s+\S*$/, "");
  return `${cut.trimEnd()}…`;
};
