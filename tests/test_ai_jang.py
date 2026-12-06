"""The JANGHT checkpoint format (`runners/jang.py`, D1589), bit for bit.

The vectorized field reader is pinned against `read_field_reference`, which
reads one bit at a time. The trellis code table is pinned against the hash
written out with Python integers and `struct`'s float16, sharing no code
with the numpy path. Packed words are random, because every word string is a
valid stream: the format has no invalid states.

The MLX layers (`mlx_text/qwen4_jang.py`) are checked against float64 numpy
in the second half, on a synthetic checkpoint written here, and skip where
`mlx` is not installed (CI's interpreter). They were run on Linux's CPU build
of mlx when written. Their Metal kernel was not: no Mac was available, and
D1589 says so.
"""
import json
import os
import struct

import numpy as np
import pytest

from fused_render.ai.runners import formats
from fused_render.ai.runners import jang as J

# ---------------------------------------------------------------- bit streams


@pytest.mark.parametrize("width", [1, 2, 3, 4, 12, 17, 32])
def test_read_fields_matches_the_bit_by_bit_reference(width):
    rng = np.random.default_rng(width)
    words = rng.integers(0, 2**32, (3, 9), dtype=np.uint64).astype(np.uint32)
    offsets = np.sort(rng.integers(0, 9 * 32 - width, 40))
    got = J.read_fields(words, offsets, width)
    for r in range(3):
        want = [J.read_field_reference(words[r], int(o), width) for o in offsets]
        assert got[r].tolist() == want


def test_a_field_past_the_last_word_reads_zeros_not_garbage():
    words = np.array([0xFFFFFFFF], dtype=np.uint32)
    assert J.read_fields(words, [28], 8).tolist() == [0x0F]


# ---------------------------------------------------------------- jangt


def _hash_values(state, multiplier):
    p = ((state * multiplier) & 0xFFFFFFFF & 0x8FFF8FFF) | 0x30003000
    lo, hi = struct.unpack("<ee", struct.pack("<I", p))
    return lo, hi


@pytest.mark.parametrize("kbits", sorted(J.MULTIPLIERS))
def test_code_values_are_the_hash_halves_normalised_per_half(kbits):
    m = J.MULTIPLIERS[kbits]
    values = J.code_values(m)
    raw = np.array([_hash_values(s, m) for s in range(1 << J.STATE_BITS)], dtype=np.float64)
    want = (raw - raw.mean(0)) / raw.std(0)
    assert values.shape == (4096, 2) and values.dtype == np.float32
    assert np.abs(values - want).max() < 1e-5
    # Every raw value has the forced exponent bits: magnitudes in [1/8, 2).
    assert (np.abs(raw) >= 0.125).all() and (np.abs(raw) < 2).all()


def test_step_offsets_alternate_for_half_bit_rates():
    assert J.step_offsets((4, 4), 4).tolist() == [0, 4, 8, 12]
    assert J.step_offsets((6, 4), 5).tolist() == [0, 4, 10, 14, 20]  # step t adds bits[t % 2]
    assert J.step_offsets((4, 2), 5).tolist() == [0, 2, 6, 8, 12]


def test_words_per_row_matches_the_shipped_checkpoint_and_the_whole_k_formula():
    # Widths read off OsaurusAI/Qwen4-35B-A3B-JANGHT2.3 (2048-wide gate/up rows).
    assert J.words_per_row(2048, J.STEP_BITS[1.0]) == 66
    assert J.words_per_row(2048, J.STEP_BITS[1.5]) == 98
    for k in (1, 2, 3):  # the reference's closed form for whole K
        for cols in (128, 512, 2048):
            assert J.words_per_row(cols, J.STEP_BITS[float(k)]) == \
                (k * cols + (J.STATE_BITS - 2 * k) + 31) // 32 + 1


