import { useEffect, useRef } from "react";

/** A glass lens that glides after the pointer, and the light that panels pick up from it. The real cursor stays. */
export function Cursor() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    if (!matchMedia("(pointer: fine)").matches || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let x = 0, y = 0, px = 0, py = 0, size = 1, goal = 1, frame = 0, shown = false, lit: HTMLElement | null = null;
    const draw = () => {
      px += (x - px) * 0.18; py += (y - py) * 0.18; size += (goal - size) * 0.16;
      // stretch along the direction of travel, like a drop
      const dx = x - px, dy = y - py, pull = Math.min(0.35, Math.hypot(dx, dy) / 260);
      el.style.transform = `translate3d(${px}px, ${py}px, 0) rotate(${Math.atan2(dy, dx)}rad) scale(${size * (1 + pull)}, ${size * (1 - pull)})`;
      frame = Math.abs(dx) + Math.abs(dy) + Math.abs(goal - size) > 0.05 ? requestAnimationFrame(draw) : 0;
    };
    const move = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      x = e.clientX; y = e.clientY;
      const at = e.target as Element, panel = at.closest?.<HTMLElement>(".panel, .side") ?? null;
      goal = at.closest?.("button, a, summary, select, [role=button]") ? 1.7 : at.closest?.("input, textarea, pre, .code") ? 0.35 : 1;
      if (lit !== panel) { lit?.classList.remove("lit"); panel?.classList.add("lit"); lit = panel; }
      if (panel) { const r = panel.getBoundingClientRect(); panel.style.setProperty("--mx", `${x - r.left}px`); panel.style.setProperty("--my", `${y - r.top}px`); }
      if (!shown) { px = x; py = y; shown = true; el.style.opacity = "1"; }
      frame ||= requestAnimationFrame(draw);
    };
    const hide = () => { shown = false; el.style.opacity = "0"; };
    addEventListener("pointermove", move, { passive: true });
    document.documentElement.addEventListener("pointerleave", hide);
    return () => { cancelAnimationFrame(frame); removeEventListener("pointermove", move); document.documentElement.removeEventListener("pointerleave", hide); lit?.classList.remove("lit"); };
  }, []);
  return <div ref={ref} className="cursor" aria-hidden="true" />;
}
