"""The trellis checkpoint format (`runners/trellis.py`, D1588), bit for bit.

Every fast decoder is pinned against `decode_row_reference`. That function
reads states off the bit stream one bit at a time, mixes them with the
literal 32-bit arithmetic and maps bytes through the literal level formula,
sharing no code with the table-driven paths. The tapes are random bytes,
because every byte string is a valid tape: the format has no invalid
states, so random tapes exercise every window offset, every step width and
every padding case a real checkpoint can.

The MLX layers (`mlx_text/qwen4_s.py`) are checked against float64 numpy in
the second half, and skip where `mlx` is not installed (CI's interpreter).
They were run on Linux's CPU build of mlx when written. Their Metal kernel
was not: no Mac was available, and D1588 says so.
"""
import json
import os
import struct

import numpy as np
import pytest

from fused_render.ai.runners import trellis as T


def _tapes(rng, rows, cols, bits):
    return rng.integers(0, 256, (rows, T.tape_bytes(cols, bits)), dtype=np.uint8)


# ---------------------------------------------------------------- the format


def test_tape_length_is_a_16_bit_first_state_then_a_symbol_per_later_step():
    # 2048 columns = 1024 states: 16 + 1023 * T bits, rounded up to bytes.
    assert T.tape_bytes(2048, 10) == 1281
    assert T.tape_bytes(2048, 4) == 514
    assert T.tape_bytes(2, 7) == 2  # one state: just its 16 bits
    with pytest.raises(ValueError):
        T.tape_bytes(3, 4)


def test_levels_span_the_documented_range_and_fit_a_byte():
    levels = [T.level(b) for b in range(256)]
    assert min(levels) == -54 and max(levels) == 55
    assert T.PAIR_LEVELS.max() >> 8 <= 109 and (T.PAIR_LEVELS & 0xFF).max() <= 109


def test_the_pair_table_is_the_mix_and_level_map_for_every_state():
    for state in [0, 1, 0x7FFF, 0x8000, 0xFFFF] + list(range(1000, 66000, 977)):
        state &= 0xFFFF
        h = T.fmix(state)
        pair = int(T.PAIR_LEVELS[state])
        assert pair & 0xFF == T.level(h & 0xFF) + 54
        assert pair >> 8 == T.level((h >> 8) & 0xFF) + 54


@pytest.mark.parametrize("bits", range(3, 11))
@pytest.mark.parametrize("cols", [2, 16, 64, 130, 512])
def test_vectorized_decode_is_bit_exact_against_the_reference(bits, cols):
    rng = np.random.default_rng(bits * 1000 + cols)
    tapes = _tapes(rng, 5, cols, bits)
    want = np.stack([T.decode_row_reference(row, cols, bits) for row in tapes])
    assert np.array_equal(T.decode_levels(tapes, cols, bits), want)


def test_all_zero_and_all_one_tapes_decode_to_a_single_repeated_pair():
    # A constant stream holds the same 16-bit window everywhere, the last one
    # included, because the padding past the tape is zeros and an all-zero
    # stream pads with what it already is. All-ones only holds until the
    # padding: the last state's window runs into zeros.
    zeros = T.decode_levels(np.zeros((1, T.tape_bytes(64, 5)), np.uint8), 64, 5)
    assert np.array_equal(zeros[0, 0::2], np.full(32, zeros[0, 0]))
    ones = np.full((1, T.tape_bytes(64, 8)), 0xFF, np.uint8)
    assert np.array_equal(T.decode_levels(ones, 64, 8)[0],
                          T.decode_row_reference(ones[0], 64, 8))


def test_decode_refuses_a_tape_of_the_wrong_length():
    with pytest.raises(ValueError, match="bytes"):
        T.decode_levels(np.zeros((1, 10), np.uint8), 64, 4)


def test_dequantize_centres_each_column_parity_on_its_own_mean():
    levels = np.full((1, 4), 54 + 2, np.uint8)  # level +2 everywhere
    w = T.dequantize(levels, np.array([3.0], np.float32))
    assert np.allclose(w[0, 0::2], 3.0 * (2 - T.MEAN0) / T.RMS)
    assert np.allclose(w[0, 1::2], 3.0 * (2 - T.MEAN1) / T.RMS)


def test_the_integer_plus_parity_split_equals_the_dequantized_product():
    # The identity the MLX path runs on: W_rot x = rowscale * (c L x +
    # d0 sum_even(x) + d1 sum_odd(x)), with L the stored bytes.
    rng = np.random.default_rng(7)
    tapes, scales = _tapes(rng, 8, 64, 6), rng.uniform(0.5, 2, 8).astype(np.float32)
    levels = T.decode_levels(tapes, 64, 6)
    x = rng.standard_normal(64)
    direct = T.dequantize(levels, scales).astype(np.float64) @ x
    split = scales * (T.C * (levels.astype(np.float64) @ x)
                      + T.D0 * x[0::2].sum() + T.D1 * x[1::2].sum())
    assert np.allclose(direct, split, rtol=1e-5)


