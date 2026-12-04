// Dotted wave terrain seen in perspective, slowly drifting. Decoration for the home page's opening section:
// mountField(canvas) draws into that canvas at its own size and returns a function that stops it.
// It stays still when the user prefers reduced motion and pauses while the tab is hidden.
const COLS = 200;
const ROWS = 54;
const height = (x, z, t) => Math.sin(x * 0.55 + t * 0.6) * 0.32 + Math.sin(z * 0.42 - t * 0.4) * 0.38 + Math.sin((x + z) * 0.23 + t * 0.25) * 0.5;

export function mountField(canvas) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => {};
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");
  let w = 0, h = 0, t = 0, last = 0, raf = 0, stopped = false;

  const resize = () => {
    const dpr = 1; // soft dots look the same at 1x and cost a quarter of the pixels
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  const draw = (time) => {
    ctx.clearRect(0, 0, w, h);
    const horizon = h * 0.5;
    const f = Math.max(w, 700) * 0.55; // focal length
    for (let r = 0; r < ROWS; r++) {
      const z = 2.2 + r * 0.33; // near → far
      const fade = 1 - r / ROWS;
      const size = Math.max(0.7, 1.6 * (2.2 / z) + 0.3);
      ctx.fillStyle = `rgba(237,237,238,${(0.1 + fade * fade * 0.55).toFixed(3)})`;
      ctx.beginPath(); // one fill per row instead of one per dot
      for (let c = 0; c < COLS; c++) {
        const x = (c - COLS / 2) * 0.18;
        const sx = w / 2 + (x * f) / z;
        if (sx < -4 || sx > w + 4) continue;
        const sy = horizon + ((2.4 - height(x, z, time)) * f) / z / 2.2;
        if (sy > h + 4) continue;
        ctx.rect(sx, sy, size, size);
      }
      ctx.fill();
    }
  };
  const frame = (now) => {
    if (stopped) return;
    raf = requestAnimationFrame(frame);
    if (now - last < 50) return; // ~20fps is plenty for a slow drift
    t += (now - (last || now)) / 1000;
    last = now;
    draw(t);
  };
  const start = () => {
    cancelAnimationFrame(raf);
    resize();
    if (still.matches || document.hidden) draw(t);
    else {
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  };
  const onVisibility = () => (document.hidden ? cancelAnimationFrame(raf) : start());
  const observer = new ResizeObserver(() => (still.matches ? (resize(), draw(t)) : resize()));
  observer.observe(canvas);
  document.addEventListener("visibilitychange", onVisibility);
  still.addEventListener?.("change", start);
  start();
  return () => {
    stopped = true;
    cancelAnimationFrame(raf);
    observer.disconnect();
    document.removeEventListener("visibilitychange", onVisibility);
    still.removeEventListener?.("change", start);
  };
}
