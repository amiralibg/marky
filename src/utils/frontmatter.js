const FRONTMATTER_BOUNDARY = "---";

const isOpeningBoundary = (line) => line.trim() === FRONTMATTER_BOUNDARY;
const isClosingBoundary = (line) => {
  const t = line.trim();
  return t === FRONTMATTER_BOUNDARY || t === "...";
};

// Preserve original Unicode/camelCase keys (e.g. `cssClasses`, `عنوان`) while
// still sanitizing whitespace/control chars for newly written keys.
const sanitizeKey = (key) =>
  String(key || "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_-]/gu, "");

const escapeQuotedValue = (value) => String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

const parseScalar = (rawValue) => {
  const value = (rawValue || "").trim();
  if (!value) return "";

  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }

  return value;
};

const parseInlineList = (value) => {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;

  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];

  return inner
    .split(/[,،]/)
    .map((item) => parseScalar(item.trim()))
    .filter(Boolean);
};

const stringifyScalar = (value) => {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (/[:#[\]{},&*!|>'"%@`\n]/.test(text) || /^\s|\s$/.test(text)) {
    return `"${escapeQuotedValue(text)}"`;
  }
  return text;
};

const normalizeList = (value, { splitSpaces = false } = {}) => {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    const parts =
      splitSpaces && !trimmed.includes(",") && !trimmed.includes("،")
        ? trimmed.split(/\s+/)
        : trimmed.split(/[,،]/);
    return parts.map((item) => item.trim()).filter(Boolean);
  }

  return [];
};

/**
 * Fast O(1)-bailout frontmatter parser.
 * If the document doesn't open with `---`, avoids splitting the whole document.
 * Preserves Unicode/Persian keys and original key casing (critical for Obsidian
 * vaults using `cssClasses`, `dateCreated`, etc.).
 */
export const parseFrontmatter = (content = "") => {
  const text = String(content || "");
  // O(1) fast path: no frontmatter -> avoid splitting/copying large documents!
  if (!text.startsWith("---")) {
    const firstNonSpace = text.search(/\S/);
    if (firstNonSpace === -1 || !text.startsWith("---", firstNonSpace)) {
      return {
        attributes: {},
        body: text.includes("\r") ? text.replace(/\r\n/g, "\n") : text,
        hasFrontmatter: false,
        raw: "",
      };
    }
  }

  const normalized = text.includes("\r") ? text.replace(/\r\n/g, "\n") : text;
  const firstNl = normalized.indexOf("\n");
  if (firstNl === -1 || !isOpeningBoundary(normalized.slice(0, firstNl))) {
    return {
      attributes: {},
      body: normalized,
      hasFrontmatter: false,
      raw: "",
    };
  }

  // Scan only lines inside the frontmatter header instead of splitting the entire body.
  let pos = firstNl + 1;
  let endStart = -1;
  let endAfter = -1;
  const frontmatterLines = [];

  while (pos <= normalized.length) {
    const nextNl = normalized.indexOf("\n", pos);
    const lineEnd = nextNl === -1 ? normalized.length : nextNl;
    const line = normalized.slice(pos, lineEnd);
    if (isClosingBoundary(line)) {
      endStart = pos;
      endAfter = nextNl === -1 ? normalized.length : nextNl + 1;
      break;
    }
    frontmatterLines.push(line);
    if (nextNl === -1) break;
    pos = nextNl + 1;
  }

  if (endStart === -1) {
    return {
      attributes: {},
      body: normalized,
      hasFrontmatter: false,
      raw: "",
    };
  }

  const attributes = {};
  let currentKey = null;

  for (let i = 0; i < frontmatterLines.length; i++) {
    const line = frontmatterLines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem && currentKey) {
      if (!Array.isArray(attributes[currentKey])) {
        attributes[currentKey] = attributes[currentKey] ? [attributes[currentKey]] : [];
      }
      attributes[currentKey].push(parseScalar(listItem[1]));
      continue;
    }

    // Preserve nested indented lines as raw block text rather than dropping them
    if (/^\s+\S/.test(line) && currentKey) {
      continue;
    }

    const pair = /^([\p{L}\p{N}_-][\p{L}\p{N}_\s-]*):\s*(.*)$/u.exec(line);
    if (!pair) continue;

    const key = sanitizeKey(pair[1]);
    if (!key) continue;
    currentKey = key;

    const rawValue = pair[2] || "";
    const inlineList = parseInlineList(rawValue);
    attributes[currentKey] = inlineList !== null ? inlineList : parseScalar(rawValue);
  }

  return {
    attributes,
    body: normalized.slice(endAfter),
    hasFrontmatter: true,
    raw: frontmatterLines.join("\n"),
  };
};

export const stringifyFrontmatter = (attributes = {}) => {
  const lines = [];

  Object.entries(attributes).forEach(([rawKey, value]) => {
    const key = sanitizeKey(rawKey);
    if (!key) return;

    if (Array.isArray(value)) {
      const list = normalizeList(value);
      if (list.length === 0) return;
      lines.push(`${key}:`);
      list.forEach((item) => {
        lines.push(`  - ${stringifyScalar(item)}`);
      });
      return;
    }

    const scalar = stringifyScalar(value);
    if (!scalar) return;
    lines.push(`${key}: ${scalar}`);
  });

  return lines.join("\n");
};

