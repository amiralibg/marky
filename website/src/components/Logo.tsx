import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { prefersReducedMotion } from "../lib/motion";
import { findSecret, say } from "../lib/secrets";
import { Link } from "../lib/router";

const SIZE = 56;

/** The logo, off the bar and bouncing around the window until it is caught. */
function Loose({ onCaught }: { onCaught: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let x = 40;
    let y = 16;
    let vx = 0.26;
    let vy = 0.21;
    let last = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const dt = Math.min(40, now - last);
      last = now;
      x += vx * dt;
      y += vy * dt;
      const right = innerWidth - SIZE;
      const bottom = innerHeight - SIZE;
      const hitX = x <= 0 || x >= right;
      const hitY = y <= 0 || y >= bottom;
      if (hitX) vx = x <= 0 ? Math.abs(vx) : -Math.abs(vx);
      if (hitY) vy = y <= 0 ? Math.abs(vy) : -Math.abs(vy);
      if (hitX && hitY) say("Right in the corner. You saw it.");
      x = Math.min(right, Math.max(0, x));
      y = Math.min(bottom, Math.max(0, y));
      el.style.transform = `translate(${x}px, ${y}px)`;
      frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return createPortal(
    <button
      ref={ref}
      type="button"
      className="loose-logo"
      onClick={onCaught}
      aria-label="Catch the logo"
    >
      <img src="/icon.png" alt="" width={SIZE} height={SIZE} />
    </button>,
    document.body
  );
}

export default function Logo() {
  const [loose, setLoose] = useState(false);
  const clicks = useRef<number[]>([]);
  return (
    <>
      <Link
        to="/"
        className="group flex items-center gap-2.5"
        onClick={() => {
          const now = Date.now();
          clicks.current = [...clicks.current.filter((t) => now - t < 2500), now];
          if (clicks.current.length < 5 || loose) return;
          clicks.current = [];
          findSecret("logo");
          if (!prefersReducedMotion()) setLoose(true);
        }}
      >
        <img
          src="/icon.png"
          alt=""
          width={24}
          height={24}
          className={`rounded-sm transition-opacity ${loose ? "opacity-0" : ""}`}
        />
        <span className="text-[15px] font-semibold tracking-[-0.02em]">Marky</span>
      </Link>
      {loose && (
        <Loose
          onCaught={() => {
            setLoose(false);
            say("Caught. It will behave now.");
          }}
        />
      )}
    </>
  );
}
