"""Typed decisions on ONNX Runtime: one resident Laya agent, no PyTorch (SPEC §40, D1804).

**This module is the whole of the runner and it sits at the runners ROOT**,
beside `onnx_embed.py`, for `onnx_embed.py`'s reason: TWO folders serve this
engine — `laya_onnx/` (CPU) and `laya_onnx_migraphx/` (AMD GPUs through ROCm's
MIGraphX) — and they differ only in which `onnxruntime` distribution their
`pyproject.toml` installs and which execution provider their `worker.py`
expects. The HTTP contract, the download reporting and the state machine are
`worker_base`'s; what lives here is only what is true of Laya read through an
`InferenceSession`.

**Not a text model.** See `laya_mlx/worker.py`: a bidirectional encoder with
three decision heads, a request is a STATE plus typed QUESTIONS, the reply is
calibrated probabilities, zero output tokens. `streaming=False`, answered
inside the request.

**The numpy half is `laya-mlx`'s own, so an answer matches the MLX runner's.**
Tokenisation, sequence building, the option-token budget, calibration
temperatures and answer formatting are `laya_mlx`'s "official Laya host
semantics" and touch no MLX — `laya-mlx` installs on Linux without `mlx`
(its `mlx` requirement is marked `darwin` + `arm64`). The one MLX-touching seam
is `Agent.forward(batch)`: a dict of numpy arrays in, `(logits, act_logits)`
out. `OnnxAgent` below is `laya_mlx.agent.Agent` minus the MLX model build,
with `forward` answered by an `InferenceSession` — so `prepare`, `predict`,
`_forward`'s batching and softmax, hooks and calibration are the library's own
code paths, not copies of them. That reliance on `Agent`'s internals is why
the folders pin `laya-mlx>=0.12,<0.13`.

**Weights are `onnx-community`'s ONNX export** (`laya-ONNX`,
`laya-multilingual-ONNX`): one graph holding encoder and heads, `config.json`
carrying the encoder config plus a `laya` section with what upstream's
`rl_agent_config.json` carries (`max_len`, `head_max_len`, the calibrated
temperatures). Inputs `input_ids`/`attention_mask`/`marker_pos`/`qtype` int64
and `marker_mask` bool; outputs `logits` `[b, k]` and `act_logits` `[b, 2]`.
The export has no `position_ids`/`option_ids` inputs, so it is the
sequential-option layout only, and `load` refuses a config that says otherwise.

**FP16 graph only** (`formats.LAYA_ONNX_FILES`): fp32 inputs and outputs around
fp16 weights and activations, half the download. The export's own parity table
puts fp16 at max |Δp| 0.007 (English) with no top answer changed. Non-finite
outputs raise `FloatingPointError` inside `Agent._forward`; `generate` reports
that rather than retrying at a precision this runner does not download.

**The snapshot DIRECTORY is what `load` reads**, never a repo id, so no
library downloads behind the app's back (`download` is `worker_base`'s).

**No `memory=` and no `release=`**, for `onnx_embed.main`'s reasons: onnxruntime
publishes no allocator query, so `worker_base`'s RSS probe is the measurement,
and its arena is fixed at session creation.
"""

import json
import logging
import os
import sys
import time
import warnings

# Each `worker.py` shell has already put `runners/` on the path; repeated for
# `onnx_embed.py`'s reason (a module may not assume it was imported through a
# shell).
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import decide_common  # noqa: E402 - request check + truncation warning, shared with laya_mlx
import formats  # noqa: E402 - the shared download scope and graph name
import worker_base  # noqa: E402 - the path insert above is what makes it importable

log = logging.getLogger("fused_render.ai.laya")

#: The loaded agent and the id it came from. One per process.
_loaded = {}

#: The execution provider this folder promised, or None for the CPU folder.
#: `laya_onnx_migraphx/worker.py` sets it before `main()`. `InferenceSession`
#: falls back to the next provider in its list when the first cannot start
#: (MIGraphX's library missing, an unsupported card), so without this check a
#: machine that picked the GPU row would quietly serve on the CPU and report a
#: GPU — the failure `torch_vision.EXPECTED_DEVICE` guards against.
EXPECTED_PROVIDER = None