const getCaseInsensitiveAttr = (attributes, ...names) => {
  if (!attributes) return undefined;
  for (const name of names) {
    if (attributes[name] !== undefined) return attributes[name];
  }
  const lowerSet = new Set(names.map((n) => n.toLowerCase()));
  for (const [key, val] of Object.entries(attributes)) {
    if (lowerSet.has(key.toLowerCase())) return val;
  }
  return undefined;
};

/**
 * Surgically update specific keys in an existing raw frontmatter block while
 * leaving untouched keys, nested YAML objects, and comments intact!
 */
const patchRawFrontmatter = (rawFrontmatter, updates) => {
  const lines = rawFrontmatter ? rawFrontmatter.split("\n") : [];
  const updateKeys = new Map();
  for (const [k, v] of Object.entries(updates)) {
    updateKeys.set(k.toLowerCase(), { key: k, value: v });
  }

  const out = [];
  const handled = new Set();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const pair = /^([\p{L}\p{N}_-][\p{L}\p{N}_\s-]*):\s*(.*)$/u.exec(line);
    if (pair) {
      const sanitized = sanitizeKey(pair[1]);
      const lower = sanitized.toLowerCase();
      if (updateKeys.has(lower)) {
        // Consume any indented continuation lines belonging to this key
        i++;
        // (a list may also stand at the margin, which YAML allows)
        while (i < lines.length && (/^\s*-(?:\s|$)/.test(lines[i]) || /^\s+\S/.test(lines[i]))) {
          i++;
        }
        const { key, value } = updateKeys.get(lower);
        handled.add(lower);
        const serialized = stringifyFrontmatter({ [key]: value });
        if (serialized) out.push(serialized);
        continue;
      }
    }
    out.push(line);
    i++;
  }

  for (const [lower, { key, value }] of updateKeys.entries()) {
    if (handled.has(lower)) continue;
    const serialized = stringifyFrontmatter({ [key]: value });
    if (serialized) out.push(serialized);
  }

  return out.join("\n").trim();
};

/** A `--- … ---` block with only `updates` changed; an empty value drops its key. */
export const patchFrontmatterBlock = (block, updates) => {
  const patched = patchRawFrontmatter(parseFrontmatter(block).raw, updates);
  return patched ? `${FRONTMATTER_BOUNDARY}\n${patched}\n${FRONTMATTER_BOUNDARY}` : "";
};

export const writeFrontmatter = (content = "", attributes = {}) => {
  const parsed = parseFrontmatter(content);
  const serialized = stringifyFrontmatter(attributes);
  const body = parsed.body || "";

  if (!serialized) {
    return body.replace(/^\n+/, "");
  }

  return `${FRONTMATTER_BOUNDARY}\n${serialized}\n${FRONTMATTER_BOUNDARY}\n${body.replace(/^\n*/, "")}`;
};

export const getNoteProperties = (content = "") => {
  const parsed = parseFrontmatter(content);
  const attributes = parsed.attributes || {};
  const aliasesVal = getCaseInsensitiveAttr(attributes, "aliases", "alias");
  const tagsVal = getCaseInsensitiveAttr(attributes, "tags", "tag");
  const statusVal = getCaseInsensitiveAttr(attributes, "status");
  const typeVal = getCaseInsensitiveAttr(attributes, "type");
  const dirVal = getCaseInsensitiveAttr(attributes, "dir", "direction");
  const rtlVal = getCaseInsensitiveAttr(attributes, "rtl");

  return {
    attributes,
    aliases: normalizeList(aliasesVal),
    tags: normalizeList(tagsVal, { splitSpaces: true }).map((t) => t.replace(/^#+/, "")),
    status: typeof statusVal === "string" ? statusVal : "",
    type: typeof typeVal === "string" ? typeVal : "",
    dir: typeof dirVal === "string" ? dirVal : "",
    rtl: typeof rtlVal === "string" ? rtlVal : "",
    hasFrontmatter: parsed.hasFrontmatter,
  };
};

export const mergeNoteProperties = (content = "", properties = {}) => {
  const parsed = parseFrontmatter(content);
  const updates = {};
  if ("aliases" in properties) {
    updates.aliases = normalizeList(properties.aliases);
    updates.alias = "";
  }
  if ("status" in properties) updates.status = properties.status || "";
  if ("type" in properties) updates.type = properties.type || "";
  if ("tags" in properties) updates.tags = normalizeList(properties.tags);
  if ("dir" in properties) updates.dir = properties.dir || "";

  // Preserve unknown/nested Obsidian YAML fields and comments when frontmatter exists
  if (parsed.hasFrontmatter) {
    const patched = patchRawFrontmatter(parsed.raw, updates);
    const body = parsed.body || "";
    if (!patched) return body.replace(/^\n+/, "");
    return `${FRONTMATTER_BOUNDARY}\n${patched}\n${FRONTMATTER_BOUNDARY}\n${body.replace(/^\n*/, "")}`;
  }

  const nextAttributes = {
    ...(parsed.attributes || {}),
    ...updates,
  };
  delete nextAttributes.alias;

  return writeFrontmatter(content, nextAttributes);
};
