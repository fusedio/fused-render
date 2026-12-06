"""Reading trellis-coded checkpoints (`qwen4-s-trellis-v1`) without a GPU.

stdlib + numpy only, so the format is tested in fused-render's own interpreter
and in CI. The MLX layers that run a model built from it live beside the runner
that loads them (`mlx_text/qwen4_s.py`) and import this module for everything
format-shaped. D1588 records why.

The format (written from the checkpoint and checked against it, D1588)
-----------------------------------------------------------------------

A *matrix* is stored as ``E`` stacked ``rows x cols`` slices (``E`` is 1 for a
plain linear and the expert count for a routed-expert stack), under one name
``N`` in a ``trellis-*.safetensors`` file:

* ``N.trellis``: ``U8 [total]``, every slice's row tapes back to back;
* ``N.bits``: ``U8 [E]``, the step width ``T`` of each slice (3..10 seen);
* ``N.scales``: ``F32 [E, rows]``, one scale per row;
* the file's ``__metadata__["shapes"]``: JSON ``{N: [E, rows, cols]}``.

Each row is a path through a 16-bit state machine with ``cols / 2`` steps. Its
tape is an MSB-first bit stream: the first state in 16 bits, then one ``T``-bit
symbol per later step. A state is the 16-bit window that starts at bit ``t*T``,
so consecutive states overlap by ``16 - T`` bits (QTIP's "bitshift trellis").
A row's tape is ``tape_bytes(cols, T)`` bytes long, so slice ``e`` starts at the
sum of the previous slices' ``rows * tape_bytes(cols, T_e)``.

State ``s`` emits two adjacent columns ``2t`` and ``2t+1``. It goes through a
32-bit integer mix (``fmix``, in the murmur3 finalizer's family). The mix's
low byte gives column ``2t`` and its next byte gives column ``2t+1``, each
through ``level``, a fixed byte-to-integer map onto ``-54..55``:

    w_rot[r, 2t+j] = scale[r] * (level_j - MEAN_j) / RMS

The two per-parity means centre the codebook. The weights live in a rotated
basis: ``y = W x = W_rot (R x)``, where ``R x = H_n (signs * x) / sqrt(n)``,
``H_n`` is the Sylvester Hadamard matrix of order ``n = cols`` and ``signs`` is
the file's ``rotation.signs.{n}`` (±1). ``rotation.q.{n}`` is a further
``m x m`` factor, ``R = kron(H_{n/m}, Q)``. Every shipped matrix has ``m = 1``,
and this reader refuses anything else rather than guessing its index order.

Two derived facts every fast path here relies on:

* The two levels a state emits depend only on the 16-bit state, so
  ``PAIR_LEVELS[state]`` (65,536 entries) replaces the mix and both level
  lookups. ``decode_levels`` is one window extraction and one table gather;
  the bit-exact tests pin it against the literal per-bit reference.
* ``W_rot @ x`` splits into an integer part and a parity part:
  ``scale * (c * sum_k L_k x_k + d0 * sum_even(x) + d1 * sum_odd(x))``, where
  ``L = level + 54`` is a byte in ``0..109``, ``c = 1/RMS`` and
  ``d_j = -(MEAN_j + 54)/RMS``. The integer part is an 8-bit affine matrix
  with scale ``c * scale[r]`` and zero bias, which MLX's ``quantized_matmul``
  runs natively. The parity part costs two sums per token.

The n-gram table (``ngram-int4/shard_XXX.safetensors``)
--------------------------------------------------------

The Qwen4 per-layer n-gram embedding has 160M rows, and its 4-bit form is
still 9.9 GB, so it is read straight from disk. Each shard holds ``codes``
(``U8 [rows, width/2]``, byte ``k`` packing code ``2k`` in the low nibble and
``2k+1`` in the high one) and ``scales`` (``BF16 [rows]``). A row's value is
``scale * (code - 7.5)``. Shards split the rows the way mlx-vlm's
``ShardedEmbedding`` does: ``divmod(total, shards)``, with the first
``remainder`` shards one row longer.
"""

import json
import os
import struct

import numpy as np

try:  # the server and tests reach this as a package, a runner by sys.path
    from fused_render.ai.runners import formats
except ImportError:  # a runner's venv: `runners/` is on sys.path
    import formats

#: Spelled once, in `formats` (stdlib-only, shared with the server).
FORMAT = formats.TRELLIS_FORMAT
is_trellis_checkpoint = formats.is_trellis_checkpoint

MEAN0 = np.float32(1.5769348)
MEAN1 = np.float32(1.4910126)
RMS = np.float32(19.183672)
LEVEL_OFFSET = 54

