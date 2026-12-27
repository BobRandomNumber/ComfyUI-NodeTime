// ComfyUI-NodeTime — drawing primitives for the time pill (LiteGraph canvas
// + Nodes 2.0 DOM). No ComfyUI imports; every function takes explicit
// parameters so both renderer paths share them.

export const PILL_HEIGHT = 20;
export const PILL_GAP = 4; // px above the node's top edge
export const PILL_INSET = 4; // px inset from the node's right edge
export const PILL_PAD_X = 8; // horizontal padding
export const PILL_BORDER = 1; // border width
// Monospace only: naming fonts that are not installed makes browsers log
// gated font-resolution warnings.
export const PILL_FONT = "12px monospace";

const BUCKET_COLORS = {
  neutral: { text: "#e8e8e8", border: "#6e6e6e", bg: "rgba(20, 20, 24, 0.85)" },
  amber: { text: "#f5a623", border: "#8a5f10", bg: "rgba(30, 22, 8, 0.88)" },
  red: { text: "#ff5555", border: "#8a2020", bg: "rgba(32, 10, 10, 0.88)" },
};

export function pillColors(bucket) {
  return BUCKET_COLORS[bucket] ?? BUCKET_COLORS.neutral;
}

/**
 * The DOM pill stylesheet, injected at runtime as a <style> tag by
 * nodetime.js. ComfyUI's extension loader serves only JS modules, never
 * CSS files, so runtime injection is the only delivery channel. Every
 * metric and color is interpolated from the constants and buckets above —
 * the DOM pill and the canvas pill can never drift apart.
 */
export const PILL_CSS = `
.nodetime-pill {
  position: fixed;
  left: 0;
  top: 0;
  box-sizing: border-box;
  height: ${PILL_HEIGHT}px;
  line-height: ${PILL_HEIGHT - 2 * PILL_BORDER}px;
  padding: 0 ${PILL_PAD_X}px;
  border-radius: ${PILL_HEIGHT / 2}px;
  border: ${PILL_BORDER}px solid ${BUCKET_COLORS.neutral.border};
  background: ${BUCKET_COLORS.neutral.bg};
  color: ${BUCKET_COLORS.neutral.text};
  /* Monospace only — see the PILL_FONT note above. */
  font: ${PILL_FONT};
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
  user-select: none;
  /* Depth + gentle entrance, all compositor-side: the shadow rasterizes
   * once per pill (the element is GPU-promoted below), the color
   * transition only fires on bucket changes, and transform is
   * deliberately NOT transitioned — pan tracking must stay instant. */
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.4);
  transition: color 200ms ease, border-color 200ms ease, background-color 200ms ease;
  animation: nodetime-fade-in 120ms ease-out;
  will-change: transform;
  /* One below the lowest chrome token in ComfyUI's z-index ladder (panels
   * 1100, dialogs/menus 1700, toasts 9999 — see --z-index-* in main-*.css):
   * pills stay above graph content but never cover panels, dialogs, or menus.
   * Derived from the token so the pill follows the ladder if it's retuned. */
  z-index: calc(var(--z-index-panel, 1100) - 1);
}
@keyframes nodetime-fade-in {
  from { opacity: 0; }
}
.nodetime-pill--amber {
  color: ${BUCKET_COLORS.amber.text};
  border-color: ${BUCKET_COLORS.amber.border};
  background: ${BUCKET_COLORS.amber.bg};
}
.nodetime-pill--red {
  color: ${BUCKET_COLORS.red.text};
  border-color: ${BUCKET_COLORS.red.border};
  background: ${BUCKET_COLORS.red.bg};
}
`;

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * Draw a time pill on a LiteGraph canvas context.
 * (x, y) is the top-left anchor of the node in the canvas' current transform
 * (node-local space); the pill is attached to the node's TOP-RIGHT corner,
 * floating just above its top edge. The DOM pill's shadow/fade/transition
 * are deliberately not mirrored: LiteGraph redraws every pan frame, where
 * canvas shadowBlur would be a per-frame GPU cost.
 */
export function drawCanvasPill(ctx, x, y, width, text, bucket) {
  if (!text) return;
  const colors = pillColors(bucket);
  ctx.save();
  ctx.font = PILL_FONT;
  const textWidth = ctx.measureText(text).width;
  const w = textWidth + PILL_PAD_X * 2;
  const px = x + width - w - PILL_INSET;
  const py = y - PILL_GAP - PILL_HEIGHT;

  ctx.fillStyle = colors.bg;
  roundRect(ctx, px, py, w, PILL_HEIGHT, PILL_HEIGHT / 2);
  ctx.fill();
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = colors.text;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, px + w / 2, py + PILL_HEIGHT / 2 + 0.5);
  ctx.restore();
}

let measureCtx = null;

/**
 * Rendered width of a DOM pill for its text (padding + border included).
 * Measured on an offscreen canvas so positioning never touches DOM layout.
 */
export function measurePillWidth(text) {
  if (!text) return 0;
  measureCtx ??= document.createElement("canvas").getContext("2d");
  measureCtx.font = PILL_FONT;
  return measureCtx.measureText(text).width + PILL_PAD_X * 2 + PILL_BORDER * 2;
}

/** Create (but not attach) a DOM pill element. */
export function createDomPill() {
  const el = document.createElement("div");
  el.className = "nodetime-pill";
  el.setAttribute("aria-hidden", "true");
  return el;
}

/**
 * Update a DOM pill in place: text + bucket class. Returns the element.
 * `bucket` may be null to disable color coding (neutral styling).
 */
export function updateDomPill(el, text, bucket) {
  el.textContent = text;
  el.className = `nodetime-pill${bucket ? ` nodetime-pill--${bucket}` : ""}`;
  return el;
}