def test_hadamard_is_orthonormal_once_scaled_and_matches_the_dense_matrix():
    n = 16
    eye = np.eye(n)
    h = T.hadamard(eye)
    assert np.array_equal(h, h.T)
    assert np.allclose(h @ h, n * eye)
    # Sylvester order: H[i, j] = (-1)^popcount(i & j).
    want = np.array([[(-1) ** bin(i & j).count("1") for j in range(n)] for i in range(n)])
    assert np.array_equal(h, want)
    signs = np.where(np.arange(n) % 3, 1.0, -1.0)
    x = np.random.default_rng(1).standard_normal(n)
    assert np.isclose(np.linalg.norm(T.rotate(x, signs)), np.linalg.norm(x))


def test_only_the_order_one_rotation_is_accepted():
    T.check_rotation_order(np.ones((1, 1), np.float32), 512)
    with pytest.raises(ValueError, match="order-1"):
        T.check_rotation_order(np.eye(2, dtype=np.float32), 512)


def test_a_config_is_trellis_by_its_quant_method_or_its_format():
    assert T.is_trellis_checkpoint({"quantization_config": {"quant_method": "qwen4_s"}})
    assert T.is_trellis_checkpoint(
        {"text_config": {"quantization_config": {"format": "qwen4-s-trellis-v1"}}})
    assert not T.is_trellis_checkpoint({"quantization": {"bits": 4, "group_size": 64}})
    assert not T.is_trellis_checkpoint({})


def test_the_mirai_s_layout_routes_to_the_mlx_text_runner():
    """The Hub page offers a repo to whichever runners `formats.loaders` names.
    `trymirai/Qwen4-35B-A3B-S`'s top level (listed off the real snapshot) must
    come back as `mlx-text`, the one runner whose loader reads it."""
    from fused_render.ai.runners import formats

    names = ["config.json", "model-00001-of-00001.safetensors",
             "model.safetensors.index.json", "trellis.safetensors.index.json",
             "trellis-00.safetensors", "trellis-head.safetensors", "tokenizer.json",
             "tokenizer_config.json", "chat_template.jinja", "README.md"]
    config = {"model_type": "qwen4_exp", "vision_config": {}, "image_token_id": 248056,
              "quantization_config": {"quant_method": "qwen4_s", "format": T.FORMAT}}
    assert formats.loaders(repo_id="trymirai/Qwen4-35B-A3B-S", names=names,
                           dirnames=["ngram-int4", "vllm", "assets"], config=config,
                           torch_weights=True) == ("mlx-text",)


# ---------------------------------------------------------------- the files


def _write_safetensors(path, tensors, metadata=None):
    codes = {np.dtype(np.uint8): "U8", np.dtype(np.float32): "F32",
             np.dtype(np.uint16): "BF16"}
    header, blobs, offset = {}, [], 0
    if metadata:
        header["__metadata__"] = metadata
    for name, array in tensors.items():
        raw = np.ascontiguousarray(array).tobytes()
        header[name] = {"dtype": codes[array.dtype], "shape": list(array.shape),
                        "data_offsets": [offset, offset + len(raw)]}
        blobs.append(raw)
        offset += len(raw)
    encoded = json.dumps(header).encode()
    with open(path, "wb") as f:
        f.write(struct.pack("<Q", len(encoded)) + encoded + b"".join(blobs))


def _package(tmp_path, rng):
    """A two-file package: a plain matrix and a 3-expert stack whose experts
    have different step widths, so each slice starts at a different offset."""
    plain = _tapes(rng, 4, 32, 9)
    experts = [_tapes(rng, 6, 16, b) for b in (3, 7, 5)]
    _write_safetensors(tmp_path / "trellis-00.safetensors", {
        "a.weight.trellis": plain.reshape(-1),
        "a.weight.bits": np.array([9], np.uint8),
        "a.weight.scales": rng.uniform(1, 2, (1, 4)).astype(np.float32),
        "rotation.signs.32": np.ones(32, np.float32),
        "rotation.q.32": np.ones((1, 1), np.float32),
    }, {"format": T.FORMAT, "shapes": json.dumps({"a.weight": [1, 4, 32]})})
    _write_safetensors(tmp_path / "trellis-01.safetensors", {
        "b.experts.trellis": np.concatenate([e.reshape(-1) for e in experts]),
        "b.experts.bits": np.array([3, 7, 5], np.uint8),
        "b.experts.scales": rng.uniform(1, 2, (3, 6)).astype(np.float32),
    }, {"format": T.FORMAT, "shapes": json.dumps({"b.experts": [3, 6, 16]})})
    (tmp_path / T.Package.INDEX).write_text(json.dumps({"weight_map": {
        "a.weight.trellis": "trellis-00.safetensors",
        "b.experts.trellis": "trellis-01.safetensors"}}))
    return plain, experts


