// ComfyUI-NodeTime — frontend extension: timing store, WebSocket events,
// settings, and dual-renderer pill rendering (legacy LiteGraph canvas +
// Nodes 2.0 Vue DOM).
//
// Attribution: event-delta fallback timing and the WS event wiring are
// adapted from comfyui_davcha_nodetime (MIT License, copyright (c) 2026
// David Chatel); full text in licenses/davcha_nodetime.LICENSE.
//
// Host facts this code depends on (verified against comfyui_frontend_package
// 1.62.3 / ComfyUI 0.50.0 — re-verify before "simplifying" any of it):
// - `executing` arrives as a raw string (display_node || node); older
//   frontends send the { node, ... } object. Both shapes are handled.
// - Subgraph children may be announced under the container's display ID
//   while the backend emits raw exec paths ("5:12"), so the seen-exec
//   filter is ancestor-tolerant.
// - Run end is execution_success / execution_error / execution_interrupted;
//   there is no `executing(null)` marker.
// - Cached nodes can still produce backend timings without an `executing`
//   event; the seenExec filter drops them.
// - Settings: every entry needs a UNIQUE category path (1.62's dialog tree
//   collapses settings sharing one — only the last registered renders);
//   sortOrder orders rows within a group. Read back with
//   getSettingValue(id).
// - Node containers carry [data-node-id]; node instances and custom props
//   die on graph/tab switches, so all state lives in module-level Maps
//   keyed by exec ID.

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { formatDuration, colorBucket, buildDescendantIndex, buildNestedIndex, isDescendant } from "./utils.js";
import { createDomPill, updateDomPill, drawCanvasPill, PILL_CSS, PILL_HEIGHT, PILL_GAP, PILL_INSET, measurePillWidth } from "./render.js";

// ---------------------------------------------------------------------------
// State (module-level; survives graph/tab destruction)
// ---------------------------------------------------------------------------

const store = {
  /** execId -> { ms, live, source: "backend"|"fallback", run } */
  timings: new Map(),
  /** execId -> performance.now() start timestamp (live timer) */
  liveStart: new Map(),
  /** exec IDs the UI saw actually start executing in the current run */
  seenExec: new Set(),
  /** Monotonic run counter; timing entries are tagged with it so a re-queued
   *  node can drop the previous run's stale total before ticking live. */
  runSeq: 0,
  /** True once at least one backend nodetime.node_timed event arrived. */
  backendActive: false,
  /** Last node from an `executing` event (for event-delta fallback). */
  lastExecNode: null,
};

/**
 * DOM pills live in a body-level fixed-position overlay (module-level Map,
 * nodeId -> element), positioned each frame from the [data-node-id]
 * container's bounding rect. Injecting into the Vue containers themselves
 * proved unreliable (unknown positioning context pushed pills to the wrong
 * corner); the overlay is immune to clipping and container CSS.
 */
const domPills = new Map();

// The frontend never auto-loads extension CSS (verified for 1.62.3: the
// /extensions endpoint globs only JS files and the loader merely import()s
// them), so the pill stylesheet is injected here at runtime.
function injectPillStyles() {
  if (document.getElementById("nodetime-pill-css")) return;
  const style = document.createElement("style");
  style.id = "nodetime-pill-css";
  style.textContent = PILL_CSS;
  document.head.appendChild(style);
}
injectPillStyles();

const settings = {
  enabled: true,
  liveTimer: true,
  colorCoding: true,
  subgraphAggregation: true,
  precision: 2,
};

function refreshSettings() {
  try {
    const ui = app?.ui?.settings;
    if (!ui) return;
    settings.enabled = ui.getSettingValue("NodeTime.Enabled") ?? true;
    settings.liveTimer = ui.getSettingValue("NodeTime.LiveTimer") ?? true;
    settings.colorCoding = ui.getSettingValue("NodeTime.ColorCoding") ?? true;
    settings.subgraphAggregation = ui.getSettingValue("NodeTime.SubgraphAggregation") ?? true;
    const p = parseInt(ui.getSettingValue("NodeTime.Precision"), 10);
    settings.precision = Number.isFinite(p) ? Math.min(3, Math.max(0, p)) : 2;
  } catch {
    /* keep defaults */
  }
}

