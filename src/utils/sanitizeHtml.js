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
  FORBID_TAGS: ["style", "form", "base", "link", "meta", "object", "embed", "dialog"],
  // `name` and `id` clashes with `document` properties are handled by
  // SANITIZE_DOM, on by default. Local files arrive on Tauri's asset scheme.
  ALLOWED_URI_REGEXP:
    /^(?:(?:https?|mailto|tel|sms|callto|xmpp|asset|file|marky-doc|obsidian|blob):|data:(?:image|audio|video)\/|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
};

let purifier = null;

const getPurifier = () => {
  if (purifier) return purifier;
  purifier = DOMPurify(window);
  purifier.addHook("uponSanitizeElement", (node, data) => {
    // The only frame Marky draws is its own PDF viewer, over a local file.
    if (data.tagName !== "iframe") return;
    const local = /^(?:asset:|https?:\/\/asset\.localhost\/|\/)/i.test(
      node.getAttribute?.("src") || ""
    );
    if (!local || !node.classList?.contains("md-pdf-frame")) node.remove();
  });
  purifier.addHook("afterSanitizeAttributes", (node) => {
    // An overlay drawn by a note could pass itself off as part of the app.
    const position = node.style?.position;
    if (position === "fixed" || position === "sticky") node.style.position = "";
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