@pytest.mark.parametrize("kbits", [1.0, 1.5, 2.0, 2.5, 3.0])
def test_decode_trellis_reads_each_state_window_and_emits_its_pair(kbits):
    rng = np.random.default_rng(int(kbits * 10))
    cols, steps = 256, J.STEP_BITS[kbits]
    words = rng.integers(0, 2**32, (2, J.words_per_row(cols, steps)), dtype=np.uint64).astype(np.uint32)
    values = J.code_values(J.MULTIPLIERS[kbits])
    got = J.decode_trellis(words, cols, values, steps)
    offsets = J.step_offsets(steps, cols // 2)
    for r in range(2):
        states = [J.read_field_reference(words[r], int(o), J.STATE_BITS) for o in offsets]
        assert np.array_equal(got[r], values[states].reshape(-1))


def test_decode_trellis_refuses_rows_of_the_wrong_width():
    values = J.code_values(J.MULTIPLIERS[2.0])
    with pytest.raises(ValueError, match="take"):
        J.decode_trellis(np.zeros((1, 10), np.uint32), 256, values, J.STEP_BITS[2.0])


# ---------------------------------------------------------------- jangtq2 / affine


@pytest.mark.parametrize("bits", [2, 3, 4])
def test_decode_codebook_is_the_level_of_each_lsb_first_code(bits):
    rng = np.random.default_rng(bits)
    cols = 128
    words = rng.integers(0, 2**32, (2, cols * bits // 32), dtype=np.uint64).astype(np.uint32)
    levels = np.sort(rng.standard_normal(1 << bits)).astype(np.float32)
    got = J.decode_codebook(words, cols, bits, levels)
    for r in range(2):
        codes = [J.read_field_reference(words[r], j * bits, bits) for j in range(cols)]
        assert np.array_equal(got[r], levels[codes])


def test_dequantize_affine_is_scale_times_code_plus_bias_per_group():
    rng = np.random.default_rng(3)
    codes = rng.integers(0, 16, (2, 64))
    words = np.zeros((2, 8), np.uint32)
    for r in range(2):
        for j in range(64):
            words[r, j // 8] |= np.uint32(codes[r, j] << (4 * (j % 8)))
    scales = rng.uniform(0.5, 2, (2, 2)).astype(np.float16)
    biases = rng.uniform(-1, 1, (2, 2)).astype(np.float16)
    got = J.dequantize_affine(words, scales, biases, 4)
    want = codes.reshape(2, 2, 32) * scales[..., None].astype(np.float32) + biases[..., None]
    assert np.allclose(got, want.reshape(2, 64))


def test_hadamard_blocks_rotate_each_block_orthonormally():
    rng = np.random.default_rng(5)
    x = rng.standard_normal((3, 256))
    signs = np.sign(rng.standard_normal(256))
    y = J.hadamard_blocks(x, 128, signs)
    assert np.allclose(np.linalg.norm(y, axis=-1), np.linalg.norm(x, axis=-1))
    h = J.trellis.hadamard(np.eye(128)) / np.sqrt(128)
    assert np.allclose(y[:, :128], (x[:, :128] * signs[:128]) @ h.T)
    assert np.allclose(J.hadamard_blocks(J.hadamard_blocks(x, 32), 32), x)  # self-inverse


# ---------------------------------------------------------------- the checkpoint


def test_a_config_is_jang_by_its_format_or_an_expert_mode():
    assert formats.is_jang_checkpoint({"jang_config": {"format": "jangtq2"}})
    assert formats.is_jang_checkpoint(
        {"quantization": {"bits": 8, "m.switch_mlp.gate_proj": {"mode": "jangt", "kbits": 2}}})
    assert not formats.is_jang_checkpoint({"jang_config": {"format": "jang"}})
    assert not formats.is_jang_checkpoint({"quantization": {"bits": 4, "group_size": 64}})
    assert not formats.is_jang_checkpoint({})
    assert not formats.is_trellis_checkpoint({"jang_config": {"format": "jangtq2"}})


def test_the_osaurus_janght_layout_routes_to_the_mlx_text_runner():
    """`OsaurusAI/Qwen4-35B-A3B-JANGHT2.3`'s top level (listed off the real
    snapshot) must come back as `mlx-text`, the one runner whose loader reads it."""
    names = ["config.json", "jang_config.json", "osaurus.json", "model.safetensors.index.json",
             *[f"model-0000{i}-of-00006.safetensors" for i in range(1, 7)],
             "tokenizer.json", "tokenizer_config.json", "chat_template.jinja", "README.md",
             "preprocessor_config.json", "vmlx_mtp_proposal_head.json"]
    config = {"model_type": "qwen4_moe", "vision_config": {}, "image_token_id": 248056,
              "jang_config": {"format": "jangtq2"},
              "quantization": {"group_size": 64, "bits": 8, "mode": "affine",
                               "model.layers.0.mlp.switch_mlp.gate_proj": {"mode": "jangt",
                                                                           "kbits": 1}}}
    assert formats.loaders(repo_id="OsaurusAI/Qwen4-35B-A3B-JANGHT2.3", names=names,
                           dirnames=["tokenizer-compat", "dflash2", "mtp_draft"], config=config,
                           torch_weights=True) == ("mlx-text",)


_CODES = {np.dtype(np.uint8): "U8", np.dtype(np.uint32): "U32", np.dtype(np.float32): "F32",
          np.dtype(np.float16): "F16", np.dtype(np.int32): "I32", np.dtype(np.int64): "I64"}


def _write_safetensors(path, tensors):
    header, blobs, offset = {}, [], 0
    for name, array in tensors.items():
        raw = np.ascontiguousarray(array).tobytes()
        header[name] = {"dtype": _CODES[array.dtype], "shape": list(array.shape),
                        "data_offsets": [offset, offset + len(raw)]}
        blobs.append(raw)
        offset += len(raw)
    encoded = json.dumps(header).encode()
    with open(path, "wb") as f:
        f.write(struct.pack("<Q", len(encoded)) + encoded + b"".join(blobs))


LEVELS = {2: [-1.51, -0.45, 0.45, 1.51],
          3: [-2.15, -1.36, -0.75, -0.24, 0.24, 0.75, 1.36, 2.15]}


def _trellis_tensors(rng, name, experts, rows, cols, kbits, n_out=0, cols_out=None,
                     col_scales=False):
    steps = J.STEP_BITS[kbits]
    w = J.words_per_row(cols, steps)
    t = {name + ".jt_packed": rng.integers(0, 2**32, (experts, rows, w),
                                            dtype=np.uint64).astype(np.uint32),
         name + ".jt_scale": rng.uniform(0.01, 0.05, (experts, rows)).astype(np.float32),
         name + ".jt_su": np.sign(rng.standard_normal(cols)).astype(np.float32)}
    width = max(n_out, 1)
    ocol = np.full((experts, width), -1, np.int32)
    if n_out:
        ocol[:] = cols_out if cols_out is not None else rng.choice(cols, (experts, n_out))
    t[name + ".jt_ocol"] = ocol
    t[name + ".jt_wout"] = (rng.standard_normal((experts, rows, width)) * 0.1).astype(np.float16)
    if col_scales:
        t[name + ".jt_cs"] = rng.uniform(0.5, 2, (experts, cols)).astype(np.float32)
    return t


def _codebook_tensors(rng, name, experts, rows, cols, bits):
    return {name + ".tq2_packed": rng.integers(0, 2**32, (experts, rows, cols * bits // 32),
                                               dtype=np.uint64).astype(np.uint32),
            name + ".tq2_scales": rng.uniform(0.01, 0.05, (experts, rows)).astype(np.float16)}


def _bundle(tmp_path, rng, *, gate_up, down, dim=256, inter=128, experts=4):
    """A one-layer JANGHT checkpoint: routed experts in the given modes, one
    affine 4-bit linear, and a 3-shard n-gram table of 20 rows."""
    base = "model.layers.0.mlp.switch_mlp."
    tensors, quant = {}, {"group_size": 64, "bits": 8, "mode": "affine"}
    shared_signs = None
    for proj in ("gate_proj", "up_proj"):
        if gate_up[0] == "jangt":
            t = _trellis_tensors(rng, base + proj, experts, inter, dim, gate_up[1],
                                 n_out=2, cols_out=[5, 130])
            if shared_signs is None:
                shared_signs = t[base + proj + ".jt_su"]
            t[base + proj + ".jt_su"] = shared_signs  # one sign vector per layer
            quant[base + proj] = {"mode": "jangt", "kbits": gate_up[1]}
        else:
            t = _codebook_tensors(rng, base + proj, experts, inter, dim, gate_up[1])
            quant[base + proj] = {"mode": "jangtq2", "bits": gate_up[1], "rotation": "hadamard32"}
        tensors.update(t)
    if down[0] == "jangt":
        t = _trellis_tensors(rng, base + "down_proj", experts, dim, inter, down[1], n_out=2,
                             col_scales=True)
        t[base + "down_proj.jt_ocol"][1, 1] = -1  # a padded slot
        tensors.update(t)
        quant[base + "down_proj"] = {"mode": "jangt", "kbits": down[1]}
    else:
        tensors.update(_codebook_tensors(rng, base + "down_proj", experts, dim, inter, down[1]))
        quant[base + "down_proj"] = {"mode": "jangtq2", "bits": down[1], "rotation": "hadamard32"}
    tensors["language_model.layers.0.self_attn.q_proj.weight"] = np.zeros((8, 64 * 4 // 32), np.uint32)
    tensors["language_model.layers.0.self_attn.q_proj.scales"] = np.ones((8, 1), np.float16)
    tensors["language_model.layers.0.self_attn.q_proj.biases"] = np.zeros((8, 1), np.float16)
    quant["language_model.layers.0.self_attn.q_proj"] = {"bits": 4, "group_size": 64}
    shards = [7, 7, 6]
    for i, rows in enumerate(shards):
        prefix = f"language_model.layers.0.ple.ngram_embedding.shards.{i}"
        tensors[prefix + ".weight"] = rng.integers(0, 2**32, (rows, 4), dtype=np.uint64).astype(np.uint32)
        tensors[prefix + ".scales"] = rng.uniform(0.5, 1, (rows, 1)).astype(np.float16)
        tensors[prefix + ".biases"] = rng.uniform(-1, 1, (rows, 1)).astype(np.float16)
    _write_safetensors(tmp_path / "model-00001-of-00001.safetensors", tensors)
    (tmp_path / "model.safetensors.index.json").write_text(json.dumps(
        {"weight_map": {k: "model-00001-of-00001.safetensors" for k in tensors}}))
    config = {"model_type": "qwen4_moe", "quantization": quant,
              "jang_config": {"format": "jangtq2", "norm_convention": "runtime_plus1_applied"},
              "jangt": {"version": 1, "code": "v2_halfbits", "state_bits": 12,
                        "rotation": "hadamard128-signs"},
              "jangtq": {"version": 2, "packing": "lsb-bitstream", "rotation": "hadamard32",
                         "codebooks": {str(b): {"levels": v} for b, v in LEVELS.items()}}}
    (tmp_path / "config.json").write_text(json.dumps(config))
    return J.Bundle(str(tmp_path)), tensors


def test_bundle_reads_each_projection_in_its_own_mode(tmp_path):
    rng = np.random.default_rng(1)
    bundle, tensors = _bundle(tmp_path, rng, gate_up=("jangt", 1.5), down=("jangtq2", 3))
    gate = bundle.projection(0, "gate_proj")
    down = bundle.projection(0, "down_proj")
    assert (gate.kind, gate.kbits, gate.n_out, gate.rows, gate.cols) == ("jangt", 1.5, 2, 128, 256)
    assert (down.kind, down.bits, down.rows, down.cols) == ("jangtq2", 3, 256, 128)
    name = "model.layers.0.mlp.switch_mlp.gate_proj"
    want = J.decode_trellis(tensors[name + ".jt_packed"][2], 256,
                            J.code_values(J.MULTIPLIERS[1.5]), J.STEP_BITS[1.5])
    assert np.allclose(gate.weights([2])[0], want * tensors[name + ".jt_scale"][2][:, None])
    assert bundle.affine("language_model.layers.0.self_attn.q_proj") == (4, 64)
    assert bundle.affine("language_model.layers.0.mlp.gate") is None


def test_bundle_refuses_an_unknown_trellis_code(tmp_path):
    rng = np.random.default_rng(2)
    _bundle(tmp_path, rng, gate_up=("jangt", 2.0), down=("jangt", 2.0))
    config = json.loads((tmp_path / "config.json").read_text())
    config["jangt"]["state_bits"] = 16
    (tmp_path / "config.json").write_text(json.dumps(config))
    with pytest.raises(ValueError, match="unsupported jangt block"):
        J.Bundle(str(tmp_path))


def test_bundle_refuses_an_unknown_norm_convention(tmp_path):
    rng = np.random.default_rng(2)
    _bundle(tmp_path, rng, gate_up=("jangt", 2.0), down=("jangt", 2.0))
    config = json.loads((tmp_path / "config.json").read_text())
    config["jang_config"]["norm_convention"] = "raw"
    (tmp_path / "config.json").write_text(json.dumps(config))
    with pytest.raises(ValueError, match="norm convention"):
        J.Bundle(str(tmp_path))


def test_ngram_rows_are_affine_4_bit_across_shards(tmp_path):
    rng = np.random.default_rng(4)
    bundle, tensors = _bundle(tmp_path, rng, gate_up=("jangt", 2.0), down=("jangtq2", 2))
    table = J.NGramAffineTable(bundle.files, "language_model.layers.0.ple.ngram_embedding", 3,
                               total_rows=20)
    assert (table.rows, table.width) == (20, 32)
    ids = np.array([[0, 6, 7], [13, 14, 19]])
    got = table.lookup(ids)
    for (r, c), i in np.ndenumerate(ids):
        shard, local = (0, i) if i < 7 else ((1, i - 7) if i < 14 else (2, i - 14))
        p = f"language_model.layers.0.ple.ngram_embedding.shards.{shard}"
        want = J.dequantize_affine(tensors[p + ".weight"][local], tensors[p + ".scales"][local],
                                   tensors[p + ".biases"][local], 4)
        assert np.allclose(got[r, c], want)
    with pytest.raises(ValueError, match="not the 21"):
        J.NGramAffineTable(bundle.files, "language_model.layers.0.ple.ngram_embedding", 3,
                           total_rows=21)
    with pytest.raises(IndexError):
        table.lookup(np.array([20]))


# ---------------------------------------------------------------- MLX


@pytest.fixture
def qwen4_jang():
    mx = pytest.importorskip("mlx.core")
    import importlib.util

    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.path.join(here, "fused_render", "ai", "runners", "mlx_text", "qwen4_jang.py")
    spec = importlib.util.spec_from_file_location("qwen4_jang_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, mx


@pytest.mark.parametrize("backend", ["ops", "numpy"])
def test_mlx_decoders_match_the_numpy_reference(qwen4_jang, tmp_path, backend):
    module, mx = qwen4_jang
    rng = np.random.default_rng(7)
    bundle, _ = _bundle(tmp_path, rng, gate_up=("jangt", 2.5), down=("jangtq2", 3))
    for name in ("gate_proj", "down_proj"):
        proj = bundle.projection(0, name)
        got = np.array(module._Decoder(backend).experts(proj, [3, 1], mx.float32))
        assert np.array_equal(got, proj.weights([3, 1]))


def _silu(v):
    return v / (1 + np.exp(-v))


@pytest.mark.parametrize("gate_up,down", [(("jangt", 1.5), ("jangt", 2.0)),
                                          (("jangt", 1.0), ("jangtq2", 2)),
                                          (("jangtq2", 3), ("jangtq2", 2))])
def test_switch_glu_matches_a_per_slot_float64_reference(qwen4_jang, tmp_path, gate_up, down):
    """Every (token, slot) against the format written out in numpy: rotated
    input (signs, outlier columns masked), decoded rows, outlier weights on
    the raw input, SwiGLU, then the same for down with its column scales."""
    module, mx = qwen4_jang
    rng = np.random.default_rng(9)
    bundle, _ = _bundle(tmp_path, rng, gate_up=gate_up, down=down)
    g, u, d = (bundle.projection(0, p) for p in ("gate_proj", "up_proj", "down_proj"))
    module._DECODER = module._Decoder("numpy")
    layer = module.JangSwitchGLU(g, u, d)
    x = rng.standard_normal((1, 5, 256)).astype(np.float32)
    indices = np.array([[[0, 2], [2, 3], [1, 0], [3, 3], [1, 2]]])
    got = np.array(layer(mx.array(x), mx.array(indices)))
    assert got.shape == (1, 5, 2, 256)

    def project(proj, v, e):
        w = proj.weights([e])[0].astype(np.float64)
        if proj.kind == "jangtq2":
            return w @ J.hadamard_blocks(v, 32)
        live = proj.ocol[e] >= 0
        scale = proj.cs[e] if proj.cs is not None else 1.0
        y = w @ J.hadamard_blocks(v * scale * proj.column_mask()[e], 128, proj.su)
        return y + proj.wout[e][:, live].astype(np.float64) @ v[proj.ocol[e][live]]

    for n in range(5):
        for j in range(2):
            e = indices[0, n, j]
            h = _silu(project(g, x[0, n], e)) * project(u, x[0, n], e)
            want = project(d, h, e)
            assert np.abs(got[0, n, j] - want).max() <= 1e-4 * np.abs(want).max()


def test_expert_cache_evicts_oldest_but_never_this_calls_experts(qwen4_jang, tmp_path):
    module, mx = qwen4_jang
    rng = np.random.default_rng(10)
    bundle, _ = _bundle(tmp_path, rng, gate_up=("jangt", 2.0), down=("jangtq2", 2))
    proj = bundle.projection(0, "gate_proj")
    module._DECODER = module._Decoder("numpy")
    one = 128 * 256 * 4  # one float32 expert
    cache = module.ExpertCache(budget_bytes=2 * one)
    cache.experts(proj, [0, 1], mx.float32)
    out = cache.experts(proj, [3, 2, 1], mx.float32)
    assert np.array_equal(np.array(out), proj.weights([3, 2, 1]))
    assert [k[1] for k in cache._entries] == [3, 2, 1] and cache.used == 3 * one
    cache.experts(proj, [0], mx.float32)
    assert [k[1] for k in cache._entries] == [1, 0] and cache.used == 2 * one


def test_checkpoint_names_map_onto_mlx_vlms_model(qwen4_jang):
    module, _ = qwen4_jang
    assert module._model_path("lm_head.scales") == "language_model.lm_head.scales"
    assert module._model_path("language_model.layers.3.self_attn.q_proj.weight") == \
        "language_model.model.layers.3.self_attn.q_proj.weight"
    assert module._model_path("language_model.layers.1.ple.conv1d_weight") == \
        "language_model.model.layers.1.ple.conv1d.weight"
    assert module._model_path("language_model.layers.1.ple.layer_multipliers") == \
        "language_model.model.layers.1.ple.ple_embedding.layer_multipliers"
    assert module._model_path("visual.blocks.0.attn.qkv.scales") == \
        "vision_tower.blocks.0.attn.qkv.scales"
    for skipped in ("model.layers.0.mlp.switch_mlp.gate_proj.jt_packed", "mtp.fc_hidden.weight",
                    "language_model.layers.1.ple.ngram_embedding.shards.0.weight"):
        assert module._model_path(skipped) is None
    assert module._checkpoint_module("language_model.model.layers.2.mlp.gate") == \
        "language_model.layers.2.mlp.gate"
    assert module._checkpoint_module("language_model.lm_head") == "lm_head"
    assert module._checkpoint_module("vision_tower.merger.linear_fc1") == "visual.merger.linear_fc1"
