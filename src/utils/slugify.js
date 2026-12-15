/**
 * Generate a URL-friendly slug from heading text.
 * Used for heading IDs in both the markdown preview and Table of Contents.
 * @param {string} text - The heading text to slugify
 * @returns {string} The slugified ID
 */
export function slugify(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\u200c\s_-]/gu, "")
    .replace(/\s+/g, "-");
}
