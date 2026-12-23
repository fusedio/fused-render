"""The AMD (ROCm, MIGraphX) typed-decisions runner on ONNX Runtime (SPEC §40, D1804).

Five lines of code and a `pyproject.toml`; the runner is `runners/laya_onnx.py`,
shared with its sibling folder. This file may never grow a line of behaviour of
its own, or the two variants would differ in a way no test can see (the rule
`onnx_embed/worker.py` states at length).
"""

import os
import sys

# The shared runner sits one directory up, in `runners/` — see mlx_text/worker.py.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import laya_onnx  # noqa: E402 - the whole runner; see runners/laya_onnx.py
laya_onnx.EXPECTED_PROVIDER = "MIGraphXExecutionProvider"  # a CPU fallback here is a ROCm fault

if __name__ == "__main__":
    laya_onnx.main()