#: The device string `/health` publishes per provider.
_DEVICES = {
    "CPUExecutionProvider": "cpu",
    "MIGraphXExecutionProvider": "rocm",
}

#: Sequence lengths are padded up to a multiple of this under MIGraphX, which
#: compiles a graph per distinct input shape: bucketing the length bounds how
#: many shapes a long-running worker ever compiles. The CPU provider runs any
#: shape at no extra cost, so it pads to the batch's longest only.
_MIGRAPHX_PAD_TO_MULTIPLE = 64

#: The graph's input names, by the dtype each takes. Cast to what the graph
#: DECLARES (`_numpy_dtype`) rather than to these, so a re-export with int32 ids
#: still feeds correctly.
_INPUTS = ("input_ids", "attention_mask", "marker_pos", "marker_mask", "qtype")
_OUTPUTS = ("logits", "act_logits")
_PARALLEL_INPUTS = ("position_ids", "option_ids")

_NUMPY_DTYPES = {
    "tensor(int64)": "int64",
    "tensor(int32)": "int32",
    "tensor(bool)": "bool",
    "tensor(float)": "float32",
    "tensor(float16)": "float16",
}


# --------------------------------------------------------------- model loading


def download(model_id):
    """Exactly `formats.LAYA_ONNX_FILES` — never the repo.

    The onnx-community repos also hold the fp32 graph (1.3-1.7 GB) and
    `conversion/` scripts; a bare snapshot would fetch the first and the user
    has no use for the second. The refusal below fires before a byte moves when
    this folder promised an execution provider the installed onnxruntime does
    not register at all.
    """
    _check_provider_registered()
    return worker_base.download_snapshot(
        model_id, allow_patterns=list(formats.LAYA_ONNX_FILES))


def _import_onnxruntime():
    """`onnxruntime`, or an error that names the ENVIRONMENT — `onnx_embed._session`'s
    shape, for its reason."""
    try:
        import onnxruntime
    except ImportError as e:
        raise RuntimeError(
            f"onnxruntime could not be imported from the runner environment at "
            f"{sys.prefix} ({e.__class__.__name__}: {e}). That is an "
            "environment failure rather than a problem with this model."
        ) from e
    return onnxruntime


def _check_provider_registered():
    if EXPECTED_PROVIDER is None:
        return
    available = _import_onnxruntime().get_available_providers()
    if EXPECTED_PROVIDER not in available:
        raise RuntimeError(
            f"this runner serves on {EXPECTED_PROVIDER}, which the onnxruntime "
            f"in the runner environment at {sys.prefix} does not offer "
            f"(it offers {sorted(available)}). That is an environment failure "
            "rather than a problem with this model.")


def _placement():
    """`(providers, device)`: the chain to open the session on, and the word
    `/health` publishes for its head.

    The promised accelerator first, then CPU — onnxruntime falls back per
    operator, so a node MIGraphX has no kernel for runs on the CPU instead of
    failing the session. The CPU folder asks for CPU alone.
    """
    if EXPECTED_PROVIDER is None:
        return ["CPUExecutionProvider"], "cpu"
    _check_provider_registered()
    return [EXPECTED_PROVIDER, "CPUExecutionProvider"], _DEVICES[EXPECTED_PROVIDER]


def _numpy_dtype(declared, name):
    try:
        return _NUMPY_DTYPES[declared]
    except KeyError:
        raise RuntimeError(
            f"the graph declares input {name!r} as {declared}, a type this "
            f"runner does not know how to feed") from None