// ---------------------------------------------------------------------------
// Display resolution: exec ID -> { ms, live } or null
// ---------------------------------------------------------------------------

function resolveDisplay(execId, aggIndex, nestedIndex) {
  // Live timer first: the running node may have no timing entry yet.
  const t0 = store.liveStart.get(execId);
  if (t0 != null && settings.liveTimer) {
    const direct = store.timings.get(execId);
    // A committed fallback value is terminal — show it frozen, don't tick.
    if (direct && direct.source !== "backend") return direct;
    const elapsed = performance.now() - t0;
    // A mid-run backend cumulative total is the floor; elapsed keeps ticking.
    const floor = direct?.source === "backend" ? direct.ms : 0;
    return { ms: Math.max(elapsed, floor), live: true };
  }

  const direct = store.timings.get(execId);
  if (direct) return direct;

  // Nested view: the visible node's ID is the last segment of its exec path.
  const nestedId = nestedIndex.get(execId);
  if (nestedId) {
    const t = store.timings.get(nestedId);
    if (t) return t;
  }

  if (!settings.subgraphAggregation) return null;

  // Double-count guard: a backend-emitted total for the container itself
  // (which may already include children) wins over summing descendants.
  // Aggregation only kicks in when the container has no direct timing.
  const agg = aggIndex?.get(execId);
  let ms = agg?.ms ?? 0;
  let live = agg?.live ?? false;
  let found = agg != null;

  // Running descendants without a timing entry yet contribute elapsed time.
  if (settings.liveTimer) {
    const now = performance.now();
    for (const [id, start] of store.liveStart) {
      if (store.timings.has(id)) continue; // already counted via timings
      if (!isDescendant(execId, id)) continue;
      ms += now - start;
      live = true;
      found = true;
    }
  }
  return found ? { ms, live } : null;
}

function displayForNode(node, aggIndex, nestedIndex) {
  if (!node) return null;
  const id = String(node.id);
  return resolveDisplay(id, aggIndex, nestedIndex);
}

function pillText(display) {
  if (!display) return "";
  return formatDuration(display.ms, settings.precision);
}

function pillBucket(display) {
  if (!settings.colorCoding || !display) return null;
  return colorBucket(display.ms);
}

// ---------------------------------------------------------------------------
// Run lifecycle events
// ---------------------------------------------------------------------------

function onExecutionStart() {
  store.runSeq++;
  store.seenExec.clear();
  store.liveStart.clear();
  store.lastExecNode = null;
  scheduleRender();
}

function onExecuting(detail) {
  // The 1.62 API dispatches `executing` as a raw string (display_node ||
  // node); older frontends may send the full { node, ... } object.
  const raw = typeof detail === "string" ? detail : detail?.node;
  if (raw == null) return; // legacy run-end marker; completion events finalize
  const id = String(raw);

  // Event-delta fallback: when the backend is not reporting, the previous
  // node finished as soon as the next one started.
  if (!store.backendActive && store.lastExecNode != null && store.lastExecNode !== id) {
    const t0 = store.liveStart.get(store.lastExecNode);
    if (t0 != null && !store.timings.has(store.lastExecNode)) {
      store.timings.set(store.lastExecNode, {
        ms: performance.now() - t0,
        live: false,
        source: "fallback",
        run: store.runSeq,
      });
      store.liveStart.delete(store.lastExecNode);
    }
  }

  // Safety net: nodes the backend already reported are done — freeze them
  // even if their `final` flag was missed (e.g. an older backend build).
  for (const other of store.liveStart.keys()) {
    if (other !== id && store.timings.get(other)?.source === "backend") {
      store.liveStart.delete(other);
    }
  }

  // A re-queued node starts fresh: drop its previous run's timing so the
  // live tick isn't pinned at the old total (the cumulative floor would
  // mask it until the new final emission arrives).
  const prev = store.timings.get(id);
  if (prev && prev.run !== store.runSeq) store.timings.delete(id);

  store.seenExec.add(id);
  if (settings.liveTimer) store.liveStart.set(id, performance.now());
  store.lastExecNode = id;
  scheduleRender();
}

