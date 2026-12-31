import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { resolveTextDirection } from "../lib/bidi";
import { findSecret, say } from "../lib/secrets";
import { arrowMove, useDrag } from "../lib/useDrag";
import type { Paper } from "./StickyNote";

/**
 * A pad of notes to write on. Whatever a visitor sticks on the page is theirs:
 * it is kept in this browser and sent nowhere, like everything else in Marky.
 */
type OwnNote = {
  id: number;
  text: string;
  paper: Paper;
  tilt: number;
  /** Across the page from 0 to 1, and down from the top of a section, so a
      note stays by what it was stuck to when the window changes size. */
  x: number;
  section: string;
  y: number;
};

const KEY = "marky-site-notes";
const PAPERS: Paper[] = ["yellow", "pink", "mint", "blue"];
const LIMIT = 24;
const SIZE = 184;

const load = (): OwnNote[] => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "[]") as OwnNote[];
    return saved
      .filter((note) => typeof note?.text === "string" && Number.isFinite(note.x + note.y))
      .map((note) => ({ ...note, paper: PAPERS.includes(note.paper) ? note.paper : "yellow" }))
      .slice(0, LIMIT);
  } catch {
    return [];
  }
};

const topOf = (el: Element) => el.getBoundingClientRect().top + window.scrollY;

/** The section a height on the page falls in. */
function sectionAt(y: number) {
  let found: Element | null = null;
  for (const el of document.querySelectorAll("main section[id]")) if (topOf(el) <= y) found = el;
  return found ?? document.querySelector("main section[id]");
}

const place = (left: number, top: number) => {
  const section = sectionAt(top);
  const width = document.documentElement.clientWidth;
  return {
    x: Math.min(1, Math.max(0, left / Math.max(1, width - SIZE))),
    section: section?.id ?? "top",
    y: Math.round(top - (section ? topOf(section) : 0)),
  };
};

const TASK = /^- \[([ xX])\] (.*)$/;

function Inline({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\*\*[^*]+\*\*|\[\[[^\]]+\]\])/g).map((part, i) =>
        part.startsWith("**") && part.length > 4 ? (
          <b key={i}>{part.slice(2, -2)}</b>
        ) : part.startsWith("[[") && part.length > 4 ? (
          <span key={i} className="sticky-link">
            {part.slice(2, -2)}
          </span>
        ) : (
          part
        )
      )}
    </>
  );
}

function Own({
  note,
  spot,
  fresh,
  onChange,
  onRemove,
}: {
  note: OwnNote;
  spot: { left: number; top: number };
  fresh: boolean;
  onChange: (change: Partial<OwnNote>) => void;
  onRemove: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(fresh);
  const [leaving, setLeaving] = useState(false);
  const move = (offset: { x: number; y: number }) =>
    onChange(place(spot.left + offset.x, spot.top + offset.y));
  const drag = useDrag(ref, {
    position: { x: 0, y: 0 },
    onDrop: move,
    onTap: () => setEditing(true),
  });
  const lines = note.text.split("\n");

  return (
    <div
      ref={ref}
      className="sticky-note sticky-own"
      data-paper={note.paper}
      data-stuck
      data-leaving={leaving || undefined}
      style={{ left: spot.left, top: spot.top, "--tilt": `${note.tilt}deg` } as CSSProperties}
      tabIndex={editing ? -1 : 0}
      role="group"
      aria-label="Your sticky note. Enter to write, arrow keys to move."
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        const next = arrowMove(event.key, { x: 0, y: 0 });
        if (next) {
          event.preventDefault();
          move(next);
        } else if (event.key === "Enter") {
          event.preventDefault();
          setEditing(true);
        }
      }}
      onAnimationEnd={(event) => {
        if (event.animationName === "peel-off") onRemove();
      }}
      {...drag}
    >
      {editing ? (
        <textarea
          autoFocus
          value={note.text}
          maxLength={160}
          dir={resolveTextDirection(note.text) ?? "auto"}
          placeholder="Write something. **Bold**, [[links]] and - [ ] tasks work."
          aria-label="Text of the note"
          onChange={(event) => onChange({ text: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Escape") event.currentTarget.blur();
          }}
          onBlur={() => {
            if (!note.text.trim()) {
              onRemove();
              return;
            }
            setEditing(false);
            findSecret("note");
          }}
        />
      ) : (
        <div className="sticky-text">
          {lines.map((line, i) => {
            const task = TASK.exec(line);
            const body = task ? task[2] : line;
            return (
              <p
                key={i}
                dir={resolveTextDirection(body) ?? "ltr"}
                data-task={task ? "" : undefined}
              >
                {task && (
                  <input
                    type="checkbox"
                    checked={task[1] !== " "}
                    aria-label={body || "Task"}
                    onChange={() =>
                      onChange({
                        text: lines
                          .map((other, n) =>
                            n === i ? `- [${task[1] === " " ? "x" : " "}] ${body}` : other
                          )
                          .join("\n"),
                      })
                    }
                  />
                )}
                <span>
                  <Inline text={body} />
                  {!body && "​"}
                </span>
              </p>
            );
          })}
        </div>
      )}
      <button
        type="button"
        className="sticky-peel"
        onClick={() => setLeaving(true)}
        aria-label="Peel this note off"
      >
        <X size={13} strokeWidth={2.25} aria-hidden />
      </button>
    </div>
  );
}

