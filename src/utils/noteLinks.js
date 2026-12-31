/**
 * Resolve an ordinary markdown link, `[text](../Plans/Q3.md)`, to a note.
 *
 * Wiki links name a note; these give a path, relative to the note they are in
 * or (starting with `/`) to the vault, the way GitHub and most editors read
 * them. The extension may be missing and the path may be percent-encoded.
 */

const DOCUMENT = /\.(?:md|markdown|txt|html?)$/i;

const collapse = (path) => {
  const out = [];
  for (const part of path.split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
};

const slashes = (path = "") => path.replace(/\\/g, "/");

export function resolveNoteHref(href, { notePath = "", rootFolderPath = "", items = [] } = {}) {
  let path = String(href || "").split("#")[0];
  if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not percent-encoded after all: a `%` in a file name.
  }
  path = slashes(path);

  const root = slashes(rootFolderPath || "").replace(/\/+$/, "");
  const folder = slashes(notePath || "").replace(/\/[^/]*$/, "");
  const candidates = path.startsWith("/")
    ? [`${root}${path}`, path]
    : [`${folder}/${path}`, `${root}/${path}`];

  const wanted = new Set();
  for (const candidate of candidates) {
    const full = collapse(candidate).toLowerCase();
    wanted.add(full);
    if (!DOCUMENT.test(full)) wanted.add(`${full}.md`);
  }
  return (
    items.find(
      (item) =>
        item.type === "note" &&
        item.filePath &&
        wanted.has(collapse(slashes(item.filePath)).toLowerCase())
    ) || null
  );
}