/**
 * Cached fast-path emissions must be filtered: only accept timings for
 * nodes the UI saw execute. Ancestor-tolerant because subgraph children may
 * be announced under the container's display ID while the backend emits
 * raw exec paths ("5" seen, "5:12" timed).
 */
function wasSeenOrAncestorSeen(id) {
  if (store.seenExec.has(id)) return true;
  for (const seen of store.seenExec) {
    if (isDescendant(seen, id)) return true;
  }
  return false;
}

function onNodeTimed(detail) {
  const id = detail?.node != null ? String(detail.node) : null;
  if (!id) return;
  store.backendActive = true;
  if (!wasSeenOrAncestorSeen(id)) return;
  const ms = Number(detail.execution_time_ms);
  if (!Number.isFinite(ms) || ms < 0) return;
  // A final (SUCCESS) pass ends the node: stop the live timer so the pill
  // freezes at the true total instead of ticking until the run ends.
  if (detail.final === true) store.liveStart.delete(id);
  store.timings.set(id, {
    ms,
    live: store.liveStart.has(id),
    source: "backend",
    run: store.runSeq,
  });
  scheduleRender();
}

function finalizeRun() {
  const now = performance.now();
  for (const [id, t0] of store.liveStart) {
    const existing = store.timings.get(id);
    if (existing?.source === "backend") continue; // backend total is authoritative
    store.timings.set(id, { ms: now - t0, live: false, source: "fallback", run: store.runSeq });
  }
  store.liveStart.clear();
  scheduleRender();
}

// ---------------------------------------------------------------------------
// Rendering — DOM mode (Nodes 2.0) and canvas mode (legacy LiteGraph)
// ---------------------------------------------------------------------------

let renderQueued = false;
let injectRetries = 0;
let motionTail = 0; // per-frame renders left after the last pill position change
let renderErrorReported = false;

function scheduleRender(retries = 0) {
  injectRetries = Math.max(injectRetries, retries);
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderFrame();
  });
}

function graphNodes() {
  const graph = app?.graph;
  return graph?._nodes ?? graph?.nodes ?? [];
}

function renderFrame() {
  // Never let a render exception die silently inside the rAF callback.
  try {
    renderFrameInner();
  } catch (e) {
    if (!renderErrorReported) {
      renderErrorReported = true;
      console.error("[NodeTime] render error:", e);
    }
  }
}

function renderFrameInner() {
  refreshSettings();
  if (!settings.enabled) {
    clearAllPills();
    return;
  }

  // Per-frame indexes: one pass over the timings map replaces the old
  // per-node full scans — resolveDisplay drops to O(1) lookups. The agg
  // index is only built while aggregation is enabled.
  const aggIndex = settings.subgraphAggregation ? buildDescendantIndex(store.timings) : null;
  const nestedIndex = buildNestedIndex(store.timings);

  const containers = document.querySelectorAll("[data-node-id]");
  let moved = false;
  if (containers.length > 0) {
    moved = renderDomMode(containers, aggIndex, nestedIndex);
  } else {
    // Nodes 2.0 is gone: remove leftover overlay pills — they are body-level
    // fixed elements and would otherwise linger frozen in place while the
    // canvas pans underneath them.
    clearDomPills();
    renderCanvasMode(aggIndex, nestedIndex);
  }

  // Motion tail: momentum scrolling keeps animating the viewport after the
  // last wheel event fires, so keep rendering per-frame while pill positions
  // are changing, plus a few frames after they settle — pills never freeze
  // mid-glide. Self-perpetuates while motion lasts; idle costs nothing.
  if (moved) motionTail = 5;
  else if (motionTail > 0) motionTail--;

  // Keep ticking while any live timer runs; retry briefly after graph swaps /
  // tab switches (Vue remounts node DOM asynchronously).
  const keepTicking = store.liveStart.size > 0;
  if (keepTicking || motionTail > 0 || injectRetries > 0) {
    if (injectRetries > 0) injectRetries--;
    scheduleRender(keepTicking ? 0 : injectRetries);
  }
}