def test_package_finds_each_slice_by_its_own_step_width(tmp_path):
    rng = np.random.default_rng(3)
    plain, experts = _package(tmp_path, rng)
    package = T.Package(str(tmp_path))
    assert package.shapes == {"a.weight": (1, 4, 32), "b.experts": (3, 6, 16)}
    a = package.matrix("a.weight")
    assert np.array_equal(a.tapes(0), plain)
    assert np.array_equal(a.levels(0), T.decode_levels(plain, 32, 9))
    b = package.matrix("b.experts")
    assert b.bits == [3, 7, 5]
    for e, want in enumerate(experts):
        assert np.array_equal(b.tapes(e), want)
        assert np.array_equal(b.levels(e, block_rows=4), T.decode_levels(want, 16, b.bits[e]))
    assert np.array_equal(package.rotation_signs(32), np.ones(32, np.float32))


def test_package_refuses_tapes_that_do_not_add_up(tmp_path):
    rng = np.random.default_rng(4)
    _package(tmp_path, rng)
    path = tmp_path / "trellis-01.safetensors"
    header, _ = T.read_header(path)
    _write_safetensors(path, {
        "b.experts.trellis": np.zeros(10, np.uint8),
        "b.experts.bits": np.array([3, 7, 5], np.uint8),
        "b.experts.scales": np.ones((3, 6), np.float32),
    }, header["__metadata__"])
    with pytest.raises(ValueError, match="tape bytes"):
        T.Package(str(tmp_path)).matrix("b.experts")


def test_package_refuses_a_file_of_another_format(tmp_path):
    _package(tmp_path, np.random.default_rng(5))
    _write_safetensors(tmp_path / "trellis-00.safetensors",
                       {"x": np.zeros(1, np.uint8)}, {"format": "mlx", "shapes": "{}"})
    with pytest.raises(ValueError, match="trellis-v1"):
        T.Package(str(tmp_path))


def _bf16(values):
    return (np.asarray(values, np.float32).view(np.uint32) >> 16).astype(np.uint16)


