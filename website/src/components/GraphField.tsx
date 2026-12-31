import { Volume2, VolumeX } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { findSecret } from "../lib/secrets";
import type { FeatureId } from "./featureData";

type NodeDef = {
  id: FeatureId;
  label: string;
  hx: number;
  hy: number;
  /** Node diameter, which in the app grows with a note's link count. */
  size: number;
};

const NODES: NodeDef[] = [
  { id: "local", label: "Inbox", hx: 0.14, hy: 0.3, size: 24 },
  { id: "wiki", label: "Wiki links", hx: 0.4, hy: 0.2, size: 34 },
  { id: "quiet", label: "Quiet", hx: 0.68, hy: 0.16, size: 18 },
  { id: "graph", label: "Graph", hx: 0.86, hy: 0.36, size: 26 },
  { id: "search", label: "Search", hx: 0.27, hy: 0.6, size: 26 },
  { id: "editor", label: "Daily", hx: 0.56, hy: 0.5, size: 40 },
  { id: "math", label: "KaTeX", hx: 0.78, hy: 0.7, size: 22 },
  { id: "themes", label: "Themes", hx: 0.48, hy: 0.82, size: 24 },
  { id: "templates", label: "Templates", hx: 0.14, hy: 0.84, size: 22 },
];

const EDGES: Array<[FeatureId, FeatureId]> = [
  ["local", "wiki"],
  ["wiki", "graph"],
  ["local", "search"],
  ["search", "editor"],
  ["wiki", "editor"],
  ["editor", "math"],
  ["graph", "math"],
  ["search", "templates"],
  ["editor", "themes"],
  ["templates", "themes"],
  ["wiki", "quiet"],
  ["quiet", "graph"],
];

const BY_ID = Object.fromEntries(NODES.map((node, i) => [node.id, i])) as Record<string, number>;

type Body = { x: number; y: number; vx: number; vy: number };
type Strand = { amp: number; age: number };

/** A pentatonic scale, so no two lines plucked together can clash. */
const SCALE = [220, 261.63, 293.66, 329.63, 392, 440, 523.25, 587.33, 659.25, 783.99, 880, 1046.5];

let audio: AudioContext | null = null;
function pluckSound(index: number, strength: number) {
  audio ??= new AudioContext();
  const now = audio.currentTime;
  const gain = audio.createGain();
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.05 + strength * 0.1, now + 0.006);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.5);
  gain.connect(audio.destination);
  for (const [ratio, level] of [
    [1, 1],
    [2, 0.25],
  ]) {
    const tone = audio.createOscillator();
    const mix = audio.createGain();
    tone.type = "triangle";
    tone.frequency.value = SCALE[index % SCALE.length] * ratio;
    mix.gain.value = level;
    tone.connect(mix).connect(gain);
    tone.start(now);
    tone.stop(now + 1.6);
  }
}

const crosses = (
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number
) => {
  const side = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qx - px) * (ry - py) - (qy - py) * (rx - px);
  return (
    side(ax, ay, bx, by, cx, cy) * side(ax, ay, bx, by, dx, dy) < 0 &&
    side(cx, cy, dx, dy, ax, ay) * side(cx, cy, dx, dy, bx, by) < 0
  );
};

type Props = {
  active: FeatureId | null;
  onSelect: (id: FeatureId) => void;
};

/**
 * The vault graph. Notes can be dragged and pull their neighbours along, and
 * the links between them are strings: sweep the pointer across one and it
 * rings.
 */
