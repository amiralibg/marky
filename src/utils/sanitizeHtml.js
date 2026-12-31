import DOMPurify from "dompurify";

/**
 * Notes are untrusted input.
 *
 * Markdown allows raw HTML, and this page can reach the file system through
 * Tauri, so a note someone sent you with `<img src=x onerror=…>` in it used to
 * run as Marky. Everything a note renders to goes through here first: markup
 * survives, anything that executes does not.
 */

const CONFIG = {
  // KaTeX keeps its TeX source in <semantics><annotation> for screen readers
  // and for copying; DOMPurify drops both by default and spills the text.
  ADD_TAGS: ["semantics", "annotation", "iframe"],
  ADD_ATTR: ["target", "controls", "preload", "open", "encoding"],
  FORBID_TAGS: [
    "style",
    "form",
    "base",
    "link",
    "meta",
    "object",
    "embed",
    "dialog",
    "area",
    "map",
  ],
  FORBID_ATTR: ["xlink:href"],
  // `name` and `id` clashes with `document` properties are handled by
  // SANITIZE_DOM, on by default. Local files arrive on Tauri's asset scheme.
  ALLOWED_URI_REGEXP:
    /^(?:(?:https?|mailto|tel|sms|callto|xmpp|asset|file|marky-doc|obsidian|blob):|data:(?:image|audio|video)\/|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
};

const XHTML = "http://www.w3.org/1999/xhtml";
let purifier = null;

/** Judged as the browser will resolve it, not by how it is spelled. */
const isLocalPdf = (src) => {
  try {
    const url = new URL(src || "", window.location.href);
    const local =
      url.protocol === "asset:" ||
      url.hostname === "asset.localhost" ||
      url.origin === window.location.origin;
    return local && /\.pdf$/i.test(url.pathname);
  } catch {
    return false;
  }
};

const getPurifier = () => {
  if (purifier) return purifier;
  purifier = DOMPurify(window);
  purifier.addHook("uponSanitizeElement", (node, data) => {
    // The only frame Marky draws is its own PDF viewer, over a local file.
    if (data.tagName !== "iframe") return;
    const local = isLocalPdf(node.getAttribute?.("src"));
    if (!local || !node.classList?.contains("md-pdf-frame")) node.remove();
  });
  purifier.addHook("afterSanitizeAttributes", (node) => {
    // Only an HTML link is a link: the click handler that sends it to the
    // browser knows those. SVG and MathML have their own, which would load in
    // the app's window.
    if (node.hasAttribute?.("href") && !(node.tagName === "A" && node.namespaceURI === XHTML)) {
      node.removeAttribute("href");
    }
    // An overlay drawn by a note could pass itself off as part of the app.
    // Anything but the harmless values goes, `var(…)` included.
    const position = node.style?.getPropertyValue("position");
    if (position && !/^(?:static|relative)$/.test(position)) node.style.removeProperty("position");
  });
  return purifier;
};

/** Safe, detached DOM for a string of rendered note HTML. */
export const sanitizeToFragment = (html) =>
  getPurifier().sanitize(html || "", { ...CONFIG, RETURN_DOM_FRAGMENT: true });

/** The same, as a string. */
export const sanitizeHtml = (html) => getPurifier().sanitize(html || "", CONFIG);

/** Links a note may hand to the system browser. */
export const isExternalUrl = (href) => /^(?:https?|mailto|tel):/i.test(href || "");
