import type { ReactNode } from "react";
import { useReveal } from "../lib/motion";

/** Words that rise into place one after another when they scroll into view. */
export function Words({ text }: { text: string }) {
  return (
    <>
      {text.split(" ").map((word, i) => (
        <span key={i}>
          {i > 0 && " "}
          <span className="word">
            <span style={{ "--i": i } as React.CSSProperties}>{word}</span>
          </span>
        </span>
      ))}
    </>
  );
}

/** A section's opening: heading on the leading side, its lede on the other. */
export default function SectionHead({ title, children }: { title: string; children: ReactNode }) {
  const ref = useReveal<HTMLDivElement>({ threshold: 0.3 });
  return (
    <div
      ref={ref}
      className="words grid gap-5 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] lg:items-end lg:gap-16"
    >
      <h2 className="display text-[clamp(36px,6.5vw,72px)]">
        <Words text={title} />
      </h2>
      <p className="lede words-after max-w-[34rem]">{children}</p>
    </div>
  );
}

/**
 * The link between two sections, drawn as the page scrolls past it: an edge of
 * the graph this page would be. Pure CSS where scroll timelines exist, a still
 * line where they do not.
 */
export function Edge({ flip = false }: { flip?: boolean }) {
  return (
    <div className="section-x" aria-hidden>
      <svg
        className={`edge ${flip ? "-scale-x-100" : ""}`}
        viewBox="0 0 1200 180"
        preserveAspectRatio="none"
      >
        <path pathLength={1} d="M 60 6 C 60 120, 760 40, 760 174" />
      </svg>
      <span className={`edge-dot ${flip ? "edge-dot-flip" : ""}`} />
    </div>
  );
}
