// Shared by every canvas on the page: draws only while the canvas is on screen,
// the tab is visible and motion is allowed. Otherwise it draws one still frame.

const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)");

export function motionOn(): boolean {
  return document.documentElement.dataset.motion !== "off" && !reduced().matches;
}

export interface Frame {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  /** seconds of motion so far; Infinity for a still frame */
  t: number;
  color: (token: string) => string;
}

/** `fps` is asked before every frame: slow drift doesn't need 120 redraws a second. */
export function runCanvas(
  canvas: HTMLCanvasElement,
  draw: (f: Frame) => void,
  fps: (t: number) => number = () => 30,
): { redraw: () => void } {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { redraw: () => {} };
  let w = 0;
  let h = 0;
  let t = 0;
  let last = 0;
  let raf = 0;
  let visible = false;
  let colors = new Map<string, string>();

  const color = (token: string): string => {
    let v = colors.get(token);
    if (v === undefined) {
      v = getComputedStyle(canvas).getPropertyValue(token).trim();
      colors.set(token, v);
    }
    return v;
  };
  const paint = (time: number) => {
    ctx.clearRect(0, 0, w, h);
    ctx.globalAlpha = 1;
    draw({ ctx, w, h, t: time, color });
  };
  const running = () => visible && !document.hidden && motionOn();
  const tick = (now: number) => {
    raf = 0;
    if (!running()) return;
    if (last !== 0 && now - last < 1000 / fps(t) - 2) {
      raf = requestAnimationFrame(tick);
      return;
    }
    // Real time, so a slow device drops frames instead of playing in slow motion.
    // Capped at a second: a machine that slept must not jump a minute ahead.
    t += Math.min(1, last === 0 ? 0 : (now - last) / 1000);
    last = now;
    paint(t);
    raf = requestAnimationFrame(tick);
  };
  const wake = () => {
    if (running()) {
      last = 0;
      if (raf === 0) raf = requestAnimationFrame(tick);
    } else if (!motionOn()) paint(Infinity);
  };
  const recolor = () => {
    colors = new Map();
    if (raf === 0) paint(motionOn() ? t : Infinity);
  };

  new ResizeObserver(() => {
    const box = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = box.width;
    h = box.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (raf === 0) paint(motionOn() ? t : Infinity);
  }).observe(canvas);
  new IntersectionObserver(([e]) => {
    visible = e?.isIntersecting ?? false;
    wake();
  }).observe(canvas);
  document.addEventListener("visibilitychange", wake);
  document.addEventListener("vir:motion", wake);
  document.addEventListener("vir:theme", recolor);
  reduced().addEventListener("change", wake);
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", recolor);

  return { redraw: () => { if (raf === 0) paint(motionOn() ? t : Infinity); } };
}
