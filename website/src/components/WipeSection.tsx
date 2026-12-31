import { useEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../lib/motion";
import SectionHead from "./SectionHead";
import StickyNote from "./StickyNote";

type Row = { source: string; height: number; out: React.ReactNode };

/** One note, a row at a time: what is typed, and what it turns into. Rows keep
    one height on both sides, so the two layers line up under the divider. */
const ROWS: Row[] = [
  { source: "# Field notes", height: 64, out: <strong className="wipe-h1">Field notes</strong> },
  {
    source: "Rain until **noon**, then the ==north trail==.",
    height: 40,
    out: (
      <>
        Rain until <strong>noon</strong>, then the <mark>north trail</mark>.
      </>
    ),
  },
  { source: "", height: 18, out: null },
  {
    source: "- [x] Charge the recorder",
    height: 34,
    out: (
      <span className="wipe-task is-done">
        <i />
        Charge the recorder
      </span>
    ),
  },
  {
    source: "- [ ] Ask [[Mina]] about the owl",
    height: 34,
    out: (
      <span className="wipe-task">
        <i />
        Ask <span className="wipe-link">Mina</span> about the owl
      </span>
    ),
  },
  { source: "", height: 18, out: null },
  {
    source: "> [!tip] شنیدن قبل از دیدن",
    height: 44,
    out: (
      <span className="wipe-callout" dir="rtl">
        شنیدن قبل از دیدن
      </span>
    ),
  },
  { source: "", height: 18, out: null },
  {
    source: "$f = \\frac{v}{\\lambda}$ puts the call near `2.1 kHz`",
    height: 48,
    out: (
      <>
        <math>
          <mi>f</mi>
          <mo>=</mo>
          <mfrac>
            <mi>v</mi>
            <mi>λ</mi>
          </mfrac>
        </math>
        &nbsp;puts the call near <code>2.1&nbsp;kHz</code>
      </>
    ),
  },
];

/**
 * A note with a divider across it: Markdown on one side, the page on the
 * other. Scrolling moves the divider until someone takes hold of it.
 */
export default function WipeSection() {
  const stageRef = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(50);
  const [held, setHeld] = useState(false);

  useEffect(() => {
    if (held || prefersReducedMotion()) return;
    const stage = stageRef.current;
    if (!stage) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const rect = stage.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > innerHeight) return;
      // From when the note is fully in view to when it starts to leave.
      const from = innerHeight - rect.height * 0.75;
      const to = innerHeight * 0.12;
      const progress = Math.min(1, Math.max(0, (from - rect.top) / Math.max(1, from - to)));
      setCut(Math.round(94 - progress * 80));
    };
    const onScroll = () => {
      frame ||= requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [held]);

  return (
    <section id="write" className="section-x relative scroll-mt-16 py-20 md:py-28">
      <StickyNote
        className="note-wipe"
        paper="pink"
        tilt={-5}
        notes={["Scrolling moves the line. So can you."]}
      />
      <SectionHead title="The syntax gets out of the way.">
        Type Markdown and it settles into a page as you go. Put the caret on a line and its source
        comes back. The file on disk never changes shape.
      </SectionHead>

      <div
        ref={stageRef}
        className="wipe paper-surface mt-10 md:mt-14"
        style={{ "--cut": `${cut}%` } as React.CSSProperties}
      >
        <div className="wipe-layer wipe-out" aria-hidden>
          {ROWS.map((row, i) => (
            <div key={i} style={{ height: row.height }}>
              <span className="w-full">{row.out}</span>
            </div>
          ))}
        </div>
        <div className="wipe-layer wipe-source" aria-hidden>
          {ROWS.map((row, i) => (
            <div key={i} style={{ height: row.height }}>
              <bdi>{row.source}</bdi>
            </div>
          ))}
        </div>
        <span className="wipe-bar" aria-hidden>
          <span className="wipe-knob" />
        </span>
        <input
          type="range"
          min={0}
          max={100}
          value={cut}
          onPointerDown={() => setHeld(true)}
          onChange={(event) => {
            setHeld(true);
            setCut(Number(event.target.value));
          }}
          aria-label="Drag between the Markdown source and the finished page"
          aria-valuetext={`${cut}% source`}
          className="wipe-range"
        />
      </div>
      <p className="mt-4 flex justify-between text-[13px] text-ink-faint">
        <span>Source</span>
        <span>Drag the line</span>
        <span>Read</span>
      </p>
    </section>
  );
}
