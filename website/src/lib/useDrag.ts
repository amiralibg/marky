import { useEffect, useRef, type PointerEvent, type RefObject } from "react";
import { prefersReducedMotion } from "./motion";

type Options = {
  /** Where the paper sits now, in pixels from where it was laid. */
  position: { x: number; y: number };
  onDrop: (position: { x: number; y: number }) => void;
  /** Pressed and let go without moving. */
  onTap?: () => void;
};

/**
 * Paper that can be picked up: it lifts, swings behind the hand by how fast the
 * hand moves, and lies down again where it is let go.
 */
export function useDrag(ref: RefObject<HTMLElement>, { position, onDrop, onTap }: Options) {
  const live = useRef({ x: position.x, y: position.y, swing: 0, target: 0, frame: 0 });
  const from = useRef<{ px: number; py: number; x: number; y: number; moved: boolean } | null>(
    null
  );

  const paint = () => {
    const el = ref.current;
    if (!el) return;
    el.style.setProperty("--x", `${live.current.x}px`);
    el.style.setProperty("--y", `${live.current.y}px`);
    el.style.setProperty("--swing", `${live.current.swing}deg`);
  };

  useEffect(() => {
    if (from.current) return;
    live.current.x = position.x;
    live.current.y = position.y;
    paint();
  });
  useEffect(() => () => cancelAnimationFrame(live.current.frame), []);

  const swing = () => {
    const state = live.current;
    state.target *= 0.86;
    state.swing += (state.target - state.swing) * 0.22;
    if (!from.current && Math.abs(state.swing) < 0.05) {
      state.swing = 0;
      state.frame = 0;
      paint();
      return;
    }
    paint();
    state.frame = requestAnimationFrame(swing);
  };

  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || (event.target as Element).closest("button, textarea, input"))
        return;
      from.current = {
        px: event.clientX,
        py: event.clientY + window.scrollY,
        x: live.current.x,
        y: live.current.y,
        moved: false,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const start = from.current;
      if (!start) return;
      const dx = event.clientX - start.px;
      const dy = event.clientY + window.scrollY - start.py;
      if (!start.moved && Math.hypot(dx, dy) < 5) return;
      if (!start.moved) {
        start.moved = true;
        ref.current?.setAttribute("data-held", "");
        if (!prefersReducedMotion() && !live.current.frame) {
          live.current.frame = requestAnimationFrame(swing);
        }
      }
      live.current.target = Math.max(-16, Math.min(16, (start.x + dx - live.current.x) * 1.3));
      live.current.x = start.x + dx;
      live.current.y = start.y + dy;
      paint();
    },
    onPointerUp: () => {
      const start = from.current;
      from.current = null;
      ref.current?.removeAttribute("data-held");
      if (!start) return;
      if (start.moved) onDrop({ x: live.current.x, y: live.current.y });
      else onTap?.();
    },
    onPointerCancel: () => {
      if (from.current?.moved) onDrop({ x: live.current.x, y: live.current.y });
      from.current = null;
      ref.current?.removeAttribute("data-held");
    },
  };
}

const STEP = 16;

/** The arrow keys do what the hand does. Returns null for any other key. */
export function arrowMove(key: string, { x, y }: { x: number; y: number }) {
  if (key === "ArrowLeft") return { x: x - STEP, y };
  if (key === "ArrowRight") return { x: x + STEP, y };
  if (key === "ArrowUp") return { x, y: y - STEP };
  if (key === "ArrowDown") return { x, y: y + STEP };
  return null;
}