function clearDomPills() {
  for (const pill of domPills.values()) pill.remove();
  domPills.clear();
}

function clearAllPills() {
  clearDomPills();
  for (const node of graphNodes()) {
    node.__nodetimeDisplay = null;
  }
}

function renderDomMode(containers, aggIndex, nestedIndex) {
  // Phase 1 — resolve displays, read container geometry, measure pill text.
  // No DOM writes happen here, so geometry reads never trigger reflows.
  const plan = [];
  const keep = new Set();
  for (const container of containers) {
    const id = container.dataset.nodeId;
    if (!id || keep.has(id)) continue;
    keep.add(id);

    const node = app.graph?.getNodeById?.(id) ?? app.graph?.getNodeById?.(Number(id));
    const display = displayForNode(node ?? { id }, aggIndex, nestedIndex);
    if (!display) {
      keep.delete(id); // no pill should exist for this node
      continue;
    }
    const rect = container.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      // Hidden/transitioning container: keep the previous pill, retry next frame.
      continue;
    }
    const text = pillText(display);
    // Reuse the pill's cached width while its text is unchanged (frozen
    // pills dominate idle frames); measureText runs only on text change.
    const prev = domPills.get(id);
    const width = prev?.__nt?.text === text ? prev.__nt.width : measurePillWidth(text);
    plan.push({
      id,
      text,
      width,
      bucket: pillBucket(display),
      x: Math.round(rect.right - width - PILL_INSET),
      y: Math.round(rect.top - PILL_HEIGHT - PILL_GAP),
    });
  }

  // Phase 2 — write positions with transform (compositor-only, no layout);
  // text/class are touched only when they actually changed. Returns true if
  // anything moved — the motion-tail driver (see renderFrameInner).
  let moved = false;
  for (const p of plan) {
    let pill = domPills.get(p.id);
    if (!pill) {
      pill = createDomPill();
      domPills.set(p.id, pill);
      moved = true;
    }
    const c = pill.__nt;
    if (!c || c.text !== p.text || c.bucket !== p.bucket || c.x !== p.x || c.y !== p.y) {
      updateDomPill(pill, p.text, p.bucket);
      pill.style.transform = `translate3d(${p.x}px, ${p.y}px, 0)`;
      pill.__nt = { text: p.text, bucket: p.bucket, x: p.x, y: p.y, width: p.width };
      moved = true;
    }
    if (!pill.isConnected) document.body.appendChild(pill);
  }

  // Drop pills whose container vanished or lost its display.
  for (const [id, pill] of domPills) {
    if (!keep.has(id)) {
      pill.remove();
      domPills.delete(id);
      moved = true;
    }
  }
  return moved;
}

function renderCanvasMode(aggIndex, nestedIndex) {
  for (const node of graphNodes()) {
    const display = displayForNode(node, aggIndex, nestedIndex);
    if (!display) {
      node.__nodetimeDisplay = null;
      continue;
    }
    attachCanvasPill(node, {
      text: pillText(display),
      bucket: pillBucket(display),
    });
  }
  // This branch only runs when no Vue containers exist; setDirty is a
  // no-op in Vue mode anyway (verified migration research).
  app.canvas?.setDirty?.(true, true);
}