def test_ngram_rows_unpack_low_nibble_first_and_scale_around_7_5(tmp_path):
    shard_rows, width = 3, 8
    for s in range(2):
        codes = np.arange(shard_rows * width // 2, dtype=np.uint8).reshape(shard_rows, -1)
        codes = (codes + 17 * s).astype(np.uint8)
        _write_safetensors(tmp_path / f"shard_{s:03d}.safetensors", {
            "codes": codes, "scales": _bf16([0.5, 1.0, 2.0])})
    table = T.NGramInt4Table(str(tmp_path), total_rows=6)
    rows = table.lookup(np.array([[4, 0]]))
    assert rows.shape == (1, 2, width)
    byte = (1 * width // 2 + 0 + 17) & 0xFF  # shard 1, row 1, first byte
    assert rows[0, 0, 0] == 1.0 * ((byte & 15) - 7.5)
    assert rows[0, 0, 1] == 1.0 * ((byte >> 4) - 7.5)
    assert rows[0, 1, 0] == 0.5 * (0 - 7.5)
    with pytest.raises(IndexError):
        table.lookup(np.array([6]))
    with pytest.raises(ValueError, match="rows"):
        T.NGramInt4Table(str(tmp_path), total_rows=7)


# ---------------------------------------------------------------- MLX layers


class _FakeMatrix:
    """A `trellis.Matrix` in memory: the attributes the MLX layers read."""

    def __init__(self, rng, name, rows, cols, bits):
        self.name, self.experts, self.rows, self.cols = name, len(bits), rows, cols
        self.bits = list(bits)
        self._tapes = [_tapes(rng, rows, cols, b) for b in bits]
        self.scales = rng.uniform(0.5, 2, (len(bits), rows)).astype(np.float32)

    def tapes(self, e=0):
        return self._tapes[e]

    def levels(self, e=0):
        return T.decode_levels(self._tapes[e], self.cols, self.bits[e])

    def dense(self, e):
        return T.dequantize(self.levels(e), self.scales[e]).astype(np.float64)


@pytest.fixture
def qwen4_s():
    mx = pytest.importorskip("mlx.core")
    import importlib.util

    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.path.join(here, "fused_render", "ai", "runners", "mlx_text", "qwen4_s.py")
    spec = importlib.util.spec_from_file_location("qwen4_s_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, mx


@pytest.mark.parametrize("backend", ["ops", "numpy"])
def test_mlx_decoders_are_bit_exact_against_the_reference(qwen4_s, backend):
    module, mx = qwen4_s
    rng = np.random.default_rng(11)
    matrix = _FakeMatrix(rng, "m", 7, 96, [3, 8, 10])
    decoded = np.array(module._Decoder(backend).experts(matrix, [2, 0]))
    for i, e in enumerate([2, 0]):
        want = np.stack([T.decode_row_reference(r, 96, matrix.bits[e]) for r in matrix.tapes(e)])
        assert np.array_equal(decoded[i], want)


def test_trellis_linear_is_the_dequantized_matrix_applied_to_the_rotated_input(qwen4_s):
    module, mx = qwen4_s
    rng = np.random.default_rng(12)
    matrix = _FakeMatrix(rng, "m", 64, 256, [7])
    signs = np.sign(rng.standard_normal(256)).astype(np.float32)
    layer = module.TrellisLinear(matrix.levels(0), matrix.scales[0], signs)
    x = rng.standard_normal((2, 3, 256)).astype(np.float32)
    want = T.rotate(x, signs) @ matrix.dense(0).T
    got = np.array(layer(mx.array(x)))
    assert np.abs(got - want).max() <= 1e-5 * np.abs(want).max()


def test_trellis_experts_match_a_per_pair_reference(qwen4_s):
    module, mx = qwen4_s
    rng = np.random.default_rng(13)
    dim, inter = 128, 128
    gate_up = _FakeMatrix(rng, "gu", 2 * inter, dim, [3, 4, 9, 5])
    down = _FakeMatrix(rng, "dn", dim, inter, [6, 4, 3, 10])
    s_in = np.sign(rng.standard_normal(dim)).astype(np.float32)
    s_mid = np.sign(rng.standard_normal(inter)).astype(np.float32)
    module._DECODER = module._Decoder("numpy")
    layer = module.TrellisSwitchGLU(gate_up, down, s_in, s_mid)
    x = rng.standard_normal((1, 4, dim)).astype(np.float32)
    indices = np.array([[[0, 2], [2, 3], [1, 0], [3, 3]]])
    got = np.array(layer(mx.array(x), mx.array(indices)))
    assert got.shape == (1, 4, 2, dim)
    for n in range(4):
        for j in range(2):
            e = indices[0, n, j]
            h = gate_up.dense(e) @ T.rotate(x[0, n], s_in)
            act = (h[:inter] / (1 + np.exp(-h[:inter]))) * h[inter:]
            act = np.array(mx.array(act.astype(np.float32)).astype(mx.bfloat16)
                           .astype(mx.float32))  # the bf16 rounding the layer does
            want = down.dense(e) @ T.rotate(act, s_mid)
            assert np.abs(got[0, n, j] - want).max() <= 1e-4 * np.abs(want).max()


def test_expert_cache_evicts_oldest_but_never_this_calls_experts(qwen4_s):
    module, mx = qwen4_s
    rng = np.random.default_rng(14)
    matrix = _FakeMatrix(rng, "m", 4, 16, [4] * 5)
    module._DECODER = module._Decoder("numpy")
    cache = module.ExpertCache(budget_bytes=2 * 4 * 16)
    cache.experts(matrix, [0, 1])
    got = np.array(cache.experts(matrix, [2, 3, 4]))  # over budget, but all three needed
    assert [k[1] for k in cache._entries] == [2, 3, 4]
    assert np.array_equal(got[2], matrix.levels(4))
    cache.experts(matrix, [2])  # 2 becomes newest; 3, now oldest, goes
    assert [k[1] for k in cache._entries] == [4, 2]
    assert cache.used == 2 * 4 * 16


def test_module_paths_follow_mlx_vlms_names(qwen4_s):
    module, _ = qwen4_s
    assert module._module_path("lm_head.weight") == ("language_model.lm_head", "linear")
    assert module._module_path(
        "model.language_model.layers.3.self_attn.q_proj.weight"
    ) == ("language_model.model.layers.3.self_attn.q_proj", "linear")
    assert module._module_path(
        "model.language_model.layers.0.mlp.experts.down_proj"
    ) == ("language_model.model.layers.0.mlp.switch_mlp", "experts")
    with pytest.raises(ValueError):
        module._module_path("mtp.layers.0.mlp.experts.down_proj")