export default function GraphField({ active, onSelect }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const lineRefs = useRef<Array<SVGPathElement | null>>([]);
  const [hover, setHover] = useState<FeatureId | null>(null);
  const [sound, setSound] = useState(false);
  const soundRef = useRef(sound);
  soundRef.current = sound;
  const bodies = useRef<Body[]>(NODES.map(() => ({ x: 0.5, y: 0.5, vx: 0, vy: 0 })));
  const strings = useRef<Strand[]>(EDGES.map(() => ({ amp: 0, age: 0 })));
  const drag = useRef<{ index: number; moved: number } | null>(null);
  const pointer = useRef({ x: 0, y: 0, known: false });
  const plucked = useRef(new Set<number>());
  const wake = useRef<() => void>(() => {});

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    let w = el.clientWidth;
    let h = el.clientHeight;
    let last = 0;

    const paint = () => {
      bodies.current.forEach((body, i) => {
        const btn = btnRefs.current[i];
        if (btn)
          btn.style.transform = `translate(${body.x * w}px, ${body.y * h - NODES[i].size / 2}px) translateX(-50%)`;
      });
      EDGES.forEach(([a, b], i) => {
        const na = bodies.current[BY_ID[a]];
        const nb = bodies.current[BY_ID[b]];
        const x1 = na.x * w;
        const y1 = na.y * h;
        const x2 = nb.x * w;
        const y2 = nb.y * h;
        const length = Math.hypot(x2 - x1, y2 - y1) || 1;
        const { amp, age } = strings.current[i];
        const bow = amp * Math.sin(age * 0.055) * 2;
        const mx = (x1 + x2) / 2 - ((y2 - y1) / length) * bow;
        const my = (y1 + y2) / 2 + ((x2 - x1) / length) * bow;
        lineRefs.current[i]?.setAttribute("d", `M${x1} ${y1}Q${mx} ${my} ${x2} ${y2}`);
      });
    };

    const tick = (now: number) => {
      const dt = Math.min(32, now - (last || now));
      last = now;
      let energy = drag.current ? 1 : 0;
      const list = bodies.current;
      for (const [a, b] of EDGES) {
        const ia = BY_ID[a];
        const ib = BY_ID[b];
        // Neighbours feel each other move, relative to where both belong.
        const dx = list[ib].x - NODES[ib].hx - (list[ia].x - NODES[ia].hx);
        const dy = list[ib].y - NODES[ib].hy - (list[ia].y - NODES[ia].hy);
        list[ia].vx += dx * 0.018;
        list[ia].vy += dy * 0.018;
        list[ib].vx -= dx * 0.018;
        list[ib].vy -= dy * 0.018;
      }
      list.forEach((body, i) => {
        if (drag.current?.index === i) {
          body.vx = 0;
          body.vy = 0;
          return;
        }
        body.vx = (body.vx + (NODES[i].hx - body.x) * 0.022) * 0.87;
        body.vy = (body.vy + (NODES[i].hy - body.y) * 0.022) * 0.87;
        body.x += body.vx;
        body.y += body.vy;
        energy += Math.abs(body.vx) + Math.abs(body.vy);
      });
      for (const string of strings.current) {
        string.age += dt;
        string.amp *= Math.pow(0.9965, dt);
        if (string.amp < 0.15) string.amp = 0;
        energy += string.amp;
      }
      paint();
      // Rest when everything has settled, instead of spinning for the page.
      raf = energy > 0.0004 ? requestAnimationFrame(tick) : 0;
      if (!raf) last = 0;
    };

    const start = () => {
      if (!raf && !reduce) raf = requestAnimationFrame(tick);
      if (reduce) paint();
    };
    wake.current = start;

    if (reduce) bodies.current = NODES.map((n) => ({ x: n.hx, y: n.hy, vx: 0, vy: 0 }));
    paint();
    const ro = new ResizeObserver(() => {
      w = el.clientWidth;
      h = el.clientHeight;
      paint();
    });
    ro.observe(el);

    // The notes start as one point and spread into place when first seen.
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) start();
        else if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
          last = 0;
        }
      },
      { threshold: 0.3 }
    );
    io.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
      ro.disconnect();
    };
  }, []);

  const lit = hover ?? active;
  const connected = useMemo(() => {
    const set = new Set<FeatureId>(lit ? [lit] : []);
    for (const [a, b] of EDGES) {
      if (a === lit) set.add(b);
      if (b === lit) set.add(a);
    }
    return set;
  }, [lit]);

  const pluck = (index: number, strength: number) => {
    const string = strings.current[index];
    if (string.amp > 6) return;
    string.amp = 6 + strength * 16;
    string.age = 0;
    if (soundRef.current) pluckSound(index, strength);
    plucked.current.add(index);
    if (plucked.current.size === EDGES.length) findSecret("strings");
    wake.current();
  };

  const onMove = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const from = pointer.current;
    if (drag.current) {
      const body = bodies.current[drag.current.index];
      drag.current.moved += Math.hypot(x - from.x, y - from.y);
      body.x = Math.min(0.97, Math.max(0.03, x / rect.width));
      body.y = Math.min(0.95, Math.max(0.05, y / rect.height));
      wake.current();
    } else if (from.known) {
      const speed = Math.min(1, Math.hypot(x - from.x, y - from.y) / 40);
      EDGES.forEach(([a, b], i) => {
        const na = bodies.current[BY_ID[a]];
        const nb = bodies.current[BY_ID[b]];
        if (
          crosses(
            from.x,
            from.y,
            x,
            y,
            na.x * rect.width,
            na.y * rect.height,
            nb.x * rect.width,
            nb.y * rect.height
          )
        )
          pluck(i, speed);
      });
    }
    pointer.current = { x, y, known: true };
  };

  return (
    <div
      ref={wrapRef}
      // The app's graph sits on plain paper: no grid, no texture.
      className="paper-surface relative h-[340px] w-full touch-pan-y overflow-hidden !rounded-lg sm:h-[420px] md:h-[520px]"
      onPointerMove={onMove}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerLeave={() => {
        pointer.current.known = false;
        drag.current = null;
        setHover(null);
      }}
    >
      <svg className="absolute inset-0 size-full" aria-hidden>
        {EDGES.map(([a, b], i) => {
          const hot = Boolean(lit) && (a === lit || b === lit);
          return (
            <path
              key={`${a}-${b}`}
              ref={(el) => {
                lineRefs.current[i] = el;
              }}
              fill="none"
              stroke={hot ? "var(--color-accent)" : "var(--color-line-strong)"}
              strokeWidth={hot ? 1.75 : 1.25}
            />
          );
        })}
      </svg>
      {NODES.map((node, i) => {
        const hot = !lit || connected.has(node.id);
        const selected = lit === node.id;
        return (
          <button
            key={node.id}
            ref={(el) => {
              btnRefs.current[i] = el;
            }}
            type="button"
            onPointerEnter={() => setHover(node.id)}
            onPointerLeave={() => !drag.current && setHover(null)}
            onFocus={() => setHover(node.id)}
            onBlur={() => setHover(null)}
            onPointerDown={() => {
              drag.current = { index: i, moved: 0 };
            }}
            onClick={(event) => {
              // The end of a drag is not a click on the note.
              const travelled = Number(event.currentTarget.dataset.moved ?? 0);
              if (event.detail === 0 || travelled < 5) onSelect(node.id);
            }}
            onPointerUp={(event) => {
              event.currentTarget.dataset.moved = String(drag.current?.moved ?? 0);
            }}
            className="absolute left-0 top-0 z-10 flex min-h-11 min-w-11 cursor-grab touch-none flex-col items-center gap-1.5 transition-opacity duration-150 active:cursor-grabbing"
            style={{ opacity: hot ? 1 : 0.4 }}
          >
            <span
              aria-hidden
              className="block rounded-pill border border-accent transition-colors duration-150"
              style={{
                width: node.size,
                height: node.size,
                background: selected
                  ? "var(--color-accent)"
                  : "color-mix(in srgb, var(--color-accent) 30%, var(--color-surface))",
              }}
            />
            <span
              className={`select-none whitespace-nowrap text-[12px] font-medium ${
                selected ? "text-accent-text" : "text-ink-soft"
              }`}
            >
              {node.label}
            </span>
          </button>
        );
      })}
      <button
        type="button"
        aria-pressed={sound}
        onClick={() => setSound((on) => !on)}
        className="chip absolute bottom-4 end-4 z-20"
      >
        {sound ? <Volume2 size={14} aria-hidden /> : <VolumeX size={14} aria-hidden />}
        Sound
      </button>
    </div>
  );
}
