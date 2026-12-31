import { useEffect, useState, type ReactNode } from "react";
import { ACCENTS, accent, setAccent } from "../lib/accent";
import { prefersReducedMotion, useInView, useReveal } from "../lib/motion";
import { FEATURES, type Feature, type FeatureId } from "./featureData";
import SectionHead from "./SectionHead";
import StickyNote from "./StickyNote";

/* ---- Demos ----------------------------------------------------------------
   Each card does the thing it describes, small. Loops only run on screen. */

const FILES = ["Daily.md", "Trip.md", "کارها.md"];

function FolderDemo() {
  const [ref, inView] = useInView<HTMLDivElement>();
  return (
    <div ref={ref} className="demo-folder" data-on={inView || undefined} aria-hidden>
      <span className="folder-back" />
      {FILES.map((name, i) => (
        <span key={name} className="folder-file" style={{ "--i": i } as React.CSSProperties}>
          {name}
        </span>
      ))}
      <span className="folder-front">
        <b>Notes</b>
        <span>3 files, 4 KB</span>
      </span>
    </div>
  );
}

const TITLES = ["Marky roadmap", "Roadside sketches", "Map of the north trail"];
const QUERY = "maroad";

function SearchDemo() {
  const [ref, inView] = useInView<HTMLDivElement>();
  const [typed, setTyped] = useState(QUERY.length);
  useEffect(() => {
    if (!inView || prefersReducedMotion()) return;
    setTyped(0);
    let n = 0;
    const timer = window.setInterval(() => {
      n = (n + 1) % (QUERY.length + 14);
      setTyped(Math.min(n, QUERY.length));
    }, 170);
    return () => window.clearInterval(timer);
  }, [inView]);
  const query = QUERY.slice(0, typed);

  const match = (name: string) => {
    const hits = new Set<number>();
    let at = 0;
    for (const letter of query) {
      const found = name.toLowerCase().indexOf(letter, at);
      if (found === -1) return null;
      hits.add(found);
      at = found + 1;
    }
    return hits;
  };

  return (
    <div ref={ref} className="demo-search" aria-hidden>
      <div className="demo-query">
        {query}
        <i />
      </div>
      {TITLES.map((name) => {
        const hits = match(name);
        return (
          <div key={name} className="demo-hit" data-out={hits ? undefined : ""}>
            {[...name].map((letter, i) =>
              hits?.has(i) ? <b key={i}>{letter}</b> : <span key={i}>{letter}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** The two bars take exactly as long as what they stand for. */
function RaceDemo() {
  const [ref, inView] = useInView<HTMLDivElement>();
  const [round, setRound] = useState(0);
  const running = inView || round > 0;
  return (
    <div ref={ref} className="demo-race">
      <div key={`${round}-${running}`} data-on={running || undefined}>
        <span>Marky 1.11</span>
        <i style={{ "--time": "0.87s" } as React.CSSProperties} />
        <b>0.87 s</b>
        <span>This version</span>
        <i style={{ "--time": "0.12s" } as React.CSSProperties} />
        <b>0.12 s</b>
      </div>
      <button type="button" onClick={() => setRound((n) => n + 1)} className="demo-replay">
        Run it again
      </button>
    </div>
  );
}

function MathDemo() {
  const [rendered, setRendered] = useState(true);
  return (
    <button
      type="button"
      className="demo-math"
      aria-pressed={rendered}
      aria-label={rendered ? "Show the formula's source" : "Render the formula"}
      onClick={() => setRendered((on) => !on)}
    >
      <code data-show={!rendered || undefined}>
        {"$$\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}$$"}
      </code>
      <span data-show={rendered || undefined}>
        <math display="block">
          <munderover>
            <mo>∑</mo>
            <mrow>
              <mi>n</mi>
              <mo>=</mo>
              <mn>1</mn>
            </mrow>
            <mi>∞</mi>
          </munderover>
          <mfrac>
            <mn>1</mn>
            <msup>
              <mi>n</mi>
              <mn>2</mn>
            </msup>
          </mfrac>
          <mo>=</mo>
          <mfrac>
            <msup>
              <mi>π</mi>
              <mn>2</mn>
            </msup>
            <mn>6</mn>
          </mfrac>
        </math>
      </span>
    </button>
  );
}

function AccentDemo() {
  const current = accent.use();
  return (
    <div className="demo-accents" role="group" aria-label="Accent colour of this page">
      {ACCENTS.map((item) => (
        <button
          key={item.id}
          type="button"
          aria-pressed={current === item.id}
          aria-label={item.name}
          title={item.name}
          onClick={() => setAccent(item.id)}
          style={{ "--swatch": item.value } as React.CSSProperties}
        />
      ))}
    </div>
  );
}

function CalendarDemo() {
  const [offset, setOffset] = useState(0);
  const day = new Date();
  day.setDate(day.getDate() + offset);
  return (
    <button
      type="button"
      className="demo-day"
      onClick={() => setOffset((n) => (n + 1) % 14)}
      aria-label="Turn to the next day"
    >
      <span key={offset} className="demo-leaf">
        <small>{day.toLocaleDateString("en", { weekday: "long" })}</small>
        <b>{day.getDate()}</b>
        <small>{offset === 0 ? "Today" : day.toLocaleDateString("en", { month: "long" })}</small>
      </span>
    </button>
  );
}

const CARDS: Array<{ id: FeatureId; span: string; demo: ReactNode }> = [
  { id: "local", span: "lg:col-span-3", demo: <FolderDemo /> },
  { id: "editor", span: "lg:col-span-3", demo: <RaceDemo /> },
  { id: "search", span: "lg:col-span-2", demo: <SearchDemo /> },
  { id: "math", span: "lg:col-span-2", demo: <MathDemo /> },
  { id: "templates", span: "lg:col-span-2", demo: <CalendarDemo /> },
  { id: "themes", span: "lg:col-span-6", demo: <AccentDemo /> },
];
const byId = (id: FeatureId) => FEATURES.find((feature) => feature.id === id)!;

function Card({ card, index, lit }: { card: (typeof CARDS)[number]; index: number; lit: boolean }) {
  const ref = useReveal<HTMLElement>();
  const feature = byId(card.id);
  const wide = card.id === "themes";
  return (
    <article
      ref={ref}
      id={`feature-${feature.id}`}
      data-lit={lit || undefined}
      className={`reveal feature-card flex flex-col overflow-hidden sm:col-span-1 ${card.span} ${
        wide ? "sm:col-span-2 lg:flex-row-reverse lg:items-center" : ""
      }`}
      style={{ "--reveal-delay": `${(index % 3) * 80}ms` } as React.CSSProperties}
    >
      <div className={`demo ${wide ? "demo-wide" : ""}`}>{card.demo}</div>
      <div className="p-6 md:p-7">
        <h3 className="text-[21px] font-semibold leading-[1.2] tracking-[-0.018em] text-ink">
          {feature.title}
        </h3>
        <p className="mt-2.5 max-w-[34rem] text-[15px] leading-[1.6] text-ink-soft">
          {feature.body}
        </p>
      </div>
    </article>
  );
}

function Rest({ feature, lit }: { feature: Feature; lit: boolean }) {
  return (
    <div id={`feature-${feature.id}`} data-lit={lit || undefined} className="rest">
      <h3 className="text-[16px] font-semibold tracking-[-0.01em] text-ink">{feature.title}</h3>
      <p className="mt-1.5 text-[14.5px] leading-[1.6] text-ink-soft">{feature.body}</p>
    </div>
  );
}

export default function Features({ spotlight }: { spotlight: FeatureId | null }) {
  const shown = new Set(CARDS.map((card) => card.id));
  return (
    <section id="features" className="section-x relative scroll-mt-16 py-20 md:py-28">
      <StickyNote
        className="note-features"
        paper="mint"
        tilt={3}
        notes={["Timed on a real Mac, with a 130 KB note.", "Yes, somebody has a 130 KB note."]}
      />
      <SectionHead title="Built on files you already own.">
        Nothing in here is a database row. You open a folder, you write Markdown, and Marky does the
        linking, searching and scheduling on top of it.
      </SectionHead>

      <div className="mt-12 grid gap-5 sm:grid-cols-2 md:mt-16 lg:grid-cols-6">
        {CARDS.map((card, index) => (
          <Card key={card.id} card={card} index={index} lit={spotlight === card.id} />
        ))}
      </div>

      <div className="mt-14 grid gap-x-12 gap-y-9 sm:grid-cols-2 lg:grid-cols-3">
        {FEATURES.filter((feature) => !shown.has(feature.id)).map((feature) => (
          <Rest key={feature.id} feature={feature} lit={spotlight === feature.id} />
        ))}
      </div>
    </section>
  );
}