#: ``c`` and ``d_j`` of the module docstring's split.
C = np.float32(1.0) / RMS
D0 = -(MEAN0 + np.float32(LEVEL_OFFSET)) / RMS
D1 = -(MEAN1 + np.float32(LEVEL_OFFSET)) / RMS

_M32 = 0xFFFFFFFF


def fmix(state):
    """The 32-bit state mix (one state, plain Python int)."""
    x = (state * 0xCFCCB83F + 0x584B4AA3) & _M32
    x ^= x >> 16
    x = (x * 0x85EBCA6B) & _M32
    return x ^ (x >> 16)


def level(byte):
    """A mix byte's codebook level, ``-54..55``: the 2-bit fields' sum, then a
    low-nibble dither."""
    fields = (byte & 3) + ((byte >> 2) & 3) + ((byte >> 4) & 3) + ((byte >> 6) & 3)
    return 8 * fields + ((3 * (byte & 15)) & 15) - LEVEL_OFFSET


def _pair_levels():
    states = np.arange(1 << 16, dtype=np.uint32)
    x = states * np.uint32(0xCFCCB83F) + np.uint32(0x584B4AA3)
    x ^= x >> np.uint32(16)
    x *= np.uint32(0x85EBCA6B)
    x ^= x >> np.uint32(16)
    lut = np.array([level(b) + LEVEL_OFFSET for b in range(256)], dtype=np.uint16)
    return lut[x & 0xFF] | (lut[(x >> np.uint32(8)) & 0xFF] << np.uint16(8))


#: ``state -> L(2t) | L(2t+1) << 8`` with ``L = level + 54``: little-endian, so
#: a ``uint16`` array of these, viewed as bytes, is the row's levels in order.
PAIR_LEVELS = _pair_levels()