def _read_config(path, model_id):
    """`(laya_cfg, encoder_cfg)` out of the snapshot's `config.json`.

    `laya_cfg` is the dict `laya_mlx` reads as `rl_agent_config.json`: the
    onnx-community `laya` section carries the same keys under the same names
    (`max_len`, `head_max_len`, `temperature`, `temperature_by_options`,
    `option_layout` when parallel), so it maps across as a subset rather than a
    translation. `encoder_cfg` is everything else — the transformer config,
    of which `max_position_embeddings` is the one value read.
    """
    config_path = os.path.join(path, "config.json")
    try:
        with open(config_path, encoding="utf-8-sig") as handle:
            config = json.load(handle)
    except (OSError, ValueError) as e:
        raise RuntimeError(
            f"{model_id}'s snapshot has no readable config.json "
            f"({e.__class__.__name__}: {e}).") from e
    section = config.get(formats.LAYA_CONFIG_SECTION) if isinstance(config, dict) else None
    if not isinstance(section, dict):
        raise RuntimeError(
            f"{model_id}'s config.json has no `laya` section, so this is not a "
            f"Laya ONNX export.")
    cfg = {key: section[key] for key in (
        "max_len", "head_max_len", "temperature", "temperature_by_options",
        "option_layout") if key in section}
    cfg["encoder"] = section.get("encoder", "")
    encoder_cfg = {k: v for k, v in config.items()
                   if k not in (formats.LAYA_CONFIG_SECTION, "transformers.js_config")}
    return cfg, encoder_cfg


def _agent_class():
    """`OnnxAgent`, built on first use so importing this module needs no
    `laya_mlx` (the registry's tests and `worker.py` import it in
    environments without one), and the missing-library failure names the
    environment like `laya_mlx.worker._laya_load` does."""
    try:
        from laya_mlx.agent import Agent
        from laya_mlx.common import read_temperatures, uses_parallel_layout
        from laya_mlx.prepared import PrefixCache  # noqa: F401 - pins the 0.12 layout
        from laya_mlx.tokenizer import Tokenizer
    except ImportError as e:
        raise RuntimeError(
            f"laya-mlx could not be imported from the runner environment at "
            f"{sys.prefix} ({e.__class__.__name__}: {e}). That is an "
            "environment failure rather than a problem with this model."
        ) from e

    class OnnxAgent(Agent):
        """`laya_mlx.agent.Agent` with an ONNX Runtime session where the MLX
        model was.

        `Agent.__init__` imports `mlx`, loads `model.safetensors` into a
        `DecisionModel` and resolves a `rl_agent_config.json` layout; none of
        that exists for an ONNX export, so `__init__` here sets every attribute
        the host code (`prepare`, `predict`, `_forward`, hooks, calibration)
        reads, and nothing else. `forward` is the only method that runs the
        model.
        """

        def __init__(self, session, model_dir, cfg, encoder_cfg, model_id,
                     *, batch_size=16, pad_to_multiple=None):
            self.model_id = model_id
            self.model_id_or_path = model_id
            self.subfolder = None
            self.model_dir = model_dir
            self.revision = None
            self.cfg = dict(cfg)
            self.encoder_cfg = encoder_cfg
            if "encoder" not in self.cfg:
                raise ValueError("Laya config must specify an encoder")
            if uses_parallel_layout(self.cfg):
                raise RuntimeError(
                    f"{model_id} declares the parallel option layout, which "
                    f"needs position_ids and option_ids inputs this export's "
                    f"graph does not have.")
            max_len = self.cfg.get("max_len", 512)
            head_max_len = self.cfg.get("head_max_len", 192)
            max_positions = encoder_cfg.get("max_position_embeddings", max_len)
            if not 4 < head_max_len < max_len <= max_positions:
                raise ValueError(
                    "Expected 4 < head_max_len < max_len <= max_position_embeddings")
            (self.temperature, self.temperature_by_options,
             self.temperature_raw, self.temperature_by_options_raw
             ) = read_temperatures(self.cfg)
            self.tok = Tokenizer(model_dir)
            self.batch_size = batch_size
            self.pad_to_multiple = pad_to_multiple
            self._prefix_cache = None
            self.dtype = "float16"
            self.device = None
            self.model = None
            self._session = session
            declared = {i.name: i.type for i in session.get_inputs()}
            missing = [n for n in _INPUTS if n not in declared]
            if missing:
                raise RuntimeError(
                    f"{model_id}'s graph has no input(s) {missing}; it declares "
                    f"{sorted(declared)}.")
            if any(n in declared for n in _PARALLEL_INPUTS):
                raise RuntimeError(
                    f"{model_id}'s graph takes position_ids/option_ids — the "
                    f"parallel option layout, which this runner does not build.")
            self._dtypes = {n: _numpy_dtype(declared[n], n) for n in _INPUTS}
            outputs = [o.name for o in session.get_outputs()]
            absent = [n for n in _OUTPUTS if n not in outputs]
            if absent:
                raise RuntimeError(
                    f"{model_id}'s graph has no output(s) {absent}; it publishes "
                    f"{outputs}.")
            self._init_host()

        def forward(self, batch):
            """One prepared batch through the graph: `(logits, act_logits)` as
            float32 numpy arrays. Outputs are read BY NAME — `run(None, ...)`
            returns graph order, which is whatever the export happened to
            emit."""
            import numpy as np

            feeds = {name: np.ascontiguousarray(batch[name], dtype=self._dtypes[name])
                     for name in _INPUTS}
            logits, act_logits = self._session.run(list(_OUTPUTS), feeds)
            return (np.asarray(logits, dtype=np.float32),
                    np.asarray(act_logits, dtype=np.float32))

    return OnnxAgent


