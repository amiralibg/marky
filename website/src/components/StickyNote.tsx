import { X } from "lucide-react";
import { useRef, useState, type CSSProperties } from "react";
import { resolveTextDirection } from "../lib/bidi";
import { useInView } from "../lib/motion";
import { arrowMove, useDrag } from "../lib/useDrag";

export type Paper = "yellow" | "pink" | "mint" | "blue";

type Props = {
  /** What it says, and what is on the ones under it, top first. */
  notes: string[];
  paper: Paper;
  tilt: number;
  className: string;
};

/**
 * A note stuck to the page. It can be dragged about, and peeled off to see
 * whether there is another one under it.
 */
export default function StickyNote({ notes, paper, tilt, className }: Props) {
  const [spotRef, seen] = useInView<HTMLDivElement>({ once: true });
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [top, setTop] = useState(0);
  const [leaving, setLeaving] = useState(false);
  const drag = useDrag(ref, { position, onDrop: setPosition });

  const text = notes[top];
  if (text === undefined) return null;
  const peel = () => setLeaving(true);

  return (
    <div ref={spotRef} className={`sticky-spot ${className}`}>
      {notes[top + 1] !== undefined && (
        <div
          className="sticky-note sticky-under"
          data-paper={paper}
          aria-hidden
          style={{ "--tilt": `${tilt * -0.4}deg` } as CSSProperties}
        />
      )}
      <div
        key={top}
        ref={ref}
        className="sticky-note"
        data-paper={paper}
        data-stuck={seen || undefined}
        data-leaving={leaving || undefined}
        style={{ "--tilt": `${tilt}deg` } as CSSProperties}
        tabIndex={0}
        role="group"
        aria-label="Sticky note. Move it with the arrow keys."
        onKeyDown={(event) => {
          const next = arrowMove(event.key, position);
          if (!next || event.target !== event.currentTarget) return;
          event.preventDefault();
          setPosition(next);
        }}
        onAnimationEnd={(event) => {
          if (event.animationName !== "peel-off") return;
          setLeaving(false);
          setPosition({ x: 0, y: 0 });
          setTop((n) => n + 1);
        }}
        {...drag}
      >
        <p dir={resolveTextDirection(text) ?? "ltr"}>{text}</p>
        <button
          type="button"
          className="sticky-peel"
          onClick={peel}
          aria-label="Peel this note off"
        >
          <X size={13} strokeWidth={2.25} aria-hidden />
        </button>
      </div>
    </div>
  );
}