export default function NotePad() {
  const [notes, setNotes] = useState(load);
  const [shown, setShown] = useState(false);
  const [, relayout] = useState(0);
  const made = useRef(new Set<number>());

  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(notes));
    } catch {
      /* Private window: the notes last as long as the page. */
    }
  }, [notes]);

  useEffect(() => {
    const onScroll = () => setShown(window.scrollY > 320);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    // Sections move when fonts arrive, answers open or the window turns.
    const observer = new ResizeObserver(() => relayout((n) => n + 1));
    observer.observe(document.body);
    return () => {
      window.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, []);

  const change = useCallback((id: number, next: Partial<OwnNote>) => {
    setNotes((all) => all.map((note) => (note.id === id ? { ...note, ...next } : note)));
  }, []);

  const tear = () => {
    if (notes.length >= LIMIT) {
      say("The pad is empty. Peel one off to get it back.");
      return;
    }
    const width = document.documentElement.clientWidth;
    const id = Date.now();
    made.current.add(id);
    // Near the pad, and never exactly on the one before it.
    const nudge = (notes.length % 5) * 22;
    const left = Math.max(12, Math.min(width - SIZE - 12, width * 0.62 - nudge));
    const top = window.scrollY + window.innerHeight * 0.34 + nudge;
    setNotes((all) => [
      ...all,
      {
        id,
        text: "",
        paper: PAPERS[all.length % PAPERS.length],
        tilt: Math.round((Math.random() * 6 - 3) * 10) / 10,
        ...place(left, top),
      },
    ]);
  };

  const width = document.documentElement.clientWidth;
  return (
    <>
      {createPortal(
        <div className="own-notes">
          {notes.map((note) => {
            const section = document.getElementById(note.section) ?? document.querySelector("main");
            return (
              <Own
                key={note.id}
                note={note}
                fresh={made.current.has(note.id) && !note.text}
                spot={{
                  left: Math.round(note.x * (width - SIZE)),
                  top: Math.round((section ? topOf(section) : 0) + note.y),
                }}
                onChange={(next) => change(note.id, next)}
                onRemove={() => setNotes((all) => all.filter((other) => other.id !== note.id))}
              />
            );
          })}
        </div>,
        document.body
      )}
      <button
        type="button"
        className="note-pad"
        data-shown={shown || undefined}
        tabIndex={shown ? 0 : -1}
        aria-hidden={!shown}
        onClick={tear}
        aria-label="Stick a note on this page"
        title="Stick a note on this page"
      >
        <i aria-hidden />
        <i aria-hidden />
        <span aria-hidden>+</span>
      </button>
    </>
  );
}
