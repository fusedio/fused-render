"""Typed decisions on ONNX Runtime (D1804): registry order and gating, catalog
rows, the Hub gate, `decide_common`, and `OnnxAgent` against a fake session.

The agent tests need the real `laya_mlx` (numpy-only off Apple Silicon, in the
`dev` extra), so they skip where it is not installed.
"""
import json
import sys

import numpy as np
import pytest

from fused_render.ai import catalog, registry
from fused_render.ai.runners import decide_common, formats
from fused_render.server.routers import hub_models


def _linux(monkeypatch):
    monkeypatch.setattr(registry.platform, "system", lambda: "Linux")
    monkeypatch.setattr(registry.platform, "machine", lambda: "x86_64")


def _mac_arm(monkeypatch):
    monkeypatch.setattr(registry.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(registry.platform, "machine", lambda: "arm64")


def _ok(ok=True, reason=""):
    return lambda: registry.Availability(ok, reason)


# ------------------------------------------------------------------ registry


def _codes():
    return [r.code for r in registry.all_runners() if r.capability == registry.DECISIONS]


def test_decision_runners_are_ordered_mlx_then_migraphx_then_cpu():
    assert _codes() == ["laya-mlx", "laya-onnx-migraphx", "laya-onnx"]
    assert registry.by_code("laya-onnx").folder.endswith("laya_onnx")
    assert registry.by_code("laya-onnx-migraphx").folder.endswith("laya_onnx_migraphx")


def test_linux_without_rocm_resolves_to_the_cpu_runner(monkeypatch):
    _linux(monkeypatch)
    monkeypatch.setattr(registry, "_rocm", _ok(False, "no /dev/kfd"))
    runner = registry.for_capability(registry.DECISIONS)
    assert runner is not None and runner.code == "laya-onnx"


def test_linux_with_rocm_and_migraphx_resolves_to_migraphx(monkeypatch):
    _linux(monkeypatch)
    monkeypatch.setattr(registry, "_rocm", _ok())
    monkeypatch.setattr(registry, "_migraphx_runtime_present", lambda: True)
    monkeypatch.setattr(registry, "preferred_code", lambda capability: registry.AUTO)
    assert registry.for_capability(registry.DECISIONS).code == "laya-onnx-migraphx"


def test_rocm_without_the_migraphx_library_falls_through_with_a_reason(monkeypatch):
    _linux(monkeypatch)
    monkeypatch.setattr(registry, "_rocm", _ok())
    monkeypatch.setattr(registry, "_migraphx_runtime_present", lambda: False)
    availability = registry._migraphx()
    assert not availability.ok and "migraphx" in availability.reason.lower()
    assert registry.for_capability(registry.DECISIONS).code == "laya-onnx"


def test_migraphx_refuses_arm_linux(monkeypatch):
    monkeypatch.setattr(registry.platform, "system", lambda: "Linux")
    monkeypatch.setattr(registry.platform, "machine", lambda: "aarch64")
    monkeypatch.setattr(registry, "_rocm", _ok())
    availability = registry._migraphx()
    assert not availability.ok and "x86_64" in availability.reason


def test_apple_silicon_still_prefers_laya_mlx(monkeypatch):
    _mac_arm(monkeypatch)
    monkeypatch.setattr(registry, "preferred_code", lambda capability: registry.AUTO)
    assert registry.for_capability(registry.DECISIONS).code == "laya-mlx"


# ------------------------------------------------------------------- catalog


def test_catalog_rows_for_both_onnx_exports():
    rows = {e["id"]: e for e in catalog.for_runner("laya-onnx")}
    assert set(rows) == {"onnx-community/laya-ONNX",
                         "onnx-community/laya-multilingual-ONNX"}
    english = rows["onnx-community/laya-ONNX"]
    assert english.get("recommended") and english["quantization"] == "ONNX FP16"
    assert english["params"] == "421M"
    assert rows["onnx-community/laya-multilingual-ONNX"]["params"] == "322M"
    # The migraphx row aliases the CPU list, so an id is never in two lists.
    assert catalog.for_runner("laya-onnx-migraphx") == catalog.for_runner("laya-onnx")


def test_onnx_ids_are_suggested_and_their_capability_is_decisions():
    for repo in ("onnx-community/laya-ONNX", "onnx-community/laya-multilingual-ONNX"):
        assert repo in catalog.all_suggested_ids()
        assert catalog.capability_of(repo) == registry.DECISIONS


def test_default_on_linux_is_the_smallest_onnx_export(monkeypatch):
    _linux(monkeypatch)
    monkeypatch.setattr(registry, "_rocm", _ok(False, "no gpu"))
    monkeypatch.setattr(registry, "preferred_code", lambda capability: registry.AUTO)
    assert catalog.default_for(registry.DECISIONS) == "onnx-community/laya-multilingual-ONNX"


# ------------------------------------------------------------------ hub gate


class _Reading:
    tag = "text-classification"
    capability = registry.DECISIONS


@pytest.mark.parametrize("tags,library,passes", [
    (["laya"], "transformers.js", True),
    (["laya"], "transformers", False),
    (["sentiment"], "transformers.js", False),
])
def test_hub_gate_for_the_onnx_export(monkeypatch, tags, library, passes):
    monkeypatch.setattr(hub_models, "available_runners",
                        lambda cap: [registry.by_code("laya-onnx")])
    raw = {"tags": tags, "library_name": library}
    assert hub_models._passes_format_gate(_Reading, "someone/else", raw) is passes


# ------------------------------------------------------------- decide_common


def _question(**kw):
    return {"type": "choice", "instructions": "what?", "criteria": ["a", "b"], **kw}


def test_validate_request_accepts_a_well_formed_body():
    state, questions = decide_common.validate_request(
        {"state": "hi", "questions": {"q": _question()}})
    assert state == "hi" and list(questions) == ["q"]


@pytest.mark.parametrize("body", [
    [], {"state": "", "questions": {"q": _question()}},
    {"state": "x", "questions": {}},
    {"state": "x", "questions": {"q": _question(type="nope")}},
    {"state": "x", "questions": {"q": _question(instructions=" ")}},
    {"state": "x", "questions": {"q": _question(criteria=["a"])}},
    {"state": "x", "questions": {"q": _question(criteria=["a", "a"])}},
    {"state": "x", "questions": {"q": {"type": "noul", "instructions": "t", "criteria": ["a", "b"]}}},
])
def test_validate_request_refuses_a_malformed_body(body):
    with pytest.raises(ValueError):
        decide_common.validate_request(body)


class _Agent:
    cfg = {"max_len": 512}

    def __init__(self, truncated):
        self.truncated = truncated

    def prepare(self, state, questions):
        return [{"state_stats": {"truncated": t}} for t in self.truncated], None


def test_truncation_warning_names_only_the_cut_questions():
    out = decide_common.truncation_warnings(
        _Agent([False, True]), "text", {"a": {}, "b": {}})
    assert len(out) == 1 and "'b'" in out[0]["message"] and "'a'" not in out[0]["message"]
    assert "end of the text" in out[0]["message"]
    assert "start of the conversation" in decide_common.truncation_warnings(
        _Agent([True]), [{"role": "user"}], {"a": {}})[0]["message"]


def test_truncation_warning_is_empty_when_nothing_was_cut_or_prepare_fails():
    assert decide_common.truncation_warnings(_Agent([False]), "t", {"a": {}}) == []

    class Broken:
        cfg = {}

        def prepare(self, *a):
            raise RuntimeError

    assert decide_common.truncation_warnings(Broken(), "t", {"a": {}}) == []


# ---------------------------------------------------------------- OnnxAgent


class _Meta:
    def __init__(self, name, type_):
        self.name, self.type = name, type_


class _FakeSession:
    """Records the feeds and answers with the shapes the real graph has."""

    def __init__(self, inputs=None):
        self.feeds = None
        self.names = None
        self._inputs = inputs or {
            "input_ids": "tensor(int64)", "attention_mask": "tensor(int64)",
            "marker_pos": "tensor(int64)", "marker_mask": "tensor(bool)",
            "qtype": "tensor(int64)"}

    def get_inputs(self):
        return [_Meta(n, t) for n, t in self._inputs.items()]

    def get_outputs(self):
        return [_Meta("logits", "tensor(float)"), _Meta("act_logits", "tensor(float)")]

    def get_providers(self):
        return ["CPUExecutionProvider"]

    def run(self, names, feeds):
        self.names, self.feeds = names, feeds
        b, k = feeds["marker_pos"].shape
        logits = np.zeros((b, k), dtype=np.float32)
        logits[:, 0] = 2.0
        return [logits, np.zeros((b, 2), dtype=np.float32)]


def _snapshot(tmp_path, **laya):
    """A directory `laya_mlx.tokenizer.Tokenizer` can read, with a tiny vocab."""
    tokenizers = pytest.importorskip("tokenizers")
    from tokenizers import Tokenizer, models, pre_tokenizers
    vocab = {t: i for i, t in enumerate(
        ["[PAD]", "[CLS]", "[SEP]", "[MASK]", "[UNK]", "hello", "world"])}
    tok = Tokenizer(models.WordLevel(vocab, unk_token="[UNK]"))
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    tok.save(str(tmp_path / "tokenizer.json"))
    (tmp_path / "tokenizer_config.json").write_text(json.dumps({
        "cls_token": "[CLS]", "sep_token": "[SEP]", "pad_token": "[PAD]",
        "mask_token": "[MASK]", "unk_token": "[UNK]"}))
    config = {"model_type": "modernbert", "max_position_embeddings": 512,
              "laya": {"encoder": "x", "max_len": 128, "head_max_len": 32,
                       "temperature": [1.0, 1.0, 1.0], **laya}}
    (tmp_path / "config.json").write_text(json.dumps(config))
    return str(tmp_path)


@pytest.fixture
def runner_module():
    pytest.importorskip("laya_mlx")
    sys.path.insert(0, str(__import__("pathlib").Path(formats.__file__).parent))
    try:
        import laya_onnx
        yield laya_onnx
    finally:
        sys.path.pop(0)


def test_forward_feeds_the_graph_declared_dtypes_and_reads_outputs_by_name(
        runner_module, tmp_path):
    path = _snapshot(tmp_path)
    cfg, encoder_cfg = runner_module._read_config(path, "x/y")
    session = _FakeSession()
    agent = runner_module._agent_class()(session, path, cfg, encoder_cfg, "x/y")
    result = agent.predict("hello world", {
        "q": {"type": "choice", "instructions": "hello", "criteria": ["hello", "world"]}})
    assert session.names == ["logits", "act_logits"]
    assert session.feeds["input_ids"].dtype == np.int64
    assert session.feeds["marker_mask"].dtype == np.bool_
    answer = result["answers"]["q"]
    assert answer["type"] == "choice" and set(answer["probabilities"]) == {"hello", "world"}
    assert answer["probabilities"]["hello"] > answer["probabilities"]["world"]


def test_parallel_layout_is_refused(runner_module, tmp_path):
    path = _snapshot(tmp_path, option_layout="parallel")
    cfg, encoder_cfg = runner_module._read_config(path, "x/y")
    with pytest.raises(RuntimeError, match="parallel"):
        runner_module._agent_class()(_FakeSession(), path, cfg, encoder_cfg, "x/y")


def test_a_graph_with_position_inputs_is_refused(runner_module, tmp_path):
    path = _snapshot(tmp_path)
    cfg, encoder_cfg = runner_module._read_config(path, "x/y")
    inputs = dict(_FakeSession()._inputs, position_ids="tensor(int64)")
    with pytest.raises(RuntimeError, match="parallel"):
        runner_module._agent_class()(
            _FakeSession(inputs), path, cfg, encoder_cfg, "x/y")


def test_window_must_fit_the_encoder(runner_module, tmp_path):
    path = _snapshot(tmp_path, max_len=1024)
    cfg, encoder_cfg = runner_module._read_config(path, "x/y")
    with pytest.raises(ValueError, match="max_position_embeddings"):
        runner_module._agent_class()(_FakeSession(), path, cfg, encoder_cfg, "x/y")


def test_a_config_without_a_laya_section_is_refused(runner_module, tmp_path):
    (tmp_path / "config.json").write_text("{}")
    with pytest.raises(RuntimeError, match="laya"):
        runner_module._read_config(str(tmp_path), "x/y")


def test_expected_provider_missing_refuses_before_downloading(runner_module, monkeypatch):
    class _Ort:
        @staticmethod
        def get_available_providers():
            return ["CPUExecutionProvider"]

    monkeypatch.setattr(runner_module, "_import_onnxruntime", lambda: _Ort)
    monkeypatch.setattr(runner_module, "EXPECTED_PROVIDER", "MIGraphXExecutionProvider")
    monkeypatch.setattr(runner_module.worker_base, "download_snapshot",
                        lambda *a, **k: pytest.fail("downloaded"))
    with pytest.raises(RuntimeError, match="MIGraphX"):
        runner_module.download("x/y")


def test_a_silent_cpu_fallback_is_refused_at_load(runner_module, monkeypatch, tmp_path):
    path = _snapshot(tmp_path)
    (tmp_path / "onnx").mkdir()
    (tmp_path / "onnx" / "model_fp16.onnx").write_bytes(b"")

    class _Ort:
        @staticmethod
        def get_available_providers():
            return ["MIGraphXExecutionProvider", "CPUExecutionProvider"]

        @staticmethod
        def InferenceSession(graph, providers):
            return _FakeSession()  # opened on CPU despite the request

    monkeypatch.setattr(runner_module, "_import_onnxruntime", lambda: _Ort)
    monkeypatch.setattr(runner_module, "EXPECTED_PROVIDER", "MIGraphXExecutionProvider")
    with pytest.raises(RuntimeError, match="would have served on the CPU"):
        runner_module.load("x/y", path)
