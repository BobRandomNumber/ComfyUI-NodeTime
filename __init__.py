"""ComfyUI-NodeTime — displays per-node execution time on nodes.

Pure UI extension: registers no nodes. Backend hooks (``nodetime/hooks.py``)
measure per-node execution time server-side; the frontend (``web/``) renders
time pills on nodes in both the legacy LiteGraph canvas renderer and the
Nodes 2.0 Vue renderer.
"""

import logging

logger = logging.getLogger("ComfyUI-NodeTime")

try:
    from .nodetime import hooks as _hooks

    _hooks.install()
except Exception as e:  # defensive: never break ComfyUI startup over this
    logger.warning(
        f"NodeTime: could not install backend timing hooks ({e}); "
        "the frontend fallback timer will be used instead."
    )

WEB_DIRECTORY = "./web"
NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}

__all__ = ["WEB_DIRECTORY", "NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS"]