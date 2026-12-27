"""ComfyUI-NodeTime — backend timing hooks.

Wraps ComfyUI's node execution entry points to measure per-node execution
time with ``time.perf_counter`` and broadcast cumulative timings to the
frontend over WebSocket as ``nodetime.node_timed`` events.

Key invariants (verified against ComfyUI 0.50.0):

- ``execution.execute`` is called by its module-global name from the
  executor, so replacing it with a generic pass-through wrapper suffices.
- ``current_item`` (the colon-delimited exec id) is at argument index 3 and
  ``prompt_id`` at index 6 — in BOTH the modern ``execute()`` and the
  legacy ``recursive_execute()`` signature.
- Async/lazy nodes re-enter ``execute()`` (PENDING now, final SUCCESS
  later). Elapsed time accumulates per (prompt_id, exec_id) and the
  cumulative total is emitted after every non-FAILURE call, so the badge
  converges to the true total; ``final`` marks the last pass so the
  frontend can freeze its live timer.
- Cached nodes can reach ``execute()`` without an ``executing`` event; the
  frontend filters those out (it only accepts timings for nodes it saw
  execute — see ``web/nodetime.js``).
- ``server.send_sync`` broadcasts when ``sid`` is None, so emission is
  skipped when ``server.client_id`` is None (API-only runs).

Attribution: the execute-wrapper pattern — sync/async detection, defensive
``*args``/``**kwargs`` pass-through, legacy ``recursive_execute`` guard — is
adapted from ComfyUI-Dev-Utils (MIT License, copyright (c) 2025 Comfy Org
Dev-Utils Contributors); full text in ``licenses/Dev-Utils.LICENSE``.
"""

import inspect
import logging
import time

logger = logging.getLogger("ComfyUI-NodeTime")

EVENT_NAME = "nodetime.node_timed"
MAX_TRACKED_RUNS = 8


class _RunStore:
    """Accumulated seconds per run: ``{prompt_id: {exec_id: seconds}}``.

    Only the most recent ``max_runs`` prompts are kept so long sessions do
    not accumulate state. Several prompts may be in flight at once
    (turn-based scheduling), hence the prompt_id keying.
    """

    def __init__(self, max_runs: int = MAX_TRACKED_RUNS):
        self._max_runs = max_runs
        self._runs = {}
        self._order = []

    def get(self, prompt_id):
        if prompt_id not in self._runs:
            self._runs[prompt_id] = {}
            self._order.append(prompt_id)
            while len(self._order) > self._max_runs:
                self._runs.pop(self._order.pop(0), None)
        return self._runs[prompt_id]

    def clear(self):
        self._runs.clear()
        self._order.clear()


_store = _RunStore()


def _extract_ids(args):
    """Best-effort ``(exec_id, prompt_id)`` extraction from positional args.

    Index 3 = ``current_item``, index 6 = ``prompt_id`` holds for both:
    modern  ``execute(server, dynprompt, caches, current_item, extra_data,
                      executed, prompt_id, ...)``
    legacy  ``recursive_execute(server, prompt, outputs, current_item,
                      extra_data, executed, prompt_id, ...)``
    """
    unique_id = str(args[3]) if len(args) > 3 and args[3] is not None else None
    prompt_id = str(args[6]) if len(args) > 6 and args[6] is not None else None
    return unique_id, prompt_id


def _should_emit(result, tuple_result):
    """True unless the call reported FAILURE (modern tuple result)."""
    if not tuple_result or not isinstance(result, tuple) or len(result) != 3:
        return True
    return getattr(result[0], "name", None) != "FAILURE"


def _is_final(result, tuple_result):
    """True when this call was the node's LAST pass.

    Async/lazy nodes re-enter execute() with PENDING before a final SUCCESS;
    only the SUCCESS pass (or any legacy direct result) is final. The
    frontend uses this to stop the live timer at the true total.
    """
    if not tuple_result or not isinstance(result, tuple) or len(result) != 3:
        return True
    return getattr(result[0], "name", None) == "SUCCESS"


def _finish(server, sid, unique_id, prompt_id, elapsed, result, tuple_result):
    """Accumulate elapsed time for one execute() call and emit the total."""
    if unique_id is None:
        return
    accum = _store.get(prompt_id or "__no_prompt__")
    accum[unique_id] = accum.get(unique_id, 0.0) + elapsed
    if sid is None or not _should_emit(result, tuple_result):
        return
    try:
        server.send_sync(EVENT_NAME, {
            "node": unique_id,
            "execution_time_ms": max(0, int(round(accum[unique_id] * 1000))),
            "prompt_id": prompt_id or "",
            "final": _is_final(result, tuple_result),
        }, sid)
    except Exception as e:
        logger.debug(f"NodeTime: failed to send {EVENT_NAME}: {e}")


def _make_wrapper(original, *, tuple_result, is_async):
    """Build a pass-through timing wrapper around an execution entry point."""
    if is_async:
        async def wrapper(*args, **kwargs):
            server = args[0] if args else kwargs.get("server")
            sid = getattr(server, "client_id", None)
            unique_id, prompt_id = _extract_ids(args)
            start = time.perf_counter()
            result = await original(*args, **kwargs)
            _finish(server, sid, unique_id, prompt_id,
                    time.perf_counter() - start, result, tuple_result)
            return result
    else:
        def wrapper(*args, **kwargs):
            server = args[0] if args else kwargs.get("server")
            sid = getattr(server, "client_id", None)
            unique_id, prompt_id = _extract_ids(args)
            start = time.perf_counter()
            result = original(*args, **kwargs)
            _finish(server, sid, unique_id, prompt_id,
                    time.perf_counter() - start, result, tuple_result)
            return result

    wrapper._nodetime_wrapper = True
    return wrapper


def install():
    """Patch ComfyUI's execution entry points. Idempotent; never raises."""
    try:
        import execution
    except Exception as e:
        logger.warning(
            f"NodeTime: cannot import 'execution' ({e}); backend timing "
            "disabled, frontend fallback will be used."
        )
        return False

    if getattr(execution, "_nodetime_installed", False):
        return True

    # Modern execute() returns (ExecutionResult, err, ex) tuples when the
    # enum is present; legacy entry points return node output directly.
    execution_result_cls = getattr(execution, "ExecutionResult", None)
    patched = []

    original = getattr(execution, "execute", None)
    if callable(original) and not getattr(original, "_nodetime_wrapper", False):
        execution.execute = _make_wrapper(
            original,
            tuple_result=execution_result_cls is not None,
            is_async=inspect.iscoroutinefunction(original),
        )
        patched.append("execute")

    # Legacy entry point (older ComfyUI releases); absent in 0.50.0.
    original = getattr(execution, "recursive_execute", None)
    if callable(original) and not getattr(original, "_nodetime_wrapper", False):
        execution.recursive_execute = _make_wrapper(
            original, tuple_result=False,
            is_async=inspect.iscoroutinefunction(original),
        )
        patched.append("recursive_execute")

    execution._nodetime_installed = True
    if not patched:
        logger.warning(
            "NodeTime: no supported execution hook found; frontend fallback "
            "timing will be used."
        )
    return bool(patched)