def tape_bytes(cols, bits):
    """Bytes in one row's tape: a 16-bit first state, then a symbol per step."""
    if cols % 2 or cols < 2:
        raise ValueError(f"a trellis row has an even column count, not {cols}")
    return (16 + (cols // 2 - 1) * bits + 7) // 8


def state_offsets(cols, bits):
    """Per step ``t``: the byte its 16-bit window starts in, and the right shift
    that window then needs. The window reads three bytes ``byte..byte+2``, the
    last of which can be one past a row's tape (``decode_levels`` pads it)."""
    bit = np.arange(cols // 2, dtype=np.int64) * bits
    return (bit >> 3).astype(np.int32), (8 - (bit & 7)).astype(np.uint32)


# ---------------------------------------------------------------- decoding


def decode_row_reference(tape, cols, bits):
    """One row, the literal way: read each state off the bit stream bit by bit,
    mix it, look both bytes up. Slow on purpose: it is the definition the fast
    paths are tested against, and shares no code with them."""
    stream = "".join(f"{byte:08b}" for byte in bytes(tape))
    out = []
    for t in range(cols // 2):
        state = int(stream[t * bits:t * bits + 16].ljust(16, "0"), 2)
        h = fmix(state)
        out.append(level(h & 0xFF) + LEVEL_OFFSET)
        out.append(level((h >> 8) & 0xFF) + LEVEL_OFFSET)
    return np.array(out, dtype=np.uint8)


def decode_levels(tapes, cols, bits):
    """``[rows, tape_bytes]`` uint8 tapes -> ``[rows, cols]`` uint8 ``level+54``.

    Vectorized: every state's window comes out of three gathered bytes, and
    ``PAIR_LEVELS`` does the rest. Memory is ~6 bytes per weight of scratch, so
    a caller decoding a large matrix does it in row blocks."""
    tapes = np.asarray(tapes, dtype=np.uint8)
    rows, width = tapes.shape
    if width != tape_bytes(cols, bits):
        raise ValueError(f"a {cols}-column row at {bits} bits is "
                         f"{tape_bytes(cols, bits)} bytes, not {width}")
    padded = np.zeros((rows, width + 2), dtype=np.uint32)
    padded[:, :width] = tapes
    start, shift = state_offsets(cols, bits)
    window = (padded[:, start] << 16) | (padded[:, start + 1] << 8) | padded[:, start + 2]
    states = (window >> shift) & 0xFFFF
    pairs = np.ascontiguousarray(PAIR_LEVELS[states])
    return pairs.view(np.uint8).reshape(rows, cols)


def dequantize(levels, scales):
    """``level+54`` bytes and per-row scales -> float32 rotated weights."""
    levels = np.asarray(levels, dtype=np.float32) - LEVEL_OFFSET
    means = np.where(np.arange(levels.shape[-1]) % 2 == 0, MEAN0, MEAN1).astype(np.float32)
    return np.asarray(scales, dtype=np.float32)[..., None] * (levels - means) / RMS


# ---------------------------------------------------------------- rotation


def hadamard(x):
    """Unnormalized Sylvester Hadamard transform over the last axis (``H_n x``),
    the plain butterfly. A reference, not a fast path."""
    x = np.array(x, dtype=np.float64)
    n = x.shape[-1]
    if n & (n - 1):
        raise ValueError(f"a Sylvester Hadamard order is a power of two, not {n}")
    h = 1
    while h < n:
        x = x.reshape(*x.shape[:-1], n // (2 * h), 2, h)
        a, b = x[..., 0, :], x[..., 1, :]
        x = np.stack([a + b, a - b], axis=-2).reshape(*x.shape[:-3], n)
        h *= 2
    return x


def rotate(x, signs):
    """``R x``: the input side of every stored matrix."""
    signs = np.asarray(signs, dtype=np.float64)
    return hadamard(np.asarray(x, dtype=np.float64) * signs) / np.sqrt(signs.shape[0])


def check_rotation_order(q, cols):
    """The format allows ``R = kron(H_{n/m}, Q)``; this reader handles
    ``m = 1``, the only one shipped. Called once per rotation at load so a
    future checkpoint with ``m > 1`` refuses rather than decodes wrongly."""
    q = np.asarray(q)
    if q.shape != (1, 1) or float(q.reshape(-1)[0]) != 1.0:
        raise ValueError(f"rotation.q.{cols} is {q.shape} {q.reshape(-1)[:4]}, and "
                         "only the order-1 rotation (Q = [[1]]) is supported")


# ---------------------------------------------------------------- files


_DTYPES = {"U8": np.uint8, "U32": np.uint32, "F32": np.float32, "BF16": np.uint16, "F16": np.float16,
           "I32": np.int32, "I64": np.int64}


def read_header(path):
    """A safetensors file's header and the byte offset its data starts at."""
    with open(path, "rb") as f:
        (size,) = struct.unpack("<Q", f.read(8))
        header = json.loads(f.read(size))
    return header, 8 + size


def bf16_to_float32(raw):
    """A ``uint16`` view of bfloat16 values -> float32 (numpy has no bf16)."""
    return (np.asarray(raw, dtype=np.uint16).astype(np.uint32) << 16).view(np.float32)


class SafetensorsMap:
    """Every tensor of one file as a read-only ``np.memmap`` view: nothing is
    read until a slice of it is. BF16 comes back as raw ``uint16``."""

    def __init__(self, path):
        self.path = path
        header, self._base = read_header(path)
        self.metadata = header.pop("__metadata__", {}) or {}
        self.entries = header
        self._map = np.memmap(path, dtype=np.uint8, mode="r")

    def __contains__(self, name):
        return name in self.entries

    def get(self, name):
        entry = self.entries[name]
        start, end = entry["data_offsets"]
        dtype = _DTYPES[entry["dtype"]]
        raw = self._map[self._base + start:self._base + end]
        return raw.view(dtype).reshape(entry["shape"])


class Matrix:
    """One stored matrix or expert stack: tapes still on disk, the small
    tensors (bits, scales) read."""

    def __init__(self, name, file, experts, rows, cols):
        self.name, self.experts, self.rows, self.cols = name, experts, rows, cols
        self._tapes = file.get(f"{name}.trellis")
        self.bits = [int(b) for b in file.get(f"{name}.bits")]
        self.scales = np.array(file.get(f"{name}.scales"), dtype=np.float32)
        if len(self.bits) != experts or self.scales.shape != (experts, rows):
            raise ValueError(f"{name}: bits/scales do not match its shape "
                             f"[{experts}, {rows}, {cols}]")
        sizes = [rows * tape_bytes(cols, b) for b in self.bits]
        if sum(sizes) != self._tapes.shape[0]:
            raise ValueError(f"{name}: {self._tapes.shape[0]} tape bytes, but its "
                             f"shape and bits need {sum(sizes)}")
        self.offsets = np.concatenate([[0], np.cumsum(sizes)]).astype(np.int64)

    @property
    def nbytes(self):
        return int(self.offsets[-1])

    def tapes(self, expert=0):
        """Slice ``expert``'s ``[rows, tape_bytes]`` tapes (a memmap view)."""
        start, end = self.offsets[expert], self.offsets[expert + 1]
        return self._tapes[start:end].reshape(self.rows, -1)

    def levels(self, expert=0, block_rows=4096):
        """Slice ``expert`` decoded to ``[rows, cols]`` ``level+54`` bytes."""
        tapes = self.tapes(expert)
        out = np.empty((self.rows, self.cols), dtype=np.uint8)
        for r in range(0, self.rows, block_rows):
            out[r:r + block_rows] = decode_levels(tapes[r:r + block_rows], self.cols,
                                                  self.bits[expert])
        return out


class Package:
    """The trellis half of a checkpoint directory: which matrix lives in which
    file, and each one's shape. Opening reads headers only."""

    INDEX = "trellis.safetensors.index.json"

    def __init__(self, directory):
        self.directory = directory
        with open(os.path.join(directory, self.INDEX)) as f:
            weight_map = json.load(f)["weight_map"]
        self._files = {}
        self.shapes = {}
        self._where = {}
        for file in sorted(set(weight_map.values())):
            mapped = SafetensorsMap(os.path.join(directory, file))
            if mapped.metadata.get("format") != FORMAT:
                raise ValueError(f"{file} is {mapped.metadata.get('format')!r}, "
                                 f"not {FORMAT!r}")
            self._files[file] = mapped
            for name, shape in json.loads(mapped.metadata["shapes"]).items():
                self.shapes[name] = tuple(int(v) for v in shape)
                self._where[name] = mapped
        self._rotations = {}

    def __contains__(self, name):
        return name in self.shapes

    def matrix(self, name):
        experts, rows, cols = self.shapes[name]
        return Matrix(name, self._where[name], experts, rows, cols)

    def rotation_signs(self, cols):
        """``rotation.signs.{cols}`` as float32, after checking its ``Q``."""
        if cols not in self._rotations:
            for file in self._files.values():
                if f"rotation.signs.{cols}" in file:
                    check_rotation_order(file.get(f"rotation.q.{cols}"), cols)
                    self._rotations[cols] = np.array(file.get(f"rotation.signs.{cols}"),
                                                     dtype=np.float32)
                    break
            else:
                raise KeyError(f"no rotation.signs.{cols} in {self.directory}")
        return self._rotations[cols]


# ---------------------------------------------------------------- n-gram table


class NGramInt4Table:
    """The 4-bit n-gram rows, read from disk on lookup (memmapped shards)."""

    def __init__(self, directory, total_rows=None):
        names = sorted(n for n in os.listdir(directory)
                       if n.startswith("shard_") and n.endswith(".safetensors"))
        if not names:
            raise FileNotFoundError(f"no shard_*.safetensors in {directory}")
        self._codes, self._scales = [], []
        for n in names:
            mapped = SafetensorsMap(os.path.join(directory, n))
            self._codes.append(mapped.get("codes"))
            self._scales.append(mapped.get("scales"))
        sizes = [c.shape[0] for c in self._codes]
        self.width = 2 * self._codes[0].shape[1]
        self.offsets = np.concatenate([[0], np.cumsum(sizes)]).astype(np.int64)
        self.rows = int(self.offsets[-1])
        if total_rows is not None:
            base, rem = divmod(total_rows, len(names))
            want = [base + (1 if i < rem else 0) for i in range(len(names))]
            if sizes != want or total_rows != self.rows:
                raise ValueError(f"the n-gram shards hold {self.rows} rows split "
                                 f"{sizes[:3]}..., not the {total_rows} the model "
                                 "config asks for")

    def lookup(self, ids):
        """int ids of any shape -> float32 ``[*shape, width]``."""
        ids = np.asarray(ids, dtype=np.int64)
        flat = ids.reshape(-1)
        if flat.size and (flat.min() < 0 or flat.max() >= self.rows):
            raise IndexError("n-gram id outside the table")
        out = np.empty((flat.size, self.width), dtype=np.float32)
        shard = np.searchsorted(self.offsets, flat, side="right") - 1
        for s in np.unique(shard):
            where = np.nonzero(shard == s)[0]
            local = flat[where] - self.offsets[s]
            order = np.argsort(local)  # sequential-ish reads off the memmap
            rows = local[order]
            packed = np.asarray(self._codes[s][rows])
            codes = np.empty((rows.size, self.width), dtype=np.float32)
            codes[:, 0::2] = packed & 0x0F
            codes[:, 1::2] = packed >> 4
            scales = bf16_to_float32(self._scales[s][rows])
            out[where[order]] = scales[:, None] * (codes - np.float32(7.5))
        return out.reshape(*ids.shape, self.width)
