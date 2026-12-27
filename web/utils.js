// ComfyUI-NodeTime — pure helpers (formatting, color buckets, exec-ID logic,
// subgraph aggregation). Zero imports and zero DOM access so this file is
// unit-testable with `node --test`.
//
// Attribution: duration formatting ("850ms" / "3.42s" / "1m05s") is adapted
// from comfyui_davcha_nodetime (MIT License, copyright (c) 2026 David
// Chatel); full text in licenses/davcha_nodetime.LICENSE.

/**
 * Format milliseconds as a compact human string.
 *   < 1s    -> "850ms"
 *   < 60s   -> "3.42s"  (decimals configurable)
 *   >= 60s  -> "1m05s"
 */
export function formatDuration(ms, decimals = 2) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(decimals)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds - minutes * 60);
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

/**
 * Duration color bucket: neutral < 1s, amber 1-10s, red > 10s.
 */
export function colorBucket(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "neutral";
  if (ms < 1000) return "neutral";
  if (ms <= 10000) return "amber";
  return "red";
}

/** Split a colon-delimited exec ID into its segments. */
export function execIdParts(execId) {
  return String(execId ?? "")
    .split(":")
    .filter((s) => s.length > 0);
}

/**
 * True if `candidateId` is strictly inside `containerId`
 * (container exec IDs are prefixes of child exec IDs, e.g. "5" contains "5:12").
 */
export function isDescendant(containerId, candidateId) {
  const a = execIdParts(containerId);
  const b = execIdParts(candidateId);
  if (a.length === 0 || a.length >= b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (String(a[i]) !== String(b[i])) return false;
  }
  return true;
}

/**
 * Build the subgraph-aggregation index in a single pass: Map of container
 * exec ID -> { ms, live } summing all descendant timings. Every timed exec
 * ID contributes to each of its strict prefixes ("5:12:3" feeds both "5" and
 * "5:12"), which replaces scanning the whole timings map per container.
 * `timings` is a Map (or plain object) of execId -> entry, where entry is
 * either a number (ms) or { ms, live }. Entries with non-finite ms are
 * skipped; containers whose descendants are all skipped get no entry.
 */
export function buildDescendantIndex(timings) {
  const entries = timings instanceof Map ? timings.entries() : Object.entries(timings ?? {});
  const index = new Map();
  for (const [id, value] of entries) {
    const m = typeof value === "number" ? value : value?.ms;
    if (!Number.isFinite(m)) continue;
    const live = typeof value === "object" && !!value?.live;
    const parts = execIdParts(id);
    for (let i = 1; i < parts.length; i++) {
      const container = parts.slice(0, i).join(":");
      let agg = index.get(container);
      if (!agg) {
        agg = { ms: 0, live: false };
        index.set(container, agg);
      }
      agg.ms += m;
      if (live) agg.live = true;
    }
  }
  return index;
}

/**
 * Build the nested-view index in a single pass: Map of last exec-ID segment
 * -> shallowest exec ID ending with that segment (IDs with 2+ segments only).
 * A node visible inside a subgraph is identified by its own ID being the last
 * segment of its nested exec path (graph node "12" inside container "5" ->
 * "5:12"); shallowest match wins.
 */
export function buildNestedIndex(timings) {
  const keys = timings instanceof Map ? timings.keys() : Object.keys(timings ?? {});
  const index = new Map();
  for (const id of keys) {
    const parts = execIdParts(id);
    if (parts.length < 2) continue;
    const last = parts[parts.length - 1];
    const best = index.get(last);
    if (best === undefined || parts.length < execIdParts(best).length) {
      index.set(last, id);
    }
  }
  return index;
}