function attachCanvasPill(node, display) {
  node.__nodetimeDisplay = display;
  if (node.__nodetimeHooked) return;
  const original = typeof node.onDrawForeground === "function" ? node.onDrawForeground : null;
  // Verified present in the 1.62 litegraph bundle: called per node with a
  // node-local ctx as (ctx, graphCanvas, canvas).
  node.onDrawForeground = function (ctx, graphCanvas) {
    original?.call(this, ctx, graphCanvas);
    const d = this.__nodetimeDisplay;
    if (d?.text) {
      drawCanvasPill(ctx, 0, 0, this.size?.[0] ?? 140, d.text, d.bucket);
    }
  };
  node.__nodetimeHooked = true;
}

// ---------------------------------------------------------------------------
// Extension registration
// ---------------------------------------------------------------------------

// 1.62 settings-dialog convention (verified in the frontend bundle): the
// dialog groups rows by building a tree over `category || id.split(".")`,
// and each tree node keeps only ONE setting — settings sharing a category
// path collapse and only the last registered one renders. Every setting
// therefore needs a unique full path (third element = its own name).
// `sortOrder` orders rows within a group (higher first); the dialog's raw
// leaf order is reverse-registration, so without it rows appear flipped.
const boolSetting = (id, name, tooltip, sortOrder) => ({
  id: `NodeTime.${id}`,
  name,
  category: ["NodeTime", "General", name],
  tooltip,
  type: "boolean",
  defaultValue: true,
  sortOrder,
  onChange: () => scheduleRender(),
});

app.registerExtension({
  name: "ComfyUI.NodeTime",

  settings: [
    boolSetting("Enabled", "Enabled", "Show per-node execution time pills.", 5),
    boolSetting("LiveTimer", "Live Timer", "Show a ticking timer on the currently executing node.", 4),
    boolSetting("ColorCoding", "Color Coding", "Neutral < 1s, amber 1-10s, red > 10s.", 3),
    boolSetting("SubgraphAggregation", "Subgraph Aggregation", "Show subgraph containers as the live sum of their descendants.", 2),
    {
      id: "NodeTime.Precision",
      name: "Precision",
      category: ["NodeTime", "General", "Precision"],
      tooltip: "Decimal places for second-scale durations.",
      type: "combo",
      options: ["0", "1", "2", "3"],
      defaultValue: "2",
      sortOrder: 1,
      onChange: () => scheduleRender(),
    },
  ],

  setup() {
    refreshSettings();

    api.addEventListener("execution_start", () => onExecutionStart());
    api.addEventListener("executing", (ev) => onExecuting(ev.detail));
    api.addEventListener("execution_success", () => finalizeRun());
    api.addEventListener("execution_error", () => finalizeRun());
    api.addEventListener("execution_interrupted", () => finalizeRun());
    api.addEventListener("nodetime.node_timed", ({ detail }) => onNodeTimed(detail));

    // Subgraph navigation / graph swaps destroy and recreate node DOM.
    const canvasEl = app.canvas?.canvas;
    canvasEl?.addEventListener("litegraph:set-graph", () => scheduleRender(30));
    // Viewport interaction: reposition overlay pills immediately on pan/zoom
    // instead of waiting for the heartbeat. The 10-retry window covers Vue
    // applying its transform a frame or two after the event; rAF coalesces
    // bursts to at most one render per frame, and when idle nothing fires.
    const resyncViewport = (e) => {
      if (e.type !== "pointermove" || e.buttons !== 0) scheduleRender(10);
    };
    document.addEventListener("wheel", resyncViewport, { passive: true });
    document.addEventListener("pointermove", resyncViewport, { passive: true });
    // Workflow-tab switches and late Vue mounts: rescan briefly after focus
    // changes and on a slow heartbeat so pills reappear without polling hard.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) scheduleRender(30);
    });
    setInterval(() => {
      if (!document.hidden && settings.enabled) scheduleRender(10);
    }, 1000);

    // First paint once the graph exists.
    scheduleRender(30);
  },

  afterConfigureGraph() {
    scheduleRender(30);
  },
});
