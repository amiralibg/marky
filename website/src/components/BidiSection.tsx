import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { findIsolateRuns, resolveTextDirection, type Direction } from "../lib/bidi";
import { prefersReducedMotion } from "../lib/motion";
import SectionHead from "./SectionHead";
import StickyNote from "./StickyNote";

const SAMPLES = [
  { label: "A Latin name first", text: "React یک کتابخانه جاوااسکریپت است." },
  { label: "A question", text: "Next.js چیست؟" },
  { label: "Persian first", text: "سلام is the Persian word for hello, and you know it now." },
  { label: "Both ways", text: "نسخه 2.0 از Marky (برای macOS) منتشر شد!" },
];

const NOTES = [
  ["Lists keep one side.", "Bullets, numbers and table columns line up, whatever each item says."],
  ["Code never flips.", "A Persian variable name stays where the statement needs it."],
  ["You have the last word.", "⌘⇧D turns a paragraph around, and other apps will agree."],
  ["Tidy up after a keyboard.", "One command fixes half-spaces, ي and ك, and Latin commas."],
];

/** Split into words and marks, so each can be followed as it moves. */
const tokens = (text: string) =>
  text.match(/\s+|[.,!?؟،؛:()«»"]+|[^\s.,!?؟،؛:()«»"]+(?:[.][^\s.,!?؟،؛:()«»"]+)*/g) ?? [];

function Tokens({ text, from = 0 }: { text: string; from?: number }) {
  let index = from;
  return (
    <>
      {tokens(text).map((token, i) =>
        /^\s+$/.test(token) ? (
          token
        ) : (
          <span key={i} data-token={index++}>
            {token}
          </span>
        )
      )}
    </>
  );
}

const countTokens = (text: string) => tokens(text).filter((token) => !/^\s+$/.test(token)).length;

/** The line as Marky lays it out: its own direction, and each phrase isolated. */
function MarkyLine({ text, dir }: { text: string; dir: Direction }) {
  const parts: Array<{ text: string; isolate: boolean }> = [];
  let at = 0;
  for (const run of findIsolateRuns(text, dir)) {
    if (run.start > at) parts.push({ text: text.slice(at, run.start), isolate: false });
    parts.push({ text: text.slice(run.start, run.end), isolate: true });
    at = run.end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), isolate: false });
  let count = 0;
  return (
    <>
      {parts.map((part, i) => {
        const from = count;
        count += countTokens(part.text);
        const words = <Tokens text={part.text} from={from} />;
        return part.isolate ? (
          <bdi key={i} dir={dir === "rtl" ? "ltr" : "rtl"} className="bidi-run">
            {words}
          </bdi>
        ) : (
          <span key={i}>{words}</span>
        );
      })}
    </>
  );
}

export default function BidiSection() {
  const [text, setText] = useState(SAMPLES[0].text);
  const naiveRef = useRef<HTMLParagraphElement>(null);
  const markyRef = useRef<HTMLParagraphElement>(null);
  const [run, setRun] = useState(0);
  const dir = useMemo(() => resolveTextDirection(text) ?? "ltr", [text]);

  // The words start where a first-letter rule leaves them, and walk home.
  useLayoutEffect(() => {
    const from = naiveRef.current;
    const to = markyRef.current;
    if (!run || !from || !to || prefersReducedMotion()) return;
    const origin = from.getBoundingClientRect();
    const target = to.getBoundingClientRect();
    const moves: Animation[] = [];
    to.querySelectorAll<HTMLElement>("[data-token]").forEach((el, i) => {
      const twin = from.querySelector(`[data-token="${el.dataset.token}"]`);
      if (!twin) return;
      const a = twin.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      const dx = a.left - origin.left - (b.left - target.left);
      const dy = a.top - origin.top - (b.top - target.top);
      if (Math.abs(dx) + Math.abs(dy) < 1) return;
      moves.push(
        el.animate(
          [
            { transform: `translate(${dx}px, ${dy}px)` },
            { transform: `translate(${dx * 0.45}px, ${dy * 0.45 - 16}px)`, offset: 0.5 },
            { transform: "none" },
          ],
          {
            duration: 760,
            delay: 260 + i * 35,
            easing: "cubic-bezier(0.5, 0, 0.1, 1)",
            fill: "backwards",
          }
        )
      );
    });
    return () => moves.forEach((move) => move.cancel());
  }, [run]);

  const seen = useRef(false);
  useLayoutEffect(() => {
    const el = markyRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting || seen.current) return;
        seen.current = true;
        setRun(1);
        io.disconnect();
      },
      { threshold: 1, rootMargin: "0px 0px -12% 0px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <section id="bidi" className="section-x relative scroll-mt-16 py-20 md:py-28">
      <StickyNote
        className="note-bidi"
        paper="blue"
        tilt={-4}
        notes={["بالاخره نقطه رفت سر جاش.", "Finally, the full stop is where it belongs."]}
      />
      <SectionHead title="Two alphabets, one line.">
        Most editors look at the first letter and guess. Marky reads the sentence, so Persian that
        opens with <bdi>React</bdi> is still Persian, and its full stop lands where it ends.
      </SectionHead>

      <div className="mt-10 grid gap-5 md:mt-14">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Example sentences">
          {SAMPLES.map((sample) => (
            <button
              key={sample.label}
              type="button"
              aria-pressed={text === sample.text}
              onClick={() => {
                setText(sample.text);
                setRun((n) => n + 1);
              }}
              className="chip"
            >
              {sample.label}
            </button>
          ))}
        </div>

        <div className="paper-surface overflow-hidden !rounded-lg">
          <label className="block border-b border-line px-5 py-4 md:px-8">
            <span className="text-[13px] text-ink-faint">Or write your own</span>
            <input
              value={text}
              dir={dir}
              onChange={(event) => setText(event.target.value.slice(0, 90))}
              spellCheck={false}
              autoComplete="off"
              className="bidi-input"
            />
          </label>
          <div className="grid md:grid-cols-2">
            <figure className="border-b border-line px-5 py-6 md:border-b-0 md:border-e md:px-8 md:py-8">
              <figcaption className="text-[13px] text-ink-faint">First letter decides</figcaption>
              <p ref={naiveRef} dir="auto" className="bidi-line text-ink-soft">
                <Tokens text={text || " "} />
              </p>
            </figure>
            <figure className="px-5 py-6 md:px-8 md:py-8">
              <figcaption className="text-[13px] text-ink-faint">Marky</figcaption>
              <p ref={markyRef} dir={dir} data-marky className="bidi-line text-ink">
                <MarkyLine text={text || " "} dir={dir} />
              </p>
            </figure>
          </div>
        </div>

        <dl className="mt-4 grid gap-x-10 gap-y-6 sm:grid-cols-2 lg:grid-cols-4">
          {NOTES.map(([title, body]) => (
            <div key={title}>
              <dt className="text-[15px] font-semibold text-ink">{title}</dt>
              <dd className="mt-1.5 text-[14px] leading-[1.6] text-ink-soft">{body}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
