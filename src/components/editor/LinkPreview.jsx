import { useEffect, useLayoutEffect, useRef, useState } from "react";
import useNotesStore from "../../store/notesStore";
import { isHtmlDocument } from "../../utils/documentKind";
import { renderMarkdownFragment } from "./markdownPreview";

const OPEN_DELAY = 350;
const CLOSE_DELAY = 160;
const EXCERPT = 1600;
const WIDTH = 380;
const GAP = 8;

/** The opening of a note, or of the section a link points at. */
const excerptOf = (note, target) => {
  let text = note.content || "";
  const heading = target.split("#")[1]?.trim();
  if (heading && !heading.startsWith("^")) {
    const at = text.search(
      new RegExp(`^#{1,6}\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "im")
    );
    if (at > 0) text = text.slice(at);
  }
  if (text.length <= EXCERPT) return text;
  // Not in the middle of a block, where half a table or fence would show.
  const cut = text.lastIndexOf("\n\n", EXCERPT);
  return text.slice(0, cut > EXCERPT / 3 ? cut : EXCERPT);
};

const hasOwnTitle = (note) => /^\s*(?:---\n[\s\S]*?\n---\s*)?#\s/.test(note.content || "");

/**
 * Rest the pointer on a wiki link and read the note behind it.
 *
 * One card for the whole editor, listening where the links bubble to, so it
 * costs nothing until a pointer stops on one.
 */
export default function LinkPreview({ containerRef, onOpen }) {
  const [card, setCard] = useState(null);
  const cardRef = useRef(null);
  const bodyRef = useRef(null);
  const timer = useRef(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    const later = (fn, delay) => {
      clearTimeout(timer.current);
      timer.current = setTimeout(fn, delay);
    };
    const close = () => {
      clearTimeout(timer.current);
      setCard(null);
    };
    const onOver = (event) => {
      if (event.pointerType === "touch" || event.buttons) return;
      const link = event.target.closest?.("[data-wikilink-target]");
      if (!link) return;
      const target = link.getAttribute("data-wikilink-target");
      later(() => {
        const note = useNotesStore.getState().findNoteByLinkTarget(target);
        if (!note || isHtmlDocument(note) || !link.isConnected) return;
        setCard({ note, target, rect: link.getBoundingClientRect() });
      }, OPEN_DELAY);
    };
    const onOut = (event) => {
      if (event.target.closest?.("[data-wikilink-target]")) later(() => setCard(null), CLOSE_DELAY);
    };
    container.addEventListener("pointerover", onOver);
    container.addEventListener("pointerout", onOut);
    container.addEventListener("scroll", close, { capture: true, passive: true });
    container.addEventListener("pointerdown", close);
    window.addEventListener("keydown", close);
    return () => {
      close();
      container.removeEventListener("pointerover", onOver);
      container.removeEventListener("pointerout", onOut);
      container.removeEventListener("scroll", close, { capture: true });
      container.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", close);
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    if (!card || !bodyRef.current || !cardRef.current) return;
    const fragment = renderMarkdownFragment(excerptOf(card.note, card.target));
    for (const el of fragment.querySelectorAll("[id]")) el.removeAttribute("id");
    bodyRef.current.replaceChildren(fragment);

    // Below the link, or above it when there is more room there.
    const { rect } = card;
    const el = cardRef.current;
    const height = el.offsetHeight;
    const below = window.innerHeight - rect.bottom - GAP;
    const top = below >= height || below >= rect.top ? rect.bottom + GAP : rect.top - GAP - height;
    const left = Math.min(Math.max(12, rect.left), window.innerWidth - WIDTH - 12);
    el.style.top = `${Math.max(12, top)}px`;
    el.style.left = `${left}px`;
    el.style.transformOrigin = `${rect.left - left + rect.width / 2}px ${top > rect.top ? "0" : "100%"}`;
  }, [card]);

  if (!card) return null;
  return (
    <div
      ref={cardRef}
      className="link-preview fixed z-50 overflow-hidden rounded-card"
      style={{ width: WIDTH }}
      role="tooltip"
      onPointerEnter={() => clearTimeout(timer.current)}
      onPointerLeave={() => setCard(null)}
      onClick={(event) => {
        event.preventDefault();
        setCard(null);
        onOpen(card.target);
      }}
    >
      {!hasOwnTitle(card.note) && (
        <div dir="auto" className="truncate px-4 pt-3 text-[12px] font-semibold text-text-muted">
          {card.note.name}
        </div>
      )}
      <div className="link-preview-body px-4 pb-4 pt-3">
        <div ref={bodyRef} className="markdown-preview" />
      </div>
    </div>
  );
}
