# ComfyUI-NodeTime

Per-node execution time for [ComfyUI](https://github.com/comfyanonymous/ComfyUI).
Every executed node wears a small pill badge showing how long its execution took. Works in both renderers — the legacy
LiteGraph canvas and the Nodes 2.0 (Vue) renderer.

Pure UI extension: it registers no nodes.

## Features

- **Time pills** on executed nodes: `850ms` · `3.42s` · `1m05s` etc.
- **Live timer** on the running node — ticks in real time and freezes at the
  true total when the node finishes
- **Subgraph aggregation**: container nodes show the live-ticking sum of
  their descendants
- **Color coding**: neutral `< 1s`, amber `1–10s`, red `> 10s`
- **Accurate timing**: measured server-side around node execution, with a
  frontend fallback when backend events are unavailable
- **Clean cached runs**: nodes skipped from cache get no badge

Litegraph(Legacy):
<img width="1663" height="729" alt="litegraph" src="https://github.com/user-attachments/assets/021c08ef-7db7-4ea4-bb10-800fea68add4" />

Vue(Nodes 2.0):
<img width="1663" height="749" alt="vue" src="https://github.com/user-attachments/assets/ede28602-162f-4d04-ace5-25e83e63a88b" />

## Settings

ComfyUI Settings → NodeTime → General:

| Setting | Default | Description |
|---|---|---|
| Enabled | on | Master toggle |
| Live Timer | on | Ticking timer on the running node |
| Color Coding | on | Neutral / amber / red buckets |
| Subgraph Aggregation | on | Containers show the sum of their descendants |
| Precision | 2 | Decimal places for second-scale durations |

## Installation

1. ```bash
   Git clone https://github.com/BobRandomNumber/ComfyUI-NodeTime.git
   ```
   into ComfyUI/custom_nodes/
   
3. Restart ComfyUI.

No extra Python packages are required.

## How it works

- The backend wraps ComfyUI's `execution.execute` entry point, accumulates
  elapsed time per node (correct across async re-entry), and broadcasts
  `nodetime.node_timed` WebSocket events carrying cumulative totals plus a
  `final` flag.
- The frontend keeps all timing state in module-level maps keyed by
  execution ID, so data survives subgraph navigation and tab switches.
- Legacy canvas mode draws pills through each node's `onDrawForeground`;
  Nodes 2.0 mode positions body-level fixed pills from the `[data-node-id]`
  container rects, repositioning on every viewport interaction (wheel,
  drag-pan) so they track the graph 1:1.
- The pill stylesheet is injected at runtime from JS: ComfyUI's extension
  loader serves only JS modules, never CSS files.

## Compatibility

- ComfyUI 0.50.x (older releases with `execution.recursive_execute` are
  defensively supported)

## Attribution

- [dchatel/comfyui_davcha_nodetime](https://github.com/dchatel/comfyui_davcha_nodetime)
  (MIT) — event-delta fallback timing and duration formatting
- [ty0x2333/ComfyUI-Dev-Utils](https://github.com/ty0x2333/ComfyUI-Dev-Utils)
  (MIT) — the `execution.execute` wrapper pattern

## License

MIT — see [LICENSE](LICENSE). Third-party notice texts: [licenses/](licenses/).