def load(model_id, path):
    """`path` is what `download` returned — the snapshot directory.

    **The calibration-clamp warning is logged, not forwarded**, for
    `laya_mlx.worker.load`'s reason: it is a fact about the checkpoint, the
    same on every request, not a D633 `warnings[]` entry.
    """
    providers, device = _placement()
    cfg, encoder_cfg = _read_config(path, model_id)
    graph = os.path.join(path, formats.LAYA_ONNX_GRAPH)
    if not os.path.isfile(graph):
        raise RuntimeError(
            f"{model_id}'s snapshot has no {formats.LAYA_ONNX_GRAPH} — the "
            f"download fetched a file set this runner cannot open (see "
            f"`download`'s allow_patterns).")
    agent_class = _agent_class()
    onnxruntime = _import_onnxruntime()
    session = onnxruntime.InferenceSession(graph, providers=providers)
    served = session.get_providers()
    if EXPECTED_PROVIDER is not None and (not served or served[0] != EXPECTED_PROVIDER):
        raise RuntimeError(
            f"{model_id} opened on {served or 'no provider'} instead of "
            f"{EXPECTED_PROVIDER}, so it would have served on the CPU. Check "
            f"that the GPU library the provider needs is installed and loadable "
            f"(for MIGraphX: ROCm's libmigraphx).")
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", RuntimeWarning)
        agent = agent_class(
            session, path, cfg, encoder_cfg, model_id,
            pad_to_multiple=(_MIGRAPHX_PAD_TO_MULTIPLE
                             if EXPECTED_PROVIDER == "MIGraphXExecutionProvider"
                             else None))
    for w in caught:
        log.info("%s: %s", model_id, w.message)
    _loaded.clear()
    _loaded["agent"] = agent
    _loaded["model_id"] = model_id
    _loaded["device"] = device
    # Published on `/health` — what the AI Models page reads to say which device
    # is serving.
    worker_base.set_state(device=device)


# ---------------------------------------------------------------- predicting


def generate(body):
    """One prediction. Returns `{answers, usage, warnings, seconds}` — the
    shape `laya_mlx.worker.generate` returns, because the route above reads
    both through one contract."""
    agent = _loaded.get("agent")
    if agent is None:
        raise RuntimeError("no model is loaded")

    state, questions = decide_common.validate_request(body)
    started = time.monotonic()
    try:
        result = agent.predict(state, questions)
    except FloatingPointError:
        # `from None`: `worker_base.describe_failure` walks the cause chain and
        # would print the library's "retry with dtype='float32'" advice, which
        # is not a knob this runner has (module docstring).
        raise RuntimeError(
            f"{_loaded.get('model_id')} produced non-finite outputs in float16 "
            f"for this request. Shorten the state or the criteria and try "
            f"again.") from None
    return {
        "answers": result.get("answers") or {},
        "usage": result.get("usage") or {"input_tokens": 0, "output_tokens": 0},
        "warnings": decide_common.truncation_warnings(agent, state, questions),
        # Model time only (tokenise + forward passes), like the MLX runner.
        "seconds": round(time.monotonic() - started, 4),
    }


def main():
    """Serve, forever. The entry point each folder's `worker.py` shell calls."""
    worker_base.serve(download=download, load=load, generate=generate,
                      streaming=False)
