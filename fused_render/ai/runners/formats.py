"""What each backend's WEIGHTS look like on disk, written once (SPEC §40).

A repo belongs to a BACKEND, not to a capability — three mutually unloadable
formats of Whisper are the standing proof, and `catalog.py` is keyed by runner
for the same reason. Every runner therefore checks the format by NAME before it
imports anything, so that a repo in the wrong shape produces a sentence naming
the format you have and the format this runner needs, rather than whatever
`FileNotFoundError` the library happens to raise.

Those checks used to be a constant apiece inside each `worker.py`. This module
is where they live now, because a SECOND reader appeared: the AI Models page
puts an engine tag on every cached repo, and the one thing that tag must never
do is promise a load the runner then refuses. Two copies of "what a CTranslate2
repo looks like" is exactly how that promise breaks.

**Stdlib only, and no import of `fused_render`.** It is imported by every
runner's own interpreter — which is a separate venv with the app's package
deliberately not on its path (see `supervisor._child_env`) — through the same
`sys.path` insert that reaches `worker_base`. The server reaches it as
`fused_render.ai.runners.formats`. Both readings must work, so nothing here may
import anything either side does not already have.

Runner CODES appear here as bare strings rather than as an import from
`registry`, for that same reason. `test_ai_formats.py` asserts every code this
module names is a registered runner, which is the drift this would otherwise
invite.
"""

from __future__ import annotations

import fnmatch
import os
import re
import struct

#: CTranslate2 writes one `model.bin` beside a plain-JSON config. Checked by
#: name because the loader's own failure is `Unable to open file 'model.bin'`,
#: which does not tell a user their download was the wrong FORMAT.
CT2_WEIGHTS = "model.bin"

#: An MLX conversion of Whisper, in the two spellings that are DISTINCT — no
#: other format on the Hub calls a file `weights.npz` or `weights.safetensors`,
#: so either name alone settles it. `mlx_whisper.load_models` itself looks for
#: `model.safetensors` first, then these two — but `model.safetensors` is the
#: filename every transformers repo carries, so that third spelling is only
#: evidence TOGETHER with a whisper-shaped config (see
#: `is_mlx_whisper_snapshot`). mlx-community publishes all three: `weights.npz`
#: on most conversions, `weights.safetensors` on the large-v3-turbo era, and
#: `model.safetensors` on the newer quantized re-uploads (whisper-tiny.en-8bit).
MLX_WHISPER_WEIGHTS = ("weights.npz", "weights.safetensors")

#: …and the third spelling, shared with every transformers repo on the Hub.
MLX_WHISPER_SHARED_WEIGHTS = "model.safetensors"

#: What an MLX whisper `config.json` is: the OpenAI `ModelDimensions` fields,
#: verbatim. A transformers Whisper config spells the same facts as
#: `num_mel_bins`/`d_model`/`encoder_layers` and a NeMo config has `target`, so
#: these keys appear together nowhere else. Two are required rather than one so
#: a stray `n_vocab` in some other config cannot claim a repo alone.
MLX_WHISPER_CONFIG_KEYS = ("n_mels", "n_audio_ctx", "n_vocab")

#: An MLX conversion of a NeMo Parakeet model — the single file the withdrawn
#: `parakeet-mlx` runner used to load (D406). Nothing distinguishing on its
#: own: it is the name every transformers repo on the Hub carries, which is
#: exactly why the config below has to be read too. Still checked so a
#: Parakeet snapshot is recognised as unloadable rather than mistaken for a
#: text checkpoint — see `is_parakeet_checkpoint` and the early return in
#: `loaders()`.
PARAKEET_WEIGHTS = "model.safetensors"

#: …and what DOES distinguish one. A Parakeet snapshot's `config.json` is
#: NeMo's training config, not a transformers one, and it names the class the
#: weights came out of in `target` — which is what `parakeet_mlx.from_config`
#: dispatched on before the runner was withdrawn (D406). The prefix is
#: narrowed to `…asr.models.` deliberately: NeMo also ships TTS and LLM
#: collections that no runner here loads either, so a check on the word
#: "nemo" would offer a Load button for a speech SYNTHESIS repo and fail
#: inside a library that never had a chance.
NEMO_ASR_TARGET = "nemo.collections.asr.models."

# ---------------------------------------------------------------- download scopes
#
# A Hub repo often publishes ONE set of weights in several formats, and a bare
# `download_snapshot(model_id)` fetches every one of them — 2-3x the bytes the
# engine reads. What each runner's `download()` passes to `download_snapshot` is
# written here, once, next to the format checks that say what each engine opens.
# (Stdlib-only, like the rest of this module: these are plain tuples of `fnmatch`
# patterns, matched against the path relative to the repo root, where `*` crosses
# `/` — see `worker_base.selects`.)
#
# **An IGNORE list where the engine's file set is open-ended, an ALLOW list only
# where it is closed.** An MLX text/vision model reads arbitrary configs,
# tokenizers, processors, chat templates and `trust_remote_code` modules, so
# naming what it needs would drop something the next architecture wants. What it
# can NEVER read is knowable, and that is what is listed.
#
# **Nothing here ignores a file that could be the only copy of weights the engine
# can load.** `*.bin` is deliberately NOT a pattern: CTranslate2's weights ARE
# `model.bin`, and ignoring a bare `.bin` anywhere would be one refactor away from
# deleting them. The `.bin` patterns below are the PyTorch spellings by name.

#: Formats no MLX engine (mlx-lm, mlx-vlm, mlx-embeddings, mflux, mlx-audio,
#: ltx-2-mlx) ever opens — they glob `*.safetensors` (or `.npz`) and nothing
#: else, so a repo whose only weights were one of these could not load here
#: anyway and skipping them costs nothing. PyTorch pickles (`pytorch_model*.bin`,
#: `*.pt`, `*.pth`, `training_args.bin`), Flax `.msgpack`, TF `.h5`/`.tflite`,
#: Rust `.ot`, ONNX and OpenVINO exports, GGUF, and the `original/` folder Meta
#: ships beside the HF files (a consolidated `.pth` plus a second copy of the
#: tokenizer — the loaders read the root-level ones).
MLX_IGNORE = (
    "pytorch_model*.bin", "training_args.bin", "*.pt", "*.pth",
    "*.msgpack", "*.h5", "*.tflite", "*.ot", "*.onnx", "*.onnx_data", "*.gguf",
    "onnx/*", "openvino/*", "original/*",
)

#: faster-whisper's OWN `download_model` allow list, verbatim — the files
#: `WhisperModel` opens, and a closed set. Includes `model.bin`, which is why this
#: is an allow list and not `MLX_IGNORE`'s sibling: a Systran repo also carries
#: `README.md` and, on some, a transformers-format copy of the same model.
CT2_FILES = ("config.json", "preprocessor_config.json", CT2_WEIGHTS,
             "tokenizer.json", "vocabulary.*")

#: The sherpa-onnx NeMo transducer export of Parakeet TDT
#: (`csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`): three int8 graphs
#: and a token table. The `faster-whisper` runner reads it as its SECOND format
#: (D1423), beside the CTranslate2 one, because its venv already carries
#: sherpa-onnx for diarization. Closed set, so an allow list — and it leaves out
#: `test_wavs/`, which is most of the repo's file count and none of its use.
SHERPA_TRANSDUCER_FILES = ("encoder.int8.onnx", "decoder.int8.onnx",
                           "joiner.int8.onnx", "tokens.txt")

#: What `mlx_whisper.load_model` opens: `config.json` and one of the three weight
#: spellings (see `MLX_WHISPER_WEIGHTS`). The tokenizer ships inside the package,
#: so nothing else in the repo is read.
MLX_WHISPER_FILES = ("config.json",) + MLX_WHISPER_WEIGHTS + (MLX_WHISPER_SHARED_WEIGHTS,)

#: What a diffusers `from_pretrained` never opens in a repo that is not one of the
#: curated recipes: other frameworks' copies of the same components. Torch weights
#: (`.safetensors`, `.bin`, and `.fp16` variants) are all left alone — which of
#: two torch spellings gets read depends on the listing, and a listing is not
#: available to the offline cache check that has to reproduce this scope.
DIFFUSERS_IGNORE = (
    "*.msgpack", "*.h5", "*.tflite", "*.ot", "*.onnx", "*.onnx_data", "*.gguf",
    "onnx/*", "openvino/*",
)

#: What an mflux-readable snapshot always has: component subfolders of MLX
#: safetensors, rather than the single-file layout diffusers writes.
MFLUX_COMPONENTS = ("transformer", "text_encoder", "vae")

#: What a MiniMax-H3 snapshot always has at its ROOT: the `FL2VA/`
#: checkpoint tree. **No runner reads this layout any more** — D468 dropped
#: `h3-video` — but the signal is still load-bearing, for the same reason
#: D406's withdrawn Parakeet runner left its own check standing: the real
#: repo (`MiniMaxAI/MiniMax-H3`) ALSO carries a root-level
#: `model_index.json` — h3.c's own bookkeeping file, not a diffusers
#: pipeline manifest — so this check has to run, and RETURN, before the
#: `DIFFUSERS_INDEX` check below, or a snapshot somebody already fetched
#: would be mislabelled as a diffusers-loadable repo and the page would
#: offer a Load button that opens on a layout diffusers cannot read.
H3_COMPONENT = "FL2VA"

#: `dgrauet/ltx-2.3-mlx-q4`'s own manifest file (mlx-forge's split-conversion
#: bookkeeping, not something any pipeline reads) — VERIFIED present at the
#: root of both curated LTX-2.3 repos (2026-08-23) beside the transformer
#: files `has_ltx_split_layout` also checks for. Paired with a
#: `transformer-*` safetensors name rather than trusted alone: a directory of
#: safetensors otherwise says nothing about the modality (this file's own
#: rule for why `mlx-text` is not in `DECISIVE`), and a manifest name alone
#: is a thinner claim than this codebase usually accepts for "this repo IS a
#: specific thing" — see `is_mlx_whisper_snapshot`'s own two-signal shape for
#: the same argument made about a different format.
LTX_SPLIT_MANIFEST = "split_model.json"

#: Repo id -> the mflux VARIANT class that loads it and the model config that
#: describes it. mflux has no `AutoPipeline`, and the variant and its config are
#: two arguments nothing can guess, so an unknown repo is refused with a
#: sentence rather than attempted.
#:
#: Here rather than in the worker because it is the OTHER half of "can mflux
#: load this": the components can be perfect and the repo still unbuildable,
#: and a card that showed the engine off the layout alone would offer a Load
#: for every MLX diffusion repo on the Hub.
#:
#: `vae` names the AUTOENCODER the conversion was made from, which is the key
#: `preview.PROJECTIONS` is indexed by. It is a class name out of diffusers and
#: mflux has no such class, so it can look like a stray fact in an MLX table —
#: it is not. The two image runners have to reach ONE row of ONE projection
#: table (a page must not be able to tell which engine rendered for it), the
#: torch one reads it off `type(pipe.vae).__name__`, and this side has no
#: equivalent to read: an mflux conversion carries the same latent space as the
#: repo it was converted from, and only this table knows which repo that was.
#: Verified rather than assumed — `bn.running_mean`/`running_var` are
#: bit-identical between the two repos (max|diff| = 0.0). A variant with no
#: `vae` simply gets no preview.
#: **Two klein sizes over ONE variant class, which is what the `config` field
#: is for.** `Flux2Klein` takes its `ModelConfig` as an argument and only
#: DEFAULTS to `flux2_klein_4b` when given none (read out of mflux 0.19.0's
#: `flux2_klein.py`), and mflux's own `AVAILABLE_MODELS` carries
#: `flux2-klein-9b` beside `flux2-klein-4b`, with the transformer and
#: text-encoder overrides that describe the bigger checkpoint. So a second
#: klein needs a row here and nothing else — no new class, no import path to
#: get right, and no second `vae` key either: the two conversions' `vae/`
#: index files list the same 266 tensor names, so they share one latent space
#: and one `preview.PROJECTIONS` row.
MFLUX_VARIANTS = {
    "mlx-community/FLUX.2-Klein-4B-4bit": {
        "variant": "Flux2Klein",
        "module": "mflux.models.flux2.variants",
        "config": "flux2_klein_4b",
        "vae": "AutoencoderKLFlux2",
    },
    "mlx-community/flux2-klein-9b-4bit": {
        "variant": "Flux2Klein",
        "module": "mflux.models.flux2.variants",
        "config": "flux2_klein_9b",
        "vae": "AutoencoderKLFlux2",
    },
    # Z-Image Turbo (October 2026 refresh). Distilled, no CFG: `ZImage` zeroes
    # guidance itself when `ModelConfig.supports_guidance` is False. **No `vae`
    # key, so no live preview** — its VAE is bit-identical to the FLUX.1 one
    # (the Fill row's, 260 tensors, max|diff| 0.0), a 16-channel latent, and
    # `preview.PROJECTIONS["AutoencoderKL"]` is SD1.5's 4-channel fit, which
    # would project garbage (see `MFLUX_FILL_VARIANTS`).
    "mflux-community/z-image-turbo-mflux-q4": {
        "variant": "ZImage",
        "module": "mflux.models.z_image.variants",
        "config": "z_image_turbo",
    },
    # FLUX 3 Image Klein, mflux-community's own q5 conversion. mflux's
    # registry lists only the BFL repo (`flux3-image-klein`), so the derived
    # map cannot see this id; the row names the same config the BFL id
    # derives to. Distilled: mflux drops guidance and defaults 16 steps. No
    # `vae` key: it decodes through `Flux2VAE`, but its latents are packed by
    # `Flux3LatentCreator`, and the klein projection is not fitted on those.
    "mflux-community/flux-3-image-klein-mflux-q5": {
        "variant": "Flux3Klein",
        "module": "mflux.models.flux3.variants",
        "config": "flux3_image_klein",
    },
    # Qwen-Image 2.1 Turbo. The package `__init__`s under `qwen21/variants`
    # are empty, so `module` is the full submodule path. No `vae` key: its VAE
    # is `AutoencoderKLQwenImage`, which `preview.PROJECTIONS` has no row for,
    # so it gets no preview. `guidance` PINS the value the worker passes —
    # mflux raises on anything but 1 for the Turbo checkpoint
    # (`Qwen21TurboScheduler.check_generate`), and a plain request arrives
    # with the worker's 4.0 default.
    "OsaurusAI/Qwen-Image-2.1-Turbo-mflux-4bit": {
        "variant": "QwenImage21",
        "module": "mflux.models.qwen21.variants.txt2img.qwen_image_21",
        "config": "qwen_image_21_turbo",
        "guidance": 1.0,
    },
}

#: **Derived variants: the installed mflux's own `AVAILABLE_MODELS`, not a
#: table we maintain.** Shape of that registry (read off mflux 0.23's
#: `mflux/models/common/config/model_config.py`): a module-level dict
#: literal `AVAILABLE_MODELS = {"<key>": ModelConfig(priority=..,
#: aliases=[..], model_name="<hf repo id>", base_model=None, ...), ...}`.
#: The KEY (`"flux3-image-klein"`) names the `ModelConfig.<key with - as _>()`
#: staticmethod that returns the entry; the VALUE is a `ModelConfig(...)` call
#: whose `model_name` keyword is the Hub repo id. It names NO variant class —
#: which class denoises a checkpoint lives in the per-family packages
#: (`mflux.models.flux2.variants`, `...flux3.variants`) — so the one thing
#: that stays a hand table is `MFLUX_FAMILIES` below: registry-key prefix ->
#: variant classes, one row per model FAMILY (not per repo), which is what
#: made the old per-repo `MFLUX_VARIANTS` rot (a new klein or FLUX 3 repo was
#: refused until somebody typed its id). `MFLUX_VARIANTS` /
#: `MFLUX_EDIT_VARIANTS` / `MFLUX_FILL_VARIANTS` are now OVERRIDES layered
#: over the derived map: they keep the ids mflux does not list (the
#: mlx-community quantised conversions) and win for any id they name.
#:
#: Longest prefix wins. `vae` is the autoencoder class name the live
#: preview's projection table is keyed by; a family whose latent space has
#: not been fitted names none and simply gets no thumbnail.
MFLUX_FAMILIES = (
    ("flux3-image-klein", {
        "variant": "Flux3Klein",
        "module": "mflux.models.flux3.variants",
        "edit": {"variant": "Flux3KleinEdit", "module": "mflux.models.flux3.variants"},
    }),
    ("flux2-klein", {
        "variant": "Flux2Klein",
        "module": "mflux.models.flux2.variants",
        "vae": "AutoencoderKLFlux2",
        "edit": {"variant": "Flux2KleinEdit",
                 "module": "mflux.models.flux2.variants.edit.flux2_klein_edit"},
    }),
)


def parse_mflux_available_models(source: str) -> dict[str, str]:
    """`{repo id: registry key}` read statically (`ast`, never imported —
    importing mflux pulls in `mlx.core`) out of mflux's `model_config.py`
    source: each `AVAILABLE_MODELS` entry's `model_name`, plus any repo-shaped
    (`/`-containing) alias. Several entries can share a repo id (the FLUX.1-dev
    ControlNets); the FIRST in source order wins, which is the plain
    text-to-image entry. `{}` on a syntax error or no registry found.

    **Parsed with `ast`, never imported.** Importing
    `mflux.models.common.config.model_config` pulls in `mlx.core` (Metal
    init), a runner-venv dependency the server process must not carry
    (`hub_loadable.mlx_vlm_model_types` likewise reads the filesystem rather
    than importing `mlx_vlm`). Admission wants the key set (a repo id shared
    by several entries is matched by object identity in mflux's
    `resolve_key`, which a flat dict cannot represent, but admission only asks
    whether ANY entry has the id), the worker wants the key."""
    import ast
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return {}
    found: dict[str, str] = {}
    for node in ast.walk(tree):
        if not isinstance(node, ast.Assign):
            continue
        if not any(isinstance(t, ast.Name) and t.id == "AVAILABLE_MODELS"
                   for t in node.targets):
            continue
        if not isinstance(node.value, ast.Dict):
            continue
        for key_node, value_node in zip(node.value.keys, node.value.values):
            if not (isinstance(key_node, ast.Constant) and isinstance(key_node.value, str)):
                continue
            if not isinstance(value_node, ast.Call):
                continue
            for kw in value_node.keywords:
                if kw.arg == "model_name":
                    if isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
                        found.setdefault(kw.value.value, key_node.value)
                elif kw.arg == "aliases" and isinstance(kw.value, ast.List):
                    for elt in kw.value.elts:
                        if (isinstance(elt, ast.Constant) and isinstance(elt.value, str)
                                and "/" in elt.value):
                            found.setdefault(elt.value, key_node.value)
    return found


#: `(model_config.py path, st_mtime_ns)` -> parsed registry. One parse per
#: file version, however many recipes are asked for; cleared by
#: `set_mflux_registry_reader`.
_MFLUX_PARSE_CACHE: dict[tuple[str, int], dict[str, str]] = {}


def _in_process_mflux_registry() -> dict[str, str]:
    """The registry of the mflux importable in THIS process (the mflux
    runner's own venv, where the worker runs). `{}` when mflux is not
    importable here."""
    import importlib.util
    import os
    try:
        spec = importlib.util.find_spec("mflux")
    except (ImportError, ValueError):
        return {}
    if spec is None or not spec.submodule_search_locations:
        return {}
    path = os.path.join(list(spec.submodule_search_locations)[0],
                        "models", "common", "config", "model_config.py")
    try:
        key = (path, os.stat(path).st_mtime_ns)
        parsed = _MFLUX_PARSE_CACHE.get(key)
        if parsed is None:
            with open(path, encoding="utf-8") as fh:
                parsed = parse_mflux_available_models(fh.read())
            _MFLUX_PARSE_CACHE[key] = parsed
        return parsed
    except OSError:
        return {}


def _installed_mflux_registry() -> dict[str, str]:
    """The default registry reader. In the server process the
    `fused_render` package imports, and the mflux venv's registry is read by
    `hub_loadable.mflux_available_models` (the server has no mflux of its own).
    In the mflux worker venv there is no `fused_render` package, the import
    fails, and the mflux importable in this process is read instead. Lazy on
    purpose: nothing has to have imported `hub_loadable` first."""
    try:
        from fused_render.ai import hub_loadable
    except ModuleNotFoundError as exc:
        # Only "the root fused_render package is not here" (the mflux worker
        # venv) falls back; a missing fused_render.* submodule is a broken
        # server import and surfaces.
        if exc.name != "fused_render":
            raise
        return _in_process_mflux_registry()
    return hub_loadable.mflux_available_models() or {}


_mflux_registry_reader = _installed_mflux_registry


def set_mflux_registry_reader(reader) -> None:
    """Install the `{repo id: registry key}` reader (a zero-arg callable);
    `None` restores the default. Tests use it. Also drops the parse memo."""
    global _mflux_registry_reader
    _mflux_registry_reader = reader or _installed_mflux_registry
    _MFLUX_PARSE_CACHE.clear()


def _derived_mflux_family(model_id: str) -> tuple[str, dict] | None:
    key = _mflux_registry_reader().get(model_id)
    if not key:
        return None
    best = None
    for prefix, family in MFLUX_FAMILIES:
        if key == prefix or key.startswith(prefix + "-"):
            if best is None or len(prefix) > len(best[0]):
                best = (prefix, family)
    if best is None:
        return None
    return key, best[1]


def _derived_recipe(derived: tuple[str, dict]) -> dict:
    key, family = derived
    recipe = {"variant": family["variant"], "module": family["module"],
              "config": key.replace("-", "_")}
    if family.get("vae"):
        recipe["vae"] = family["vae"]
    return recipe


def mflux_variant_recipe(model_id: str) -> dict | None:
    """The plain text-to-image recipe for `model_id`: the `MFLUX_VARIANTS`
    override row when there is one, else one derived from the installed
    mflux's registry key plus its family (`MFLUX_FAMILIES`), else None."""
    row = MFLUX_VARIANTS.get(model_id)
    if row is not None:
        return dict(row)
    derived = _derived_mflux_family(model_id)
    return None if derived is None else _derived_recipe(derived)


#: The EDIT counterpart of `MFLUX_VARIANTS` — one entry per model that also
#: supports base-image editing, keyed by the same repo id.
#:
#: **A second, independent table, not a nested key under the row above** —
#: `Flux2KleinEdit` does not subclass `Flux2Klein` — its own `__mro__` is
#: `['Flux2KleinEdit', 'Module', 'dict', 'object']`, verified against mflux
#: 0.19.0 on Apple Silicon — so the two are unrelated classes over the same
#: snapshot, and a single row cannot hold two unrelated `variant`/`module`
#: pairs without one of them reading as an override of the other, which it is
#: not. The module path is a full dotted submodule,
#: `mflux.models.flux2.variants.edit.flux2_klein_edit`, one level deeper than
#: the plain row's package — do not derive it from the plain row's by string
#: surgery, since nothing about the nesting is guaranteed to hold for a
#: future model.
#:
#: **`config` and `vae` are deliberately ABSENT here, not repeated.** They are
#: facts about the CHECKPOINT — the model config method and the autoencoder
#: the conversion carries — and editing changes only which class denoises it,
#: never which weights or which latent space it denoises. Copying them into a
#: second row would let the two rows disagree after a future edit to one of
#: them (a config method renamed, a vae swapped for a re-fit) touches only
#: the row someone remembered to change — a drift `mflux_edit_recipe` below
#: makes structurally impossible by reading them off `MFLUX_VARIANTS` every
#: time, rather than by convention. An `image_paths` request keeps
#: `MFLUX_VARIANTS`'s row's OWN key — absence here just means "no edit class
#: known for this repo", refused with a sentence exactly the way an absent
#: row in the table above already is.
MFLUX_EDIT_VARIANTS = {
    "mlx-community/FLUX.2-Klein-4B-4bit": {
        "variant": "Flux2KleinEdit",
        "module": "mflux.models.flux2.variants.edit.flux2_klein_edit",
    },
    # The 9B klein edits through the same class as the 4B, over the config
    # `mflux_edit_recipe` reads off its `MFLUX_VARIANTS` row — which is the
    # whole reason that derivation exists rather than a repeated `config`
    # key here. Present so `fused.ai.image({image})` is not refused on one of
    # the two models this engine suggests: a missing edit row beside a
    # present plain one is exactly the gap `_build_variant`'s "no edit variant
    # class named for it" branch reports, and nothing about this repo makes it
    # the one to have it.
    "mlx-community/flux2-klein-9b-4bit": {
        "variant": "Flux2KleinEdit",
        "module": "mflux.models.flux2.variants.edit.flux2_klein_edit",
    },
    # FLUX 3 Image Klein is built for editing; its edit class takes the same
    # config `MFLUX_VARIANTS`' row names.
    "mflux-community/flux-3-image-klein-mflux-q5": {
        "variant": "Flux3KleinEdit",
        "module": "mflux.models.flux3.variants",
    },
}


def mflux_edit_recipe(model_id: str) -> dict | None:
    """The full edit-mode recipe for `model_id` — `MFLUX_EDIT_VARIANTS`'s own
    `variant`/`module`, with `config`/`vae` DERIVED from `MFLUX_VARIANTS`'s
    row for the same id — or None when either table has no row for it.

    The one reader of both tables at once, so the two can never independently
    say something different about a checkpoint's config or latent space; see
    `MFLUX_EDIT_VARIANTS`'s own comment for why that would otherwise be a
    silent drift rather than a loud one.
    """
    edit = MFLUX_EDIT_VARIANTS.get(model_id)
    if model_id in MFLUX_VARIANTS:
        plain = mflux_variant_recipe(model_id)
    else:
        # One derivation serves both the plain recipe and the edit row.
        derived = _derived_mflux_family(model_id)
        plain = None if derived is None else _derived_recipe(derived)
        if edit is None and derived is not None:
            edit = derived[1].get("edit")
    if edit is None or plain is None:
        return None
    # `.get("vae")`, not a hard index: `MFLUX_VARIANTS`'s own docstring
    # declares the key optional ("a variant with no `vae` simply gets no
    # preview"), and `_build_variant` reads it the same soft way
    # (`recipe.get("vae")`) — a plain row that ever ships without one must
    # not make the edit recipe raise where the plain row itself would not.
    # `config` stays a hard index: every row in this table names one, and
    # `_build_variant` reads it unconditionally.
    recipe = {**edit, "config": plain["config"], "vae": plain.get("vae")}
    # A no-CFG checkpoint's pin must read the same on both rows.
    if "guidance" in plain:
        recipe["guidance"] = plain["guidance"]
    return recipe


#: The INPAINT counterpart (`fused.ai.image({image, mask})`, mflux-only): a
#: FLUX.1 **Fill** checkpoint, which repaints only the white region of a mask
#: and hands every other pixel of the base back untouched — what the
#: whole-image instruction edit above cannot promise (issue #1439: a beard
#: erased, lipstick painted on, by an edit that was asked to move a mouth).
#:
#: **A THIRD table, standalone — NOT a row in `MFLUX_VARIANTS` and NOT derived
#: from one the way `MFLUX_EDIT_VARIANTS` is.** The edit table can derive
#: `config`/`vae` because Klein edit runs over the SAME snapshot as Klein
#: generate. Fill is a different checkpoint entirely (FLUX.1, two text
#: encoders, a transformer whose input embedder takes 384 channels — base
#: latents, masked-image latents and the packed mask concatenated — where a
#: plain FLUX.1 takes 64), so it has its own `config` and could never share a
#: row. And it must stay OUT of `MFLUX_VARIANTS` because that table means "this
#: repo can render from a prompt alone": `Flux1Fill.generate_image` takes
#: `image_path` and `masked_image_path` as REQUIRED positionals (read off the
#: installed mflux 0.19.1), so a plain generate against it is a `TypeError`
#: inside the worker, not a picture. `mflux_native_mode` below is how
#: `load()` tells the two kinds of repo apart at bring-up.
#:
#: **No `vae` key, deliberately — this row gets NO live preview.** FLUX.1's
#: autoencoder is 16-channel with a 2x2 patchify, and `preview.PROJECTIONS`
#: has no fit for it: `AutoencoderKLFlux2` is FLUX.2's and `AutoencoderKL`
#: there is SD1.5's 4-channel fit, which would project garbage. `_build_
#: variant` reads `recipe.get("vae")` and `preview.sink(..., None)` is the
#: documented no-op, so the row simply denoises without a thumbnail until
#: somebody fits one — the same standing a variant "that names no
#: autoencoder" already has in `tests/test_ai_mflux_worker.py`.
#:
#: The repo: `mflux-community`'s own 4-bit conversion of
#: `black-forest-labs/FLUX.1-Fill-dev`, 9.6 GB on the Hub (2026-10-06, every
#: sibling summed — the two text encoders are 2.7 GB of it), tagged
#: `base_model: black-forest-labs/FLUX.1-Fill-dev`, which is what lets
#: `hub_loadable`'s mflux admission rule find it from a search. Stored
#: quantization is read off the weights themselves (`WeightApplier.apply_and_
#: quantize` with `quantize_arg=None`), so the worker passes no `quantize`.
MFLUX_FILL_VARIANTS = {
    "mflux-community/flux-1-dev-fill-mflux-q4": {
        "variant": "Flux1Fill",
        "module": "mflux.models.flux.variants.fill.flux_fill",
        "config": "dev_fill",
    },
}


def mflux_fill_recipe(model_id: str) -> dict | None:
    """The full inpaint-mode recipe for `model_id`, or None when it is not a
    Fill checkpoint this build knows. A copy, so a caller mutating the
    recipe cannot edit the table."""
    row = MFLUX_FILL_VARIANTS.get(model_id)
    return dict(row) if row is not None else None


def mflux_native_mode(model_id: str) -> str | None:
    """The mode an mflux repo is BUILT in at bring-up — `"generate"` for a
    `MFLUX_VARIANTS` row, `"fill"` for a `MFLUX_FILL_VARIANTS` one, None for a
    repo neither table names.

    The one place that says a repo belongs to this runner at all: `mflux_
    image/worker.py:load` builds this mode first and `hub_cache` tags a
    cached snapshot off it, so a Fill repo is text-to-image on the AI Models
    page exactly as a Klein one is. A repo in BOTH tables would be a bug
    (one checkpoint cannot both need and refuse a mask); `generate` wins
    there only so the answer is deterministic.
    """
    if mflux_variant_recipe(model_id) is not None:
        return "generate"
    if model_id in MFLUX_FILL_VARIANTS:
        return "fill"
    return None

#: A diffusers pipeline names itself here, and `from_pretrained` reads it.
DIFFUSERS_INDEX = "model_index.json"

#: A diffusers MODULAR pipeline's own manifest — the layout `DiffusersPipeline.
#: from_pretrained` reads via `ModularPipeline` when the repo has no single
#: flat `model_index.json` at all (component-level sub-pipelines instead,
#: e.g. `MiniMax_H3_sdnq_4bit_pruned`'s `transformer/`, `transformer_ref/`,
#: `vae/`, `scheduler/` beside this file). First-class Diffusers evidence in
#: its own right, not a weaker cousin of `DIFFUSERS_INDEX` above — a repo
#: that ships ONLY this manifest is exactly as much a Diffusers pipeline as
#: one that ships the flat index, and treating it as "no engine recognised"
#: is the bug `hub_architecture.py` exists to fix (see its own module
#: docstring for the MiniMax H3 repo this constant was added for).
DIFFUSERS_MODULAR_INDEX = "modular_model_index.json"

#: The modular-only repos `torch_image._load_modular` has been render-gated on.
#: An ALLOW-list by repo id, not "any modular index": the same layout is
#: MiniMax H3's, whose blocks nothing here can drive, and a block graph's
#: inputs are per-pipeline, so each repo is admitted by a real render (D1731).
MODULAR_LOADABLE = frozenset({"OzzyGT/Flux_3_Image_Klein_sdnq_dynamic_4bit"})

#: The `model_type`s of the DUAL ENCODERS the embedding runners read — one
#: checkpoint holding a text tower and a vision tower that project into one
#: space, which is what `get_text_features` / `get_image_features` are.
#:
#: **This set is what makes `paths` legal**, and it is the only reason the
#: embedding gate has two halves rather than one: a request carrying image paths
#: needs a vision tower to feed them to, and the families here have one while the
#: families below do not (`ai_runtime._accepts_paths` answers the same question
#: off the cached `config.json`, since a fine-tune's `model_type` may be
#: anything).
#:
#: **`siglip` covers SigLIP AND SigLIP2**: `google/siglip2-base-patch16-384`
#: and `onnx-community/siglip2-base-patch16-384-ONNX` both
#: declare `"model_type": "siglip"` (checked 2026-08-25, and it is what makes
#: the MLX runner able to read it at all — mlx-embeddings 0.1.x ships a `siglip`
#: module and no `siglip2` one, and dispatches on this very field). There is no
#: separate spelling to add.
#:
#: Read off the config rather than the repo id, for `is_parakeet_checkpoint`'s
#: reason: a fine-tune under somebody's own account is the same format and
#: deserves the same tag.
DUAL_EMBED_MODEL_TYPES = frozenset({"siglip", "clip", "embedding_gemma2"})

#: …and the TEXT-ONLY encoders, which the `embeddings` capability also serves:
#: one tower, no vision half, hundreds or thousands of tokens of context instead
#: of a caption's 64. These are what make RAG, document search and clustering
#: possible at all — a SigLIP text tower truncates at 64 tokens, so no chunk size
#: makes it a paragraph encoder.
#:
#: **Four families, and the boundary is "does this `model_type` distinguish an
#: encoder from a generative model".** `bert`, `xlm-roberta`, `nomic_bert` and
#: `modernbert` are encoder-only architectures: nothing generative wears those
#: strings, so the field is real evidence. Deliberately ABSENT are `qwen3`,
#: `gemma3_text`, `lfm2` and the rest of the decoder-derived embedding ports —
#: `mlx-embeddings` genuinely ships modules for several of them, but their
#: `model_type` is the CHAT architecture's, so admitting them here would route
#: every Qwen3 chat checkpoint on the disk to the embedding runner. That is
#: `is_parakeet_checkpoint`'s lesson restated: evidence that does not
#: distinguish is not evidence.
TEXT_EMBED_MODEL_TYPES = frozenset({"bert", "xlm-roberta", "nomic_bert",
                                    "modernbert"})

#: The gate `loaders()` actually asks — "is this an embedding checkpoint at all"
#: — which is one question with one answer, so it is the union. The two halves
#: above are for the callers that need to know WHICH kind, and there are exactly
#: two: the `paths` refusal at the route, and this file's own MLX subset.
EMBED_MODEL_TYPES = DUAL_EMBED_MODEL_TYPES | TEXT_EMBED_MODEL_TYPES

#: Architecture suffixes that mean "this encoder has a TASK HEAD on it", and so
#: is not an embedding model whatever its `model_type` says.
#:
#: **The same argument as `TEXT_EMBED_MODEL_TYPES`' comment, running the other
#: way.** There the point was that `model_type` is only evidence where it
#: distinguishes an encoder from a generative model. Here it is that `model_type`
#: alone does not distinguish far enough: `BAAI/bge-reranker-base` is an
#: `xlm-roberta` and `dslim/bert-base-NER` is a `bert`, both admitted by that
#: set, and both are a fine-tuned encoder plus a head. A cross-encoder scores a
#: PAIR of texts and has no single-text vector to give; a token classifier's
#: pooled output is a by-product nothing trained. Pooling either returns a
#: confident unit vector that means nothing, and — because `loaders()` returns
#: EARLY on an embedding match — the repo never reaches another runner that might
#: have recognised it, so the AI Models page shows four Load buttons and no
#: correct one.
#:
#: `architectures` is the evidence, and it is present on every transformers
#: config that has a head, because it is what `AutoModel` dispatches on.
#:
#: `ForMaskedLM` is deliberately NOT here: that is the pretraining objective an
#: ordinary base encoder ships with (`BertForMaskedLM`, `ModernBertForMaskedLM`),
#: the head is discarded when the encoder is used for embeddings, and excluding
#: it would reject a large share of the legitimate models this gate exists to
#: admit.
#: `"Classification"` unqualified rather than the four `For*Classification`
#: spellings, because the modality is in the middle of the name and enumerating
#: them is a list to forget an entry in: `ForSequenceClassification` (rerankers),
#: `ForTokenClassification` (NER), `ForImageClassification` and
#: `ForAudioClassification` all end the same way, and a head named after a
#: modality nobody has added yet still ends that way. The first draft of this
#: constant listed the first two and a test on a `siglip` classifier caught the
#: omission immediately.
_TASK_HEAD_SUFFIXES = (
    "Classification",              # rerankers, NER, image/audio classifiers
    "ForQuestionAnswering",
    "ForMultipleChoice",
    "ForCausalLM",                 # a generative head on an encoder config
    "ForConditionalGeneration",
)


def has_task_head(config: dict) -> bool:
    """Does this config declare an architecture with a task head on it?

    False when `architectures` is missing, empty or unreadable — absence of the
    field is not evidence of a head, and a great many perfectly ordinary exports
    omit it. That asymmetry is deliberate: the cost of missing a head here is one
    repo offered to the embedding runner, and the cost of guessing one is
    refusing a legitimate encoder.

    ANY entry deciding it is also deliberate. The field is a list because a
    checkpoint can declare several, and a repo that names a classification head
    at all is one whose vectors nothing should be built on.
    """
    architectures = config.get("architectures")
    if not isinstance(architectures, (list, tuple)):
        return False
    return any(isinstance(name, str) and name.endswith(_TASK_HEAD_SUFFIXES)
               for name in architectures)

#: …and the subset MLX reads. Same field, shorter list, and it is
#: `mlx-embeddings` 0.1.0's own module directory intersected with the gate above:
#: it ships `siglip.py`, `bert.py`, `modernbert.py` and `xlm_roberta.py` (the
#: loader sanitizes `-` to `_` when it imports by `model_type`, which is why
#: `xlm-roberta` is spelled with the hyphen the config uses).
#:
#: Two families are therefore ONNX-ONLY here. `clip`: mlx-embeddings has no CLIP
#: port, so a CLIP checkpoint in SAFETENSORS is loadable by nothing at all — the
#: ONNX runner reads a `clip` export happily, but it reads the export and not the
#: safetensors. `nomic_bert`: same story, and it is the reason the curated
#: default is an ONNX row rather than one both engines share.
#:
#: A SUBSET of `EMBED_MODEL_TYPES`, never a superset: a family the gate does not
#: recognise can never reach the MLX check in `loaders()`, so an entry here that
#: is not in the union above would be a line nothing can read.
#:
#: Split rather than shared because this is exactly what `loaders()` answers: a
#: Mac that resolved to MLX must not be offered a Load for a checkpoint its
#: engine has no module for.
MLX_EMBED_MODEL_TYPES = frozenset({"siglip", "bert", "xlm-roberta",
                                   "modernbert", "embedding_gemma2"})

MLX_VLM_EMBED_MODEL_TYPES = frozenset({"embedding_gemma2"})

#: …and the subset the ONNX runner reads, which is the same idea as
#: `MLX_EMBED_MODEL_TYPES` and exists for the same sentence: an engine must not
#: be offered a Load for a family it has not been verified against.
#:
#: **`clip` is the one family in the gate and in NEITHER engine's set, and that
#: is deliberate.** Every constant in `runners/onnx_embed.py` was checked against
#: SigLIP2 exports and nothing else, and CLIP differs in two ways that each
#: produce a confident wrong answer rather than an error:
#:
#: * a CLIP export publishes PROJECTED `text_embeds` / `image_embeds`, so
#:   `_output_index(session, "pooler_output", ...)` either raises or reads the
#:   unprojected pooled state — which leaves the two towers in different spaces,
#:   and a cosine across them is meaningless while still looking like a number
#:   between -1 and 1;
#: * `_image_settings` ignores `crop_size` and `do_center_crop`, and CLIP
#:   RESIZES THEN CENTER-CROPS where SigLIP resizes outright, so pixels reach the
#:   vision tower framed differently from training.
#:
#: To re-admit it: get a real CLIP export into the loop, confirm which outputs
#: its graphs actually declare and read the projected pair, and take the
#: resize-then-crop geometry off `preprocessor_config.json`. Until someone has
#: run that, this module's own standard applies — constants come off the config,
#: not off an assumption.
#:
#: It stays in `DUAL_EMBED_MODEL_TYPES` all the same, and removing it from there
#: would be the wrong fix: the gate is what makes `loaders()` return EARLY, and
#: without that a CLIP snapshot falls through to the text branch and is offered
#: as a CHAT model — a worse answer than "nothing here loads this", and one an
#: existing test already pins.
ONNX_EMBED_MODEL_TYPES = frozenset({"siglip", "bert", "xlm-roberta",
                                    "nomic_bert", "modernbert"})

#: Prompt scheme -> `(query_prefix, document_prefix)`. Ported from PR #780
#: (Aman Bagrecha) essentially verbatim, comments included.
#:
#: **Retrieval encoders are asymmetric and this is not a detail.** A question
#: and the passage that answers it are different kinds of text, and every
#: model named here was trained with that difference spelled out in its
#: input. Embedding both sides identically costs real recall on the models
#: that instruct one side — and costs it SILENTLY, which is the part that
#: matters: the vectors still come back, still unit length, still comparable,
#: just worse. Nothing downstream can detect it.
#:
#: Each value is `(query_prefix, document_prefix)`, applied by plain
#: concatenation — no template engine, because every scheme here is literally
#: a string glued to the front, checked against each model's own card.
#:
#: `"none"` is a REAL scheme and the fallback, not an absence: a model whose
#: convention this table does not know is embedded verbatim on both sides,
#: which is the symmetric behaviour every encoder supports and the only
#: honest answer for a repo nobody here has read the card for. Guessing a
#: prefix would be worse than not prefixing — a wrong instruction is not
#: ignored, it is text the model dutifully encodes as though it were content.
#: It is also how a DUAL ENCODER answers: SigLIP has no retrieval convention
#: at all, so `"none"` is what `ai_runtime` reads to refuse `kind` on one.
TEXT_EMBED_PROMPTS = {
    "none": ("", ""),
    # bge v1.5. The card instructs the QUERY only and says in as many words
    # that the passage side takes none ("no instruction needed for
    # passages"), so this is the one asymmetric scheme whose document branch
    # is genuinely the empty string rather than a second prefix.
    "bge": ("Represent this sentence for searching relevant passages: ", ""),
    # nomic-embed-text v1 and v1.5. Its card is explicit that the task
    # prefixes are REQUIRED rather than advisory — the model was trained
    # multi-task and the prefix is what selects the task, so an unprefixed
    # call is out of distribution on both sides, not merely un-tuned.
    "nomic": ("search_query: ", "search_document: "),
    # The e5 family (intfloat/e5-*-v2, multilingual-e5-*). Both sides
    # prefixed, and the card warns that swapping the two is worse than using
    # neither.
    "e5": ("query: ", "passage: "),
    # Qwen3-Embedding ships NAMED prompts in
    # `config_sentence_transformers.json` (`query` and `document`); the query
    # one is an instruction block and the document one is empty. The task
    # sentence is Qwen's own default out of that file, kept verbatim rather
    # than reworded — it is part of what the model was tuned against, not a
    # comment this app is free to improve.
    "qwen3": ("Instruct: Given a web search query, retrieve relevant passages "
              "that answer the query\nQuery:", ""),
    # EmbeddingGemma's card gives a prompt per task; these are its
    # `Retrieval-query` and `Retrieval-document` forms. The document form
    # ends at `text: ` because the card's template carries an optional
    # `title:` ahead of it, and `none` is what that field takes when there is
    # no title — which is always, here, since this API takes a flat list of
    # strings and has nowhere for a caller to put one.
    "gemma-embedding": ("task: search result | query: ", "title: none | text: "),
}

#: The two values `kind` may take. A closed set, checked at the edge
#: (`embed_common.request_kind`) rather than defaulted through, because a
#: typo'd `"queries"` silently falling back to the document prefix is the exact
#: silent-degradation failure this whole table exists to prevent.
TEXT_EMBED_KINDS = ("query", "document")

#: What a caller who says nothing gets. See `embed_common.DEFAULT_KIND` for the
#: whole argument.
TEXT_EMBED_DEFAULT_KIND = "document"

#: Repo id -> its prompt scheme, for every model this app CURATES. Checked
#: before the heuristic below, so the guess never runs for the models most
#: people will ever load — and `test_ai_catalog_embeddings.py` asserts every
#: curated embeddings id resolves to a scheme, which makes "has a known
#: convention" a curation rule rather than a hope.
#:
#: PR #780 carried the same idea keyed by GGUF FILENAME, because llama.cpp
#: addresses a model as a `(repo, file)` pair. Nothing here does: both engines
#: take a repo id, so that is the key.
TEXT_EMBED_SCHEMES = {
    "nomic-ai/nomic-embed-text-v1.5": "nomic",
    # **The curated MLX prose row, and it is here because the HEURISTIC BELOW
    # MISSES IT.** `mlx-community/nomicai-modernbert-embed-base-bf16` is nomic's
    # own ModernBERT embed model and takes nomic's prefixes — the upstream card
    # says so outright ("adding `search_query: ` to the query and
    # `search_document: ` to the documents will be sufficient") and links to
    # nomic-embed-text-v1.5's own task-instruction-prefixes section. But the
    # conversion's id spells the account as `nomicai-`, so it contains no
    # `nomic-embed` substring and `TEXT_EMBED_SCHEME_HINTS` falls through every
    # entry to `"none"` — which would embed every query with no prefix at all,
    # the exact silent recall loss this whole table exists to prevent.
    #
    # **The hint that fixes this is `("modernbert-embed", "nomic")`, and it is
    # now in the table below** — but this row stays, because the curation rule is
    # that every curated id appears here EXPLICITLY, and a hint that happens to
    # match it does not discharge that.
    #
    # The reasoning this comment used to give was against widening the hint to
    # `"nomic"`, which would start matching every unrelated repo with "nomic" in
    # the name — the trap the e5 hints are spelled with their size suffix to
    # avoid. That argument was right and it does not apply to
    # `modernbert-embed`, which is nomic's embed line and nobody else's. Said
    # plainly here because the old wording read as "do not widen the hint at
    # all", and it cost the UPSTREAM repo its prefixes: `nomic-ai/
    # modernbert-embed-base` matched neither this table nor any hint, so every
    # query embedded unprefixed — the same silent recall loss, one repo over.
    "mlx-community/nomicai-modernbert-embed-base-bf16": "nomic",
    "mlx-community/embeddinggemma-2-bf16": "gemma-embedding",
    "intfloat/multilingual-e5-small": "e5",
    # Not curated in `catalog.py` — see the ONNX block's comment on why its
    # 0.44 GB would make it the default — but named here anyway, so a user who
    # fetches it themselves is prompted correctly rather than falling to the
    # id heuristic below. The curation rule is that every curated row IS here;
    # the reverse is not required.
    "BAAI/bge-base-en-v1.5": "bge",
}

#: Substrings of a REPO ID that identify a prompt scheme, most specific first —
#: the fallback for a repo `TEXT_EMBED_SCHEMES` above does not curate.
#:
#: **A heuristic, and named as one.** A model's prompt convention is a fact
#: about its training that no file in the snapshot records, so for an uncurated
#: repo the id is the only evidence there is. It is reasonable evidence — an
#: embedding repo is named after the model it holds, near universally — but it
#: is evidence and not proof, which is why the scheme actually resolved travels
#: back on the catalog entry (`ai_runtime`'s `promptScheme`) rather than being
#: applied out of sight. A caller who sees the wrong one can pass `kind`
#: deliberately or name a curated id instead.
#:
#: `qwen3-embedding` ahead of any bare `qwen3` and `nomic-embed` ahead of any
#: bare `nomic` for the obvious reason; the e5 hints are spelled with their
#: size suffix rather than as a bare `e5` because two letters that common
#: match ids with nothing to do with the family.
TEXT_EMBED_SCHEME_HINTS = (
    ("qwen3-embedding", "qwen3"),
    ("embeddinggemma", "gemma-embedding"),
    ("gemma-embedding", "gemma-embedding"),
    ("nomic-embed", "nomic"),
    # nomic's ModernBERT embed line, which `nomic-embed` above does NOT catch:
    # neither `nomic-ai/modernbert-embed-base` nor
    # `mlx-community/nomicai-modernbert-embed-base-bf16` contains that substring.
    # One hint covers both, and every future `-4bit`/`-8bit` conversion of them,
    # which is why this is a hint rather than a pair of curated rows.
    #
    # Specific enough to be safe: `modernbert-embed` is nomic's embed line and
    # nobody else's. A bare `modernbert` would NOT be — that is the base
    # architecture, and plenty of repos wear it without nomic's prefixes.
    ("modernbert-embed", "nomic"),
    ("multilingual-e5", "e5"),
    ("e5-small", "e5"),
    ("e5-base", "e5"),
    ("e5-large", "e5"),
    # bge-m3 is the family member that takes NO query instruction — its card
    # says so outright — so it must not inherit the `bge` scheme below by
    # substring. Ordered ahead of `bge-` for exactly that.
    ("bge-m3", "none"),
    ("bge-", "bge"),
)


def text_embed_prompt(scheme: str, kind: str) -> str:
    """The prefix to glue in front of one text, for `scheme` and `kind`.

    An unknown scheme falls back to `"none"` rather than raising: this is
    reached from a worker holding a resident model with a validated batch in
    hand, and a scheme name that has drifted out of the table is a reason to
    embed plainly, not to fail a call that would otherwise work.
    """
    query, document = TEXT_EMBED_PROMPTS.get(scheme) or TEXT_EMBED_PROMPTS["none"]
    return query if kind == "query" else document


def text_embed_scheme(model_id: str) -> str:
    """The prompt scheme for a model — the curated table, then the repo id.

    Curated first: `TEXT_EMBED_SCHEMES` states the scheme outright for every id
    this app recommends, so the heuristic never runs for the models most people
    will ever load. Everything else falls to `TEXT_EMBED_SCHEME_HINTS` over the
    repo id, and finally to `"none"`.

    Lowercased before matching: publishers capitalise inconsistently
    (`BAAI/bge-*` against `BAAI/BGE-*` in their own docs), and a scheme that
    turned on that would be precisely the silent wrong answer this table exists
    to avoid.

    `"none"` for a DUAL ENCODER, and that is the answer rather than a gap:
    SigLIP and CLIP have no query/passage convention, so there is no prefix to
    apply and `kind` is a parameter with nothing to do — which is exactly what
    `ai_runtime` refuses it on.
    """
    curated = TEXT_EMBED_SCHEMES.get(model_id)
    if curated:
        return curated
    haystack = model_id.lower()
    for hint, scheme in TEXT_EMBED_SCHEME_HINTS:
        if hint in haystack:
            return scheme
    return "none"

#: Repo id -> the ONE file this app fetches out of it, and what it is a part of.
#:
#: **Repos the user never chose.** They land in the Hub cache because a runner
#: needs a piece of them: the quantized transformer the FLUX.2 recipe swaps in,
#: the speech detector the MLX whisper runner filters silence with, and the two
#: sherpa-onnx models that put speaker labels on a transcript. None is a model —
#: nothing here can load any of them on its own — so
#: the AI Models page used to show them as peers of real models with the quiet
#: "no engine" tag and no explanation, and a user reclaiming 2.4GB by deleting
#: the mystery row broke the image model that needs it.
#:
#: Here, in `formats.py`, for the reason the module docstring gives about
#: `MFLUX_VARIANTS`: the ids are named inside RUNNER folders, which are separate
#: venvs the server process cannot import, and the page and the worker must not
#: be able to disagree about what is on the disk. The workers read `file` from
#: here rather than carrying their own copy, and `test_ai_formats.py` asserts
#: every recipe's component repo appears here — so a new recipe cannot
#: reintroduce a mystery row without failing a test.
#:
#: `of` is the repo id this is part of, or None when it belongs to an ENGINE
#: rather than to a model (the VAD serves every transcription, whatever model is
#: loaded). `part` is the noun the card wears; `owner` is what it is part of, in
#: the words the rest of the UI uses.
COMPONENT_REPOS = {
    "unsloth/FLUX.2-klein-4B-GGUF": {
        "file": "flux-2-klein-4b-Q4_K_M.gguf",
        "of": "black-forest-labs/FLUX.2-klein-4B",
        "owner": "FLUX.2 klein 4B",
        "part": "quantized transformer",
        "what": (
            "The 4-bit transformer FLUX.2 klein 4B loads instead of its own "
            "8GB one — fetched by the Diffusers image engine, not a model you "
            "can load on its own. Deleting it makes that model download it "
            "again on its next load."
        ),
    },
    "onnx-community/silero-vad": {
        "file": "onnx/model.onnx",
        "of": None,
        # D319 briefly had a second `runners/vad.py` caller (Parakeet), which
        # is why the module lives at the runners root rather than inside
        # `mlx_whisper/`; D406 withdrew that engine, leaving MLX Whisper as
        # the module's sole caller, but the shared location stays (no reason
        # to move it back for a caller count that could grow again).
        "owner": "MLX Whisper",
        "part": "speech detector",
        "what": (
            "The 2MB Silero detector the MLX Whisper engine uses to find "
            "the speech in a recording and skip the silence — fetched with "
            "its model downloads so an offline machine still has it. "
            "Deleting it costs a slower transcription, not a broken one."
        ),
    },
    "csukuangfj/sherpa-onnx-pyannote-segmentation-3-0": {
        "file": "model.onnx",
        "of": None,
        "owner": "Whisper transcription",
        "part": "speaker segmenter",
        "what": (
            "The 6MB pyannote segmentation model that finds who is speaking "
            "when, for transcribe({diarize: true}) — used by BOTH speech-to-text "
            "engines, not a model you can load on its own. An ungated ONNX "
            "re-export (by csukuangfj, for sherpa-onnx) of pyannote/"
            "segmentation-3.0, MIT-licensed. Fetched on the first diarized "
            "transcription; deleting it makes the next one download it again."
        ),
    },
    "csukuangfj/speaker-embedding-models": {
        "file": "wespeaker_en_voxceleb_resnet34_LM.onnx",
        "of": None,
        "owner": "Whisper transcription",
        "part": "speaker embedding model",
        "what": (
            "The 27MB voice-fingerprint model that decides which of the "
            "segmenter's turns belong to the same person, for "
            "transcribe({diarize: true}) — used by BOTH speech-to-text engines, "
            "not a model you can load on its own. It is WeSpeaker's VoxCeleb "
            "ResNet34-LM speaker embedding, by the WeSpeaker team (CC BY 4.0), "
            "in the ONNX re-export sherpa-onnx reads. Fetched on the first "
            "diarized transcription; deleting it makes the next one download it "
            "again."
        ),
    },
    "moondream/starmie-v1": {
        "file": "tokenizer.json",
        "of": "vikhyatk/moondream2",
        "owner": "Moondream 2",
        "part": "tokenizer",
        "what": (
            "The 4MB tokenizer Moondream 2's own code loads by name — fetched "
            "with the model so an offline machine still has it, not a model you "
            "can load on its own. Deleting it makes Moondream 2's next load "
            "download it again."
        ),
    },
}


def component(repo_id: str) -> dict | None:
    """What `repo_id` is a component of, or None for an ordinary repo."""
    return COMPONENT_REPOS.get(repo_id)

#: What a safetensors-reading engine can open. `.bin` and `.pt` are pickles:
#: readable, but with no cheap header, which is why the page counts parameters
#: only from safetensors.
#:
#: The name is torch's because the extensions are torch's conventions and
#: `ai_models.py` reads it to decide whether a snapshot holds weights at all —
#: a question about the FILES, which did not change when D416 removed the torch
#: text runners. `diffusers-image*` and `mlx-text` still read every one of them.
TORCH_WEIGHTS = (".safetensors", ".bin", ".pt")

#: What an `onnxruntime.InferenceSession` can open. One extension, and it is
#: deliberately NOT paired with `.onnx_data` here: an export over the 2 GB
#: protobuf limit splits its tensors into a sidecar of that name, but a sidecar
#: with no `.onnx` graph beside it is not a loadable model, so the graph file is
#: the whole of the evidence. (`onnx-community/siglip2-so400m-patch14-384-ONNX`
#: is the split case: `onnx/text_model.onnx` is 0.6 MB of graph pointing at a
#: 2.8 GB `onnx/text_model.onnx_data`. Both are FETCHED — see
#: `runners/onnx_embed.py`'s `allow_patterns` — this constant just decides what
#: counts as "there are weights here".)
#:
#: Separate from `TORCH_WEIGHTS` rather than appended to it, because the two
#: answer different questions for different engines: `ai_models.py` counts
#: parameters off safetensors headers, and no `.onnx` has one.
ONNX_WEIGHTS = (".onnx",)

#: The graph paths `runners/onnx_embed.py` actually opens, which is a STRICTER
#: question than `ONNX_WEIGHTS` above and has to be asked separately.
#:
#: An `.onnx` file somewhere in a repo is not an export this app can load. The
#: runner opens `onnx/model.onnx` for a prose encoder, or `onnx/text_model.onnx`
#: AND `onnx/vision_model.onnx` for a dual one — in the `onnx/` subfolder, under
#: those names, unquantized. A root-level `model.onnx` (a perfectly normal
#: `optimum` export) or a repo publishing only `onnx/model_q4.onnx` satisfies
#: `ONNX_WEIGHTS` and satisfies nothing the runner needs, so the page offered a
#: Load button that could only fail once the download had run.
ONNX_PROSE_GRAPH = "onnx/model.onnx"
ONNX_TEXT_GRAPH = "onnx/text_model.onnx"
ONNX_VISION_GRAPH = "onnx/vision_model.onnx"


def onnx_export_graphs(names):
    """The graphs to open for this file listing, in load order, or `()`.

    **The single answer to "is this an export this app reads", shared by the page
    and the runner**, which is the whole reason it lives in this module. The
    AI Models page used to ask a weaker question than the runner answered —
    "any `.onnx` anywhere" against "these names in this folder" — and every
    disagreement between the two showed up as a Load button that failed at
    download time. Same defect in miniature as the engine-gap bug: an offer made
    on weaker evidence than the thing it offers requires.

    The dual branch is asked FIRST because a dual export ships `onnx/model.onnx`
    too — a merged graph this app never opens, and a third full copy of both
    towers if it were fetched.

    `names` are repo-relative and forward-slashed, so this reads the same whether
    it was handed a Hub listing or a walk of a snapshot on disk.
    """
    listing = frozenset(names)
    if ONNX_TEXT_GRAPH in listing:
        return ((ONNX_TEXT_GRAPH, ONNX_VISION_GRAPH)
                if ONNX_VISION_GRAPH in listing else ())
    if ONNX_PROSE_GRAPH in listing:
        return (ONNX_PROSE_GRAPH,)
    return ()


#: llama.cpp's single-file weights format (SPEC AI-11, `runners/llama_text.py`).
#: Unlike every other format in this module a `.gguf` needs no companion
#: config to identify — the vocabulary, the architecture and the model's own
#: chat template all live inside the one file's key-value metadata, which is
#: the reason GGUF is one file at all. So the presence check is the
#: extension, at the SNAPSHOT ROOT. (The removed `torch_text.py` read the same
#: evidence the other way round — "nothing but GGUF here" was its
#: wrong-format refusal, and it pointed the user at this engine. Since D416
#: only the engine that WANTS a GGUF reads this.)
#:
#: **Presence is not enough to call it TEXT, and that is a real bug this
#: module used to have.** GGUF is a container format, not a modality —
#: `city96/FLUX.1-dev-gguf` is an image model, `ggerganov/whisper.cpp`
#: publishes speech-recognition GGUFs, and a `has_gguf_weights` check alone
#: would tag either as `llamacpp-text` and put a Load button on the AI Models
#: page for a repo this runner cannot generate a token from — precisely the
#: failure `ai_models.py` used to describe in a comment about
#: `unsloth/FLUX.2-klein-4B-GGUF` before this runner existed to make the
#: mistake newly possible. `is_text_gguf` is the gate: it reads the file's OWN
#: `general.architecture` metadata (`gguf_architecture`) and checks it against
#: `GGUF_TEXT_ARCHITECTURES`, so a snapshot is only ever decisively
#: `llamacpp-text` when the GGUF itself says so — verified directly against a
#: real `city96/FLUX.1-dev-gguf` file (`general.architecture = "flux"`, not in
#: the table) and a real `unsloth/Qwen3.5-4B-GGUF` file (`"qwen35"`, in it),
#: 2026-08-21.
GGUF_EXTENSION = ".gguf"

#: llama.cpp's own architecture identifiers (`general.architecture` in a
#: GGUF's metadata) that denote a CAUSAL TEXT model — read directly off
#: `LLM_ARCH_NAMES` in llama.cpp's `src/llama-arch.cpp` at the commit this
#: runner vendors (SPEC AI-11, D411: llama-cpp-python 0.3.29 -> llama.cpp
#: `f05cf467`, 2026-06-13; re-read 2026-12-20 at 0.3.38 -> `f5e6915c`,
#: 2026-11-23, which added `lfm3` and `muse-glimmer` here — the two this app
#: curates — plus ~60 other names left OUT on purpose: encoders, audio/vision
#: towers and architectures no curated row serves), MINUS the entries in that same table that are not
#: causal text generation: the BERT/T5 families (encoders and
#: encoder-decoders), `wavtokenizer-dec` (an audio codec), the embedding
#: variants (`gemma-embedding`, `llama-embed`, `pangu-embedded`), `clip`
#: (the table's own comment: "dummy, only used by llama-quantize"), and the
#: vision-language architectures whose text tower this runner has no code
#: path for (`qwen2vl`, `qwen3vl`, `qwen3vlmoe`, `cogvlm`, `hunyuan_vl`,
#: `paddleocr`, `deepseek2-ocr`).
#:
#: A DENYLIST would need updating every time llama.cpp adds an architecture
#: this app has never heard of; this allowlist instead fails toward "not
#: decisively text" for anything new, which just means a fresh architecture
#: does not get a Load button here until this table is refreshed — a missed
#: model, not a mislabelled one. Recheck against
#: `https://raw.githubusercontent.com/ggml-org/llama.cpp/<vendored commit>/src/llama-arch.cpp`
#: whenever the pin in `llamacpp_text/pyproject.toml` moves.
GGUF_TEXT_ARCHITECTURES = frozenset({
    "llama", "llama4", "deci", "falcon", "grok", "gpt2", "gptj", "gptneox",
    "mpt", "baichuan", "starcoder", "refact", "bloom", "stablelm", "qwen",
    "qwen2", "qwen2moe", "qwen3", "qwen3moe", "qwen3next", "qwen35",
    "qwen35moe", "phi2", "phi3", "phimoe", "plamo", "plamo2", "plamo3",
    "codeshell", "orion", "internlm2", "minicpm", "minicpm3", "gemma",
    "gemma2", "gemma3", "gemma3n", "gemma4", "gemma4-assistant",
    "starcoder2", "mamba", "mamba2", "jamba", "falcon-h1", "xverse",
    "command-r", "cohere2", "dbrx", "olmo", "olmo2", "olmoe", "openelm",
    "arctic", "deepseek", "deepseek2", "deepseek32", "chatglm", "glm4",
    "glm4moe", "glm-dsa", "bitnet", "jais", "jais2", "nemotron",
    "nemotron_h", "nemotron_h_moe", "exaone", "exaone4", "exaone-moe",
    "rwkv6", "rwkv6qwen2", "rwkv7", "arwkv7", "granite", "granitemoe",
    "granitehybrid", "chameleon", "plm", "bailingmoe", "bailingmoe2",
    "dots1", "arcee", "afmoe", "ernie4_5", "ernie4_5-moe", "hunyuan-moe",
    "hunyuan-dense", "smollm3", "gpt-oss", "lfm2", "lfm2moe", "lfm3", "dream",
    "smallthinker", "llada", "llada-moe", "seed_oss", "grovemoe", "apertus",
    "minimax-m2", "rnd1", "mistral3", "eagle3", "mistral4", "mimo2",
    "step35", "maincoder", "kimi-linear", "talkie", "mellum", "muse-glimmer",
})

#: GGUF value-type codes this app can read directly (fixed-width scalars),
#: keyed to their byte width — from the GGUF spec's `gguf_type` enum.
_GGUF_SCALAR_SIZES = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1,
                      10: 8, 11: 8, 12: 8}
#: …and the two variable-width ones this app has to know how to SKIP: a
#: length-prefixed string (8) and a typed array (9), which can itself hold
#: strings — a GGUF's tokenizer vocabulary is exactly that, tens of thousands
#: of them, which is why `_gguf_skip_value` has to walk it rather than assume
#: a fixed width.
_GGUF_TYPE_STRING = 8
_GGUF_TYPE_ARRAY = 9

#: How much of a GGUF's own header this app reads before giving up on finding
#: `general.architecture`. Generous rather than tight: the key is written near
#: the very START of every GGUF llama.cpp's own converters produce — verified
#: directly (byte offset 70, key index 0) against a real
#: `unsloth/Qwen3.5-4B-GGUF` file, 2026-08-21 — so 2MB is headroom for an
#: unusual metadata ordering, not a budget this app expects to spend. A LOCAL
#: file read, never a network fetch (the caller has already downloaded or is
#: scanning an existing cache), so reading generously costs milliseconds, not
#: bytes billed to anyone's download.
_GGUF_HEADER_PEEK_BYTES = 2 * 1024 * 1024


def _gguf_read_string(buf: bytes, offset: int) -> tuple[str, int]:
    (length,) = struct.unpack_from("<Q", buf, offset)
    offset += 8
    text = buf[offset:offset + length].decode("utf-8", errors="replace")
    return text, offset + length


def _gguf_skip_value(buf: bytes, offset: int, value_type: int) -> int:
    if value_type == _GGUF_TYPE_STRING:
        _text, offset = _gguf_read_string(buf, offset)
        return offset
    if value_type == _GGUF_TYPE_ARRAY:
        (item_type,) = struct.unpack_from("<I", buf, offset)
        offset += 4
        (length,) = struct.unpack_from("<Q", buf, offset)
        offset += 8
        for _ in range(length):
            offset = _gguf_skip_value(buf, offset, item_type)
        return offset
    return offset + _GGUF_SCALAR_SIZES[value_type]


def _gguf_uint_by_suffix(path: str, suffix: str) -> int | None:
    """The one unsigned/signed-int GGUF header value whose key ends in `suffix`.

    Matched by SUFFIX rather than by a full key, because every architecture
    namespaces its own metadata (`qwen35.block_count`, `lfm2moe.expert_count`)
    and exactly one such key exists in a well-formed GGUF — so no caller needs
    to read `general.architecture` first, and an architecture this module has
    never heard of still answers.

    Bounded local peek, and fails toward None on every malformed shape: a
    truncated read, a missing magic, or a value type this app does not model
    is "cannot tell", never a crash and never a guess. That last case matters
    more than it looks — the peek is a fixed `_GGUF_HEADER_PEEK_BYTES` window
    and a GGUF's tokenizer arrays are megabytes wide, so a key that sorts
    after them is simply not visible from here and reads as None. Both keys
    this is used for sit in the architecture block, ahead of the tokenizer.
    """
    try:
        with open(path, "rb") as handle:
            buf = handle.read(_GGUF_HEADER_PEEK_BYTES)
    except OSError:
        return None
    try:
        if buf[:4] != b"GGUF":
            return None
        (kv_count,) = struct.unpack_from("<Q", buf, 16)
        offset = 24
        for _ in range(kv_count):
            key, offset = _gguf_read_string(buf, offset)
            (value_type,) = struct.unpack_from("<I", buf, offset)
            offset += 4
            if key.endswith(suffix) and value_type in (4, 5):
                fmt = "<I" if value_type == 4 else "<i"
                (value,) = struct.unpack_from(fmt, buf, offset)
                return value
            offset = _gguf_skip_value(buf, offset, value_type)
    except (struct.error, IndexError, UnicodeDecodeError):
        return None
    return None


def gguf_architecture(path: str) -> str | None:
    """`general.architecture` out of a GGUF file's own header, or None.

    A bounded LOCAL read (`_GGUF_HEADER_PEEK_BYTES`) and a hand-written
    parser rather than the `gguf` package: this module is stdlib-only and
    imported by every runner's own interpreter (see the module docstring),
    and `gguf` is a dependency only `diffusers_image/pyproject.toml`
    declares — pulling it in here would make every OTHER runner's venv able
    to import a package it never asked for, or would make this call silently
    unavailable in every venv that lacks it.

    Fails toward None — a truncated read (the peek window ended mid-value), a
    value type this app does not model, or a file that is not a GGUF at all
    are all "cannot tell", never a crash and never a guess. None is read by
    `is_text_gguf` as "not decisively text", which is the safe direction to
    fail in: a real text GGUF this cannot classify loses a Load button, an
    image or speech GGUF never gains one it would fail.
    """
    try:
        with open(path, "rb") as handle:
            buf = handle.read(_GGUF_HEADER_PEEK_BYTES)
    except OSError:
        return None
    try:
        if buf[:4] != b"GGUF":
            return None
        (kv_count,) = struct.unpack_from("<Q", buf, 16)
        offset = 24
        for _ in range(kv_count):
            key, offset = _gguf_read_string(buf, offset)
            (value_type,) = struct.unpack_from("<I", buf, offset)
            offset += 4
            if key == "general.architecture" and value_type == _GGUF_TYPE_STRING:
                value, _offset = _gguf_read_string(buf, offset)
                return value
            offset = _gguf_skip_value(buf, offset, value_type)
    except (struct.error, IndexError, UnicodeDecodeError):
        return None
    return None


def is_text_gguf(path: str) -> bool:
    """Would `llamacpp-text` actually load this GGUF — checked, not assumed
    from the extension alone. See `GGUF_TEXT_ARCHITECTURES`'s docstring."""
    return gguf_architecture(path) in GGUF_TEXT_ARCHITECTURES


def gguf_block_count(path: str) -> int | None:
    """The model's own transformer layer count out of its GGUF header, or None.

    **Why `llama_text.py` needs this at all.** Neither `llama-cpp-python`
    0.3.38's ctypes surface (0.3.29's too) nor any vendor SDK this app is willing to shell
    out to exposes available GPU memory — the bindings wrap `llama.h`, not
    the lower-level `ggml-backend.h` functions (`ggml_backend_dev_memory`)
    that would answer it, confirmed by reading the installed package's own
    `llama_cpp.py`. So there is no way to CALCULATE how many layers of a
    given model fit in whatever VRAM this machine has; the only honest
    alternative is to know the total layer count and TRY a shrinking sequence
    of offload counts, and this is where that number comes from.

    GGUF's own key convention is `<architecture>.block_count` — verified by
    downloading the real header bytes of `unsloth/Qwen3.5-4B-GGUF`,
    `unsloth/Qwen3.5-9B-GGUF` and `unsloth/Qwen3.8-27B-GGUF` on 2026-08-21
    (`qwen35.block_count` in all three, 32/32/65 respectively) rather than
    assumed from the spec alone. Matched by SUFFIX rather than requiring the
    caller to already know the architecture prefix: exactly one such key
    exists in a well-formed GGUF, so this needs no second read of
    `general.architecture` first, and works even for an architecture this
    module has never heard of.

    Same bounded local peek and the same fail-toward-None contract as
    `gguf_architecture` — a truncated read or a value type this app does not
    model is "cannot tell", never a crash and never a guess. Callers must
    treat None as "no sizing information", not as zero layers.
    """
    return _gguf_uint_by_suffix(path, ".block_count")


def gguf_expert_count(path: str) -> int | None:
    """How many experts a mixture-of-experts GGUF holds, or None if it is dense.

    Read for ONE decision, in `llama_text._offload_schedule`: a MoE model can
    be split a way a dense one cannot — its expert tensors are most of the
    weights but only a few of them are multiplied per token, so parking those
    on the CPU and keeping attention on the GPU costs far less speed than
    dropping whole layers does. Nothing else may branch on this; in
    particular it is NOT a quality or capability signal.

    None means "no expert weights to park", and a dense model genuinely has
    no such key — verified against the local cache on 2026-08-21, where
    `LFM2.5-8B-A1B` carries `lfm2moe.expert_count = 32` (with
    `expert_used_count = 4`) and `Qwen3.5-4B`, `gemma-4-E4B-it` and
    `LFM2.5-1.2B` carry no `expert`-prefixed key at all. Same suffix match,
    same bounded peek and the same fail-toward-None contract as
    `gguf_block_count` — see `_gguf_uint_by_suffix`.
    """
    return _gguf_uint_by_suffix(path, ".expert_count")


#: Curated `(repo, file)` pairs `runners/llama_text.py` actually
#: downloads, keyed by an OPAQUE id — the GGUF's own filename, never parsed
#: for structure. See that module's docstring for why there is no
#: `repo:quant` id grammar: a GGUF repo commonly publishes two dozen
#: quantizations of one model, so a model here is really a `(repo, filename)`
#: pair rather than something a bare repo id can address.
#:
#: **Here, in `formats.py`, for the reason `COMPONENT_REPOS` states about
#: itself**: the runner is a separate venv the server process cannot import,
#: and TWO readers need this exact mapping and must not be able to disagree
#: about it — the AI Models page (deciding whether a curated entry is already
#: "downloaded", by REPO id, since that is how the local Hub cache is keyed;
#: and refusing to also show it as an undifferentiated second "cached" row)
#: and the worker itself (resolving a bare repo id BACK to the recipe that
#: fetched it, `llama_text._resolve_model_id`, for the id shape the page's
#: cache scan hands back). `test_ai_formats.py` asserts every id here also
#: appears in `catalog.SUGGESTIONS["llamacpp-text"]`, so the two cannot drift.
#:
#: **`unsloth` is not a rule, and this table stopped pretending it was.** The
#: shortlist's smallest entry comes out of `LiquidAI/…`, the publisher's own
#: repo, because that is where LFM2.5 is published — nothing here reads the
#: owner, and a curated `(repo, file)` pair is as loadable from one namespace
#: as another.
GGUF_RECIPES = {
    "LFM3-1.7B-Q4_K_M.gguf": {
        "repo": "LiquidAI/LFM3-1.7B-GGUF",
        "file": "LFM3-1.7B-Q4_K_M.gguf",
    },
    "Qwen3.5-4B-Q4_K_M.gguf": {
        "repo": "unsloth/Qwen3.5-4B-GGUF",
        "file": "Qwen3.5-4B-Q4_K_M.gguf",
    },
    "gemma-4-E4B-it-Q4_K_M.gguf": {
        "repo": "unsloth/gemma-4-E4B-it-GGUF",
        "file": "gemma-4-E4B-it-Q4_K_M.gguf",
    },
    "gemma-4-12b-it-Q5_K_M.gguf": {
        "repo": "unsloth/gemma-4-12B-it-GGUF",
        "file": "gemma-4-12b-it-Q5_K_M.gguf",
    },
    "Qwen3.8-27B-UD-Q3_K_XL.gguf": {
        "repo": "unsloth/Qwen3.8-27B-GGUF",
        "file": "Qwen3.8-27B-UD-Q3_K_XL.gguf",
    },
    "Muse-Glimmer-1.5-30B-UD-Q3_K_XL.gguf": {
        "repo": "unsloth/Muse-Glimmer-1.5-30B-GGUF",
        "file": "Muse-Glimmer-1.5-30B-UD-Q3_K_XL.gguf",
    },
    "LFM2.5-24B-A2B-Q4_K_M.gguf": {
        "repo": "LiquidAI/LFM2.5-24B-A2B-GGUF",
        "file": "LFM2.5-24B-A2B-Q4_K_M.gguf",
    },
    "gemma-4-26B-A4B-it-UD-Q4_K_M.gguf": {
        "repo": "unsloth/gemma-4-26B-A4B-it-GGUF",
        "file": "gemma-4-26B-A4B-it-UD-Q4_K_M.gguf",
    },
    "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf": {
        "repo": "unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF",
        "file": "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf",
    },
}


def gguf_repo_for(model_id: str) -> str:
    """The Hub repo id `model_id` actually names, resolving a curated
    filename key (a `GGUF_RECIPES` key such as `"Qwen3.5-4B-Q4_K_M.gguf"`) to
    its `repo`; any other `model_id` is already a bare repo id and is
    returned unchanged.

    Item 1 (code review): `llama_text.download`'s `file`-override branch
    inlined exactly this `model_id in GGUF_RECIPES` check to find the repo a
    curated key means, but the route that VALIDATES `file` before ever
    calling `download`
    (`ai_runtime._validate_download_file` -> `_repo_gguf_siblings`) passed
    `model_id` to `huggingface_hub.list_repo_files` verbatim — a curated key
    is never a real Hub repo id, so that lookup 400'd before `download` was
    ever reached, and a curated key + a valid `file` could never actually
    work end to end. Both call sites now share this one mapping so they
    cannot drift apart again."""
    recipe = GGUF_RECIPES.get(model_id)
    return recipe["repo"] if recipe is not None else model_id


# ---------------------------------------------------------------------------
# Picking ONE GGUF file out of an arbitrary repo's own listing (D412).
#
# `GGUF_RECIPES` above is 5 keys over 3 repos — a hand-curated shortcut, not
# a limit llama.cpp itself imposes. Any Hub repo that carries a root-level
# GGUF is loadable by `llama_cpp.Llama`; the only reason an uncurated one was
# previously refused is that this app had no rule for choosing WHICH of a
# repo's 20-30 quantizations a bare repo id should mean. This section is that
# rule, used by both `llama_text._resolve_model_id` (worker side, an
# uncurated repo id) and `hub_models.py`'s search (page side, deciding
# whether a GGUF search result is actionable) — the same "one answer, two
# readers" shape `GGUF_RECIPES` itself states above, and for the identical
# reason: the two must not be able to disagree about which file a repo id
# means.
#
# **Deterministic, not hardware-aware, and that is a considered choice, not
# an oversight.** A model id has to determine the same bytes on a 6GB laptop
# and a 24GB desktop — `catalog.SUGGESTIONS["llamacpp-text"]`'s own
# `size_gb` field is a promise that breaks the moment resolution varies by
# machine, and `ai_runtime.py`'s downloaded/curated join keys entries by
# FILENAME for the same reason. A hardware BUDGET was considered and
# rejected on a harder ground than non-determinism: there is nothing to
# budget against. `llama_cpp.py`'s ctypes bindings expose no
# `ggml_backend_dev_memory` or any other free-VRAM query (confirmed by
# reading the installed bindings — see `llama_text.py`'s own "sized by
# trying, not calculating" note), so a "budget" would be total system RAM or
# a guess, not a measurement. What makes hardware-blindness AFFORDABLE rather
# than reckless is `llama_text._offload_schedule`: an over-large pick
# degrades to partial or full CPU offload instead of failing, so the cost of
# picking too big is a slower load, never a crash — the one cost backoff
# cannot undo is the DOWNLOAD itself, which is exactly why the suffix
# priority below starts at Q4_K_M rather than at the true smallest quant a
# repo might publish.
#
# **The exclusion rules were measured, not assumed.** Split shards and
# subdirectories were checked against five real repos (`unsloth/Qwen3.5-9B-GGUF`,
# `unsloth/Qwen3.8-27B-GGUF`, `unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF`,
# `bartowski/Qwen_Qwen3-8B-GGUF`, `ornith-ai/Ornith-1.0-9B-GGUF`) on
# 2026-08-21; the auxiliary-filename list was widened past that single pass —
# an initial guess of `mmproj` / `mtp-` / `draft` (from ONE observed file,
# `MTP/mtp-Qwen3.8-27B-Q4_0.gguf`) was re-checked against ~200 real
# `text-generation` + `gguf`-tagged repos (2637 GGUF filenames) before being
# trusted: `mmproj` and `draft` held as plain substrings, `mtp-` was WRONG as
# an anchored pattern (`RVN-Q4_K_M-mtp.gguf` — the dash comes BEFORE "mtp",
# not after, in the common suffix form) and is now a bare substring too, and
# `projector` was found and added (`llama-3.2-11B-vision_f16_projector.gguf`
# — an mmproj-shaped file that never contains the string "mmproj" at all).
# `specul`/`speculative` was tried and REJECTED: it false-positive-matched a
# real fine-tune name, `DeepSeek-R1-Distill-Qwen-1.5B-GRPO-SpeculativeReasoner`,
# that is not a draft model at all. Multimodal projectors are NOT
# theoretical for a text-generation picker either — every mmproj-carrying
# repo found in that scan (`prism-ml/Bonsai-27B-gguf` and its ternary
# sibling) is tagged `pipeline_tag: text-generation`, the base LLM and its
# projector sharing one repo, so this exclusion is load-bearing on the exact
# path this picker serves, not a precaution against a shape that cannot
# occur here.

#: A GGUF this app must never offer as "the chat model", even though it is an
#: ordinary single file a naive scan would rank — auxiliary weights
#: llama.cpp's own ecosystem ships ALONGSIDE a standalone causal-LM
#: checkpoint rather than as one. Bare substrings, not anchored patterns —
#: see the section note above for why `mtp-` (anchored) missed real files an
#: unanchored `mtp` does not.
GGUF_AUXILIARY_RE = re.compile(r"mmproj|mtp|draft|projector", re.IGNORECASE)

#: A multi-part GGUF shard (`-00001-of-00005.gguf`). `download()`
#: (`worker_base.download_file`) fetches exactly ONE file, so a split
#: quantization can never be assembled by this runner's existing download
#: path — excluding it from candidacy costs nothing this runner could have
#: served anyway. Observed only under a `BF16/` subdirectory in the sample
#: above, so `pick_gguf_file`'s subdirectory exclusion already catches every
#: split file seen in practice; this regex is the belt to that suspenders; in
#: case a future repo ships a split quantization at its root.
GGUF_SPLIT_RE = re.compile(r"-\d{5}-of-\d{5}\.gguf$", re.IGNORECASE)

#: Standard llama.cpp quantization suffixes this picker will choose between,
#: MOST-preferred first. Starts at `Q4_K_M` rather than a smaller K-quant
#: (`Q3_K_M`, `Q2_K`) DELIBERATELY: those exist and are sometimes smaller,
#: but this is the one list where being wrong is expensive in a way
#: `llama_text._offload_schedule`'s backoff cannot fix — a pick that is too
#: LARGE for the GPU degrades to a slower load, but a pick that is too SMALL
#: (an aggressively quantized, noticeably degraded model) downloads exactly
#: as many bytes and then answers worse, which backoff has no lever for at
#: all. `Q4_K_M` is the community's own floor for "still a reliable
#: general-purpose quant" — the branch's own curated table never suggests
#: anything below it either (its cheapest entries are Q4_K_M/Q5_K_M).
#: `Q6_K`/`Q8_0` are ranked last among NAMED suffixes because they are closer
#: to unquantized than to the sweet spot most repos are downloaded for.
GGUF_SUFFIX_PRIORITY = (
    "Q4_K_M", "Q4_K_S", "IQ4_NL", "IQ4_XS", "Q4_1", "Q4_0",
    "Q5_K_M", "Q5_K_S", "Q5_1", "Q5_0",
    "Q6_K",
    "Q8_0",
)

#: The quantization token right before `.gguf` — optionally prefixed by
#: unsloth's `UD-` dynamic-quant marker — e.g. `Q4_K_M` out of
#: `...-Q4_K_M.gguf`, or `Q3_K_XL` (`ud` set) out of `...-UD-Q3_K_XL.gguf`.
#: Anchored to the literal end of the filename, so `.search()` can only
#: succeed at the one position adjacent to `.gguf`, never on an
#: accidental earlier substring. Matches nothing for an unsuffixed file
#: (`model.gguf`) or a full-precision one (`BF16`/`F16`/`F32` are not shaped
#: like `<letters><digit>` immediately followed by `.gguf`), which is
#: deliberate: neither should be picked BY SUFFIX, only as a last-resort
#: single-candidate fallback (`pick_gguf_file`).
_GGUF_QUANT_TOKEN_RE = re.compile(
    r"(?:^|[-_.])(?P<ud>UD-)?(?P<token>[A-Za-z]{1,2}\d(?:_[A-Za-z0-9]+)*)\.gguf$",
    re.IGNORECASE,
)
#: The bit-width family a quant token names — `Q4_K_M`/`IQ4_XS` are both
#: family `4`. Matched separately from the full suffix table because
#: unsloth's dynamic quants (`UD-Q3_K_XL`) do not share an exact suffix with
#: any plain quant — "XL" names a per-layer bit ALLOCATION, not a fixed
#: width — so family membership is the only reliable signal for THOSE files.
_GGUF_FAMILY_RE = re.compile(r"^I?Q(\d)", re.IGNORECASE)
#: Plain (non-dynamic) families this picker will rank at all — everything
#: below 4 bits is excluded UNLESS it is a `UD-` dynamic quant, whose
#: per-layer allocation is specifically engineered to stay usable at a lower
#: AVERAGE bit width (the branch's own curated 27B entry is `UD-Q3_K_XL`,
#: a family-3 dynamic quant, for exactly this reason). A plain, uniform
#: sub-4-bit quant has no such engineering behind it and is excluded.
_GGUF_NAMED_FAMILIES = frozenset({4, 5, 6, 8})


def _gguf_rank(filename: str) -> tuple[int, int] | None:
    """`filename`'s sort key for `pick_gguf_file` — smaller sorts first
    (more preferred) — or None to exclude it from ranked candidacy.

    Four tiers, described in ascending (best-to-worst) order:

    0. A plain (non-`UD-`) NAMED suffix, ranked by `GGUF_SUFFIX_PRIORITY`'s
       own order.
    1. A plain named suffix `GGUF_SUFFIX_PRIORITY` does not list by exact
       name but whose family (`Q4`/`Q5`/`Q6`/`Q8`) is still one of the four
       ranked ones — a suffix variant this table has not been taught yet,
       ranked below every NAMED suffix in the same family rather than
       excluded outright.
    2. A `UD-` dynamic quant of one of the four ranked families — eligible,
       per the module note above, but ranked below every plain quant of any
       ranked family, since a plain quant needs no engineering to stay
       usable at that width.
    3. A `UD-` dynamic quant of an UNRANKED (sub-4-bit) family — eligible
       ONLY because it is dynamic, and ranked last: this is the tier the
       branch's own curated `UD-Q3_K_XL` entry would land in.

    A plain sub-4-bit quant, an unquantized file (`BF16`/`F16`/`F32`), or a
    filename with no recognisable quant token at all returns None — not a
    tier, EXCLUDED. `pick_gguf_file`'s single-candidate fallback is the only
    way one of those is ever chosen, and only when nothing else competes.
    """
    match = _GGUF_QUANT_TOKEN_RE.search(filename)
    if not match:
        return None
    token = match.group("token").upper()
    is_ud = bool(match.group("ud"))
    family_match = _GGUF_FAMILY_RE.match(token)
    if not family_match:
        return None
    family = int(family_match.group(1))
    ranked_family = family in _GGUF_NAMED_FAMILIES
    if not ranked_family and not is_ud:
        return None
    try:
        suffix_rank = GGUF_SUFFIX_PRIORITY.index(token)
    except ValueError:
        suffix_rank = len(GGUF_SUFFIX_PRIORITY)
    if ranked_family:
        tier = 2 if is_ud else (0 if token in GGUF_SUFFIX_PRIORITY else 1)
    else:
        tier = 3
    return (tier, suffix_rank)


def pick_gguf_file(filenames) -> str | None:
    """The one GGUF file `filenames` (a repo's own listing, root-relative)
    means as a chat model — or None when nothing here qualifies.

    **This is the whole of Piece 1** (D412): given ANY Hub repo's file
    listing, decide which single `.gguf` a bare repo id resolves to, the same
    question `GGUF_RECIPES` answers by hand for 5 curated filenames. Three
    passes:

    1. Exclude by SHAPE — a subdirectory entry (`BF16/model.gguf`, sidesteps
       both the unquantized-BF16 case and every split shard observed, since
       both live under a subdirectory in every sample checked), a non-GGUF
       file, a multi-part shard (`GGUF_SPLIT_RE`), or an auxiliary weight
       (`GGUF_AUXILIARY_RE`) — regardless of what its own quant suffix says.
    2. RANK what is left by `_gguf_rank` and take the best-ranked file, when
       anything ranks at all.
    3. Only when NOTHING ranks (no recognisable quant token anywhere) and
       there is EXACTLY ONE eligible file, fall back to it — the same
       "no ambiguity, nothing to guess between" rule
       `llama_text._resolve_model_id` already uses for a curated repo with
       one recipe. With MORE than one unranked candidate, refuse: picking
       the smallest of them would risk exactly what this function exists to
       avoid, an `mmproj` or a draft model offered as the chat model.
    """
    candidates = []
    for name in filenames:
        if not isinstance(name, str) or "/" in name:
            continue
        if not name.lower().endswith(GGUF_EXTENSION):
            continue
        if GGUF_SPLIT_RE.search(name) or GGUF_AUXILIARY_RE.search(name):
            continue
        candidates.append(name)
    if not candidates:
        return None
    ranked = sorted(
        (rank_and_name for rank_and_name in
         ((_gguf_rank(name), name) for name in candidates)
         if rank_and_name[0] is not None),
        key=lambda pair: (pair[0], pair[1]),
    )
    if ranked:
        return ranked[0][1]
    if len(candidates) == 1:
        return candidates[0]
    return None


def gguf_candidate_files(siblings) -> list[str]:
    """Root-level, non-auxiliary GGUF filenames out of a repo's own
    `siblings` listing (dicts with `rfilename`, or bare filename strings —
    either shape a caller's own `raw["siblings"]` might already be in), with
    a multi-part shard set (`GGUF_SPLIT_RE`) COLLAPSED to its first part —
    one entry per distinct WEIGHT VARIANT the repo ships, not one per file
    on disk.

    Item 5 (SPEC AI-19 round 2): `hub_models._count_variants` used to
    exclude helper files with its own narrower `("mmproj", "vision")`
    substring list, so a `mtp-`/`draft-`/`projector`-named auxiliary file
    `pick_gguf_file` already knows to refuse could still inflate a repo's
    variant count by one, AND a sharded quant (`-00001-of-00005.gguf`)
    counted once per shard rather than once per quantization. Reusing
    `pick_gguf_file`'s own `GGUF_SPLIT_RE`/`GGUF_AUXILIARY_RE` here means
    the two can never quietly disagree about what counts as a real,
    downloadable quantization again — one filter, two callers.
    """
    names = []
    for entry in siblings or []:
        name = entry.get("rfilename") if isinstance(entry, dict) else entry
        if isinstance(name, str):
            names.append(name)
    candidates: list[str] = []
    seen_shard_bases: set[str] = set()
    for name in names:
        if "/" in name or not name.lower().endswith(GGUF_EXTENSION):
            continue
        if GGUF_AUXILIARY_RE.search(name):
            continue
        split_match = GGUF_SPLIT_RE.search(name)
        if split_match:
            base = name[:split_match.start()]
            if base in seen_shard_bases:
                continue
            seen_shard_bases.add(base)
        candidates.append(name)
    return candidates


def gguf_file_is_downloadable(filename: str) -> bool:
    """Whether `filename` (one entry out of `gguf_candidate_files`) names a
    file a per-variant download can actually fetch and use on its own.

    `gguf_candidate_files` deliberately keeps ONE entry — shard part 1 —
    per multi-part `-00001-of-0000N.gguf` set, because that is correct for
    COUNTING distinct weight variants a repo ships. But shard part 1 alone
    is not a servable model: `pick_gguf_file` itself refuses every shard
    (`GGUF_SPLIT_RE`), so a download of just that file leaves a runner
    unable to load anything. This is the one-line test every caller that
    turns a candidate into an offered Download action must run first —
    `hub_models._model_row`'s `variants` array, and `ai_runtime.
    _validate_download_file`'s server-side gate — so the two can never
    quietly disagree about which files are actually fetchable.
    """
    return not GGUF_SPLIT_RE.search(filename)


def gguf_quant_token(filename: str) -> str | None:
    """The quantization token literally in `filename`'s own name — e.g.
    `Q4_K_M` out of `...-Q4_K_M.gguf`, or `UD-Q3_K_XL` out of unsloth's
    dynamic-quant naming — or None when the filename carries no recognisable
    token (an unsuffixed `model.gguf`, or a full-precision `BF16`/`F16`/`F32`
    file, neither of which is shaped like a quant suffix).

    Public because the Hub search join (`hub_models.py`) reads it for the
    row's Quant column: this is a REAL published fact — the one file that
    would actually download says what it is — unlike inferring a model's
    precision by matching substrings in its repo NAME, which is the guess
    the plan this function serves explicitly rejects. Reuses
    `_GGUF_QUANT_TOKEN_RE` rather than a second pattern, so the Quant column
    and `pick_gguf_file`'s own ranking can never read a filename's token
    differently.
    """
    match = _GGUF_QUANT_TOKEN_RE.search(filename)
    if not match:
        return None
    token = match.group("token").upper()
    return f"UD-{token}" if match.group("ud") else token


# --------------------------------------------------------------- SPEC AI-24
#: "Best quality that still fits" order — most-preferred first — used ONLY by
#: `select_gguf_recipe` below, a caller that already knows its own memory
#: budget. **Deliberately a SEPARATE table from `GGUF_SUFFIX_PRIORITY`**, not
#: a reordering of it: that table encodes `pick_gguf_file`'s hardware-BLIND
#: default (D412's considered rejection of a budget — a bare repo id must
#: resolve to the same bytes on every machine) and starts at `Q4_K_M`
#: deliberately, never offering anything larger by default. This table is
#: the opposite question — given a KNOWN budget, which of a repo's OWN
#: quantizations is the best one that fits — so it runs the full quality
#: range top to bottom, largest/highest-fidelity first.
#:
#: **Ordered by real BIT WIDTH, not by "named quants then every IQ variant"**
#: (code review finding 5) — SPEC item 14's own list happened to write the
#: four `IQ*` rows last, and taking that literally put a 4-bit `IQ4_XS`
#: AFTER a 2-bit `Q2_K`, so a repo offering both, on a budget both fit,
#: returned the LOWER-quality file — the exact opposite of this table's own
#: purpose. `IQ4_XS` is interleaved into the 4-bit tier, `IQ3_M` into the
#: 3-bit tier, `IQ2_M` into the 2-bit tier; `IQ1_M` has no plain sibling
#: at 1-bit and stays the bottom rung. Within one bit-width tier a PLAIN
#: quant still outranks its `IQ` sibling — the same "no engineering needed
#: at that width" precedence `_gguf_rank`'s dynamic-quant tiers already use
#: for `pick_gguf_file`. `Q6_K_L` (llama.cpp's mixed-precision "L" variant,
#: heavier layers kept at a higher bit width) sits between `Q6_K` and
#: `Q5_K_M` on the identical reasoning: a named variant of a ranked family,
#: not a family of its own.
GGUF_QUALITY_ORDER: tuple[str, ...] = (
    "Q8_0",
    "Q6_K", "Q6_K_L",
    "Q5_K_M", "Q5_K_S",
    "Q4_K_M", "Q4_K_S", "Q4_0", "IQ4_XS",
    "Q3_K_M", "Q3_K_S", "IQ3_M",
    "Q2_K", "IQ2_M",
    "IQ1_M",
)

#: The quant token immediately before an OPTIONAL multi-part shard suffix and
#: `.gguf` — e.g. `Q4_K_M` out of both `model-Q4_K_M.gguf` and
#: `model-Q4_K_M-00001-of-00003.gguf`. Deliberately more permissive than
#: `_GGUF_QUANT_TOKEN_RE` (which anchors the token to the literal end of the
#: filename): a shard file's last path component is the `-NNNNN-of-NNNNN`
#: marker, not the quant token, and `select_gguf_recipe` has to group a
#: shard set by the token that precedes it in order to collapse the set into
#: one candidate at all.
_QUALITY_TOKEN_RE = re.compile(
    r"(?:^|[-_.])(?P<token>I?Q\d(?:_[A-Za-z0-9]+)*)(?:-\d{5}-of-\d{5})?\.gguf$",
    re.IGNORECASE,
)


def _quality_token(filename: str) -> str | None:
    """`filename`'s `GGUF_QUALITY_ORDER` token, or None when it names no
    token this ladder ranks — an unlisted variant (a plain sub-4-bit quant,
    an unquantized `BF16`/`F16`/`F32`, or a naming scheme this table simply
    has not been taught) is excluded from budget-aware candidacy rather than
    guessed at, the same "no evidence, no guess" rule `_gguf_rank` already
    keeps for the hardware-blind picker."""
    match = _QUALITY_TOKEN_RE.search(filename)
    if not match:
        return None
    token = match.group("token").upper()
    return token if token in GGUF_QUALITY_ORDER else None


def select_gguf_recipe(files: dict[str, int | None], budget_bytes: float | None,
                       params: float | None = None) -> tuple[str, int] | None:
    """The best-quality GGUF candidate `files` (a repo's OWN root-relative
    listing, filename -> size in bytes) offers that still fits `budget_bytes`
    — or the single best-quality candidate when `budget_bytes` is None (no
    machine budget known yet) — as `(representative_filename, total_bytes)`,
    or None when nothing here qualifies or nothing fits.

    **Shard sets collapse to ONE candidate at the summed size.** A repo that
    splits `Q4_K_M` across `-00001-of-00003.gguf` / `-00002-of-00003.gguf` /
    `-00003-of-00003.gguf` is one 3-part DOWNLOAD, not three independent
    files any one of which alone would look like it fits — judging shard 1
    alone against the budget is exactly how a 3-shard model would silently
    look like it fits when the whole download does not. Every filename
    carrying the same `_quality_token` is summed into one group and reported
    under its lowest-sorting member's name (the shard set's own first part,
    or the sole file when there is no shard suffix at all).

    **Auxiliary weights and subdirectory entries are excluded**, reusing
    `GGUF_AUXILIARY_RE` and the same `"/" in name` rule `pick_gguf_file`
    applies — an `mmproj` file ranking as though it were a smaller chat-model
    quant would be the same wrong offer that function already refuses to make.

    A missing size (`None`) is estimated two ways, in precedence order.
    **A PARTIALLY-known shard set** (some parts sized, some not -- code
    review) estimates the missing parts from the KNOWN parts' own average:
    shards of one quantization are near-equal size by construction, so a
    sibling's real, measured size is better evidence than a formula, and
    this needs no `params` at all. Dropping the unsized shards from the sum
    instead (this function's own bug until the fix) always UNDERCOUNTS the
    real download -- exactly backwards for a budget picker. **A FULLY-unsized
    group** falls back to `params x bytes_per_param`, sharing `fit.QUANT_
    BYTES_PER_PARAM` rather than a second, driftable copy of the same table
    (SPEC item 14's own instruction) -- imported lazily so a bare `import
    formats` (the shape a worker's interpreter loads this module in, per the
    module's own top-of-file note) never pays for `fused_render.ai.fit`'s
    import unless this function is actually called, which no worker path
    does. With no known size AND no `params`, the group is excluded from
    candidacy outright -- a caller-facing default of "no size, no evidence"
    rather than a silent zero that would make an unsized file look free.
    """
    groups: dict[str, list[str]] = {}
    for name in files:
        if "/" in name or not name.lower().endswith(GGUF_EXTENSION):
            continue
        if GGUF_AUXILIARY_RE.search(name):
            continue
        token = _quality_token(name)
        if token is None:
            continue
        groups.setdefault(token, []).append(name)

    candidates = []
    for token, names in groups.items():
        names.sort()
        sizes = [files[name] for name in names]
        known = [size for size in sizes if size is not None]
        if known:
            # A PARTIALLY-known shard set estimates the MISSING members from
            # the known ones' own average, rather than silently dropping
            # them from the sum (the bug this branch fixes, code review) --
            # shards of one quantization are near-equal size by
            # construction (llama.cpp splits a GGUF by byte offset, not by
            # tensor boundary), so a sibling's real, MEASURED size is
            # better evidence for an unmeasured shard than the params x bpp
            # table below, and needs no `params` argument to use at all.
            # Dropping the missing shard entirely (the old behaviour) always
            # UNDERCOUNTS the real download -- exactly backwards for a
            # budget picker, whose whole job is never recommending a quant
            # that does not actually fit.
            average = sum(known) / len(known)
            total = sum(known) + average * (len(sizes) - len(known))
        elif params is not None:
            from fused_render.ai import fit  # lazy: see docstring above

            total = params * fit.quant_bytes_per_param(token)
        else:
            continue
        candidates.append((token, names[0], total))

    ranked = sorted(candidates, key=lambda c: GGUF_QUALITY_ORDER.index(c[0]))
    if budget_bytes is None:
        return (ranked[0][1], ranked[0][2]) if ranked else None
    for _token, name, total in ranked:
        if total <= budget_bytes:
            return name, total
    return None


#: Quantization methods NO engine in this app can read, so a repo declaring one
#: is not offered a Load button (`loaders()` below) whatever else its snapshot
#: contains. AWQ, GPTQ and compressed-tensors each need a package no runner
#: here installs; bitsandbytes is the one with a story.
#:
#: **This was a dict of refusal SENTENCES until D416, and the sentences went
#: with the runner that printed them.** `runners/torch_text.py` raised
#: "`<repo>` is an AWQ checkpoint, which needs a package this runner does not
#: ship" so that a user reading a bare `ImportError` several frames inside a
#: transformers loader could tell a wrong-format repo from a broken download.
#: With that runner removed, the only consumer left is `unloadable_quant()`,
#: which reads the KEYS — so the values were inert prose and are gone rather
#: than kept warm for a runner that may never exist. `mlx-text` is now the only
#: engine this gate protects, and it needs no per-method sentence: mlx-lm reads
#: MLX-packed or plain safetensors and nothing else, so "not one of these four"
#: is the whole of the question here.
#:
#: **The bitsandbytes entry carries a measurement that has now been asked and
#: answered twice, and the second answer is why this comment survived the
#: deletion.** It first said "needs bitsandbytes and an NVIDIA GPU — this
#: runner ships neither", which stopped being true: bitsandbytes 0.50.1 is MIT,
#: publishes wheels and no sdist for macos arm64, manylinux x86_64 and aarch64,
#: win_amd64 and win_arm64 (checked 2026-08-21, so AI-2a's wheels-only rule
#: would not have blocked it), and documents a dedicated CPU build. So the
#: question became whether 4-bit NF4 is fast enough on a CPU to be worth
#: offering, and it was MEASURED rather than argued:
#: `unsloth/Qwen3-4B-Instruct-2507-unsloth-bnb-4bit` loads on
#: `device_map="cpu"` and generates correct, coherent text (219 `Linear4bit`
#: modules, no error) at half the resident memory of bf16 (4.16GB peak RSS
#: against 8.55GB) — and 3.6x SLOWER per token, 0.65 tok/s against 2.33,
#: uncontended, same prompt and same 4B base. Quantization there bought memory
#: and spent the one resource a CPU path has least of.
#:
#: **That measurement was on Apple Silicon and it explicitly asked for an x86
#: re-measurement before anyone reversed the refusal. D416 is that
#: re-measurement, and it removed the engine instead.** On Linux x86_64 (Ryzen
#: 5 9600X, Radeon RX 9060 XT), same prompt, same 128-token cap, back to back:
#: transformers managed 12.6 tok/s on the ROCm GPU and 2.7 on the CPU, while
#: llama.cpp reading a Q5_K_M GGUF of the same model managed 53.4 and 6.4 — 4.2x
#: and 2.4x, at a third of the download and a third of the peak RSS. So the open
#: question ("is quantized CPU inference on x86 worth installing bitsandbytes
#: for?") is settled in a way that makes the original framing obsolete: the
#: quantized path this app offers is GGUF through llama.cpp, which needs no
#: extra package and beats the unquantized transformers path it would have been
#: competing with. There is nothing left here to re-measure.
UNLOADABLE_QUANT = frozenset({"awq", "gptq", "bitsandbytes", "compressed-tensors"})

#: The runners whose format evidence also settles WHAT THE MODEL IS. A
#: `weights.npz` is a Whisper conversion and nothing else; a `model_index.json`
#: is a diffusion pipeline. The safetensors text runner is the opposite case — a
#: directory of safetensors says nothing about the modality — so a match there
#: never implies a capability. (It was "the two text runners" until D416 removed
#: the transformers family; one runner reads that format now, and the reason it
#: is not decisive is unchanged, because the reason was about the FORMAT.)
#:
#: `parakeet-mlx` is gone (D406) and was never added here: the branch that
#: recognises a NeMo ASR `target` claims no runner (see `loaders()`), so there
#: is no code for this tuple to list. A NeMo ASR snapshot is still decisive —
#: the config names an ASR class nothing else in this app can read — it is
#: just decisive about matching NOTHING, which the early return in `loaders()`
#: enforces directly rather than through this table.
DECISIVE = ("faster-whisper", "mlx-whisper", "mflux-image", "ltx-video",
            # A root `rl_agent_config.json` is Laya's decision-head config and
            # nothing else's (D887) — it is what separates a Laya checkpoint
            # from the sentiment BERTs that share its `text-classification`
            # card tag, so the claim settles the modality as surely as a
            # `weights.npz` does.
            "laya-mlx",
            # The ONNX Laya export is decisive for the same reason, and by the
            # `laya` section of its `config.json` (D1804): none of its
            # ModernBERT config keys would say "decision model", and without
            # these codes a cached export with no card would classify as an
            # embedder (`onnx-embed`) or as nothing. Spelled literally, like
            # the embedding codes below, because `LAYA_ONNX_RUNNERS` is
            # defined after this tuple.
            "laya-onnx", "laya-onnx-migraphx",
            # Only curated repo ids reach it (`VISION_TORCH_RECIPES`), so the claim is exact.
            "vision-torch",
            # The CUDA variant, for the diffusers variants' reason below:
            # membership is a statement about the FORMAT, not the machine.
            "vision-torch-cuda",
            "mlx-audio-tts",
            # A root `model.onnx` + `voices.bin` + `tokens.txt` with espeak-ng
            # data is Kokoro's sherpa export and nothing else's.
            "sherpa-tts",
            "diffusers-image",
            # Every hardware variant of the diffusers runner, because membership
            # here is a statement about the FORMAT — a `model_index.json` is a
            # diffusion pipeline whichever wheel opens it — and not about a
            # machine. Listing only the CPU row would make capability inference
            # depend on which build happens to be registered, so a build that
            # ever shipped the accelerated rows alone would silently stop
            # putting "text to image" on a cached FLUX card. `mlx-text` is
            # the counter-case and stays OUT, for the reason the removed
            # `transformers-text*` rows also did: a directory of safetensors
            # says nothing about the modality, whichever engine opens it.
            "diffusers-image-cuda", "diffusers-image-rocm",
            # A root-level `.gguf` is llama.cpp's format and nothing else in
            # this app reads one for TEXT (SPEC AI-11) — the diffusers image
            # runner's own GGUF use is a swapped-in COMPONENT of an otherwise
            # ordinary pipeline (`COMPONENT_REPOS`), not a snapshot whose root
            # is a bare `.gguf`, so the two cannot collide. Both llama.cpp
            # builds, for the same reason the diffusers hardware variants are
            # both listed above: format evidence, not a fact about a machine.
            # Spelled literally rather than via `LLAMACPP_RUNNERS` because that
            # tuple (like `DIFFUSERS_RUNNERS`) is defined further down this
            # module, alongside `loaders()` — the same order this file already
            # keeps for the diffusers pair just above.
            "llamacpp-text", "llamacpp-text-vulkan",
            # A `siglip`/`clip` model_type is decisive too, and it has to be: a
            # dual encoder is a directory of weights like any other, so without
            # this the text branch would claim it and a cached SigLIP card would
            # offer to load a vision-text encoder as a chat model. Every code
            # appears for `DIFFUSERS_RUNNERS`' reason — membership is a
            # statement about the FORMAT, and a config saying `siglip` says the
            # same thing whichever engine opens it. That covers BOTH weight
            # layouts: an `onnx-community/*-ONNX` export carries the same
            # `model_type: siglip` with an `onnx/` tree instead of
            # `model.safetensors`, and without its codes here a cached export
            # with no pipeline_tag would come back with NO capability at all —
            # `hub_cache._resolve` would find no candidate runner and the card
            # would show a repo nothing can load. All spelled literally rather
            # than via `ONNX_EMBED_RUNNERS` for the same forward-declaration
            # reason `LLAMACPP_RUNNERS` is spelled literally just above.
            "mlx-embed",
            "onnx-embed", "onnx-embed-cuda", "onnx-embed-rocm")


def unloadable_quant(config: dict) -> str | None:
    """The quant method nothing here can read, or None — see `UNLOADABLE_QUANT`."""
    block = config.get("quantization_config")
    method = block.get("quant_method") if isinstance(block, dict) else None
    if isinstance(method, str) and method.lower() in UNLOADABLE_QUANT:
        return method.lower()
    return None


def has_ct2_weights(names) -> bool:
    return CT2_WEIGHTS in names


def is_sherpa_transducer_snapshot(names) -> bool:
    """All four files of a sherpa-onnx transducer export at the snapshot root.

    Keyed on the NAMES, because the export carries no `config.json` for the
    NeMo check (`is_parakeet_checkpoint`) to read. All four, not any: an
    `encoder.int8.onnx` alone is a fragment, and the runner's `load()` would
    refuse it with a file-not-found from inside sherpa.
    """
    return all(name in names for name in SHERPA_TRANSDUCER_FILES)


def has_gguf_weights(names) -> bool:
    """A `.gguf` file at the snapshot ROOT — `names` is a top-level listing,
    never a recursive walk, so this cannot fire on a GGUF sitting inside some
    other pipeline's subfolder (`COMPONENT_REPOS`'s FLUX transformer is one).

    PRESENCE only — a container fact, not a modality one. `ai_models.py` uses
    this alone for its cosmetic "library: gguf" tag, which is honest about
    ANY GGUF repo whatever it contains. `loaders()` below asks the stricter
    question (`is_text_gguf`) before calling one decisively `llamacpp-text`.
    """
    return any(str(name).lower().endswith(GGUF_EXTENSION) for name in names)


def has_mlx_whisper_weights(names) -> bool:
    """The DISTINCT spellings only — see `is_mlx_whisper_snapshot` for the full
    test a runner and the page should ask."""
    return any(name in names for name in MLX_WHISPER_WEIGHTS)


def is_mlx_whisper_config(config: dict) -> bool:
    """The native whisper `ModelDimensions` config, which no transformers or
    NeMo checkpoint carries."""
    return sum(key in config for key in MLX_WHISPER_CONFIG_KEYS) >= 2


def is_mlx_whisper_snapshot(names, config: dict) -> bool:
    """Would `mlx_whisper.load_models` accept this snapshot?

    Either a distinctly-named weight file, or the transformers-shared
    `model.safetensors` with the whisper-shaped config beside it — the layout
    the newer quantized mlx-community re-uploads ship, which the filename test
    alone refused (the bug this function fixed).
    """
    if has_mlx_whisper_weights(names):
        return True
    return MLX_WHISPER_SHARED_WEIGHTS in names and is_mlx_whisper_config(config)


#: What a CTranslate2 conversion of WHISPER carries beyond `model.bin`, which
#: is the loader's own (looser) test. The page needs the stricter one: it puts
#: a task label on the card, and "model.bin" alone is also the name a stray
#: pickle in any repo can have.
_CT2_WHISPER_KEYS = ("alignment_heads", "lang_ids", "suppress_ids")
_CT2_WHISPER_FILES = ("preprocessor_config.json", "vocabulary.json", "vocabulary.txt")


def is_ct2_whisper(names, config: dict) -> bool:
    """CT2 weights AND the Whisper-shaped evidence beside them."""
    if not has_ct2_weights(names):
        return False
    return (any(key in config for key in _CT2_WHISPER_KEYS)
            or any(name in names for name in _CT2_WHISPER_FILES))


def is_parakeet_checkpoint(config: dict) -> bool:
    """A NeMo ASR export — the format the withdrawn `parakeet-mlx` runner used
    to load (D406). Kept so a cached NeMo ASR snapshot is still recognised as
    "a speech model nothing here can load" rather than falling through to the
    text runners below (see the early return in `loaders()`).

    Read off `target` rather than off the filename, because the filename is
    `model.safetensors` — shared with every transformers checkpoint on the Hub
    — and off the config rather than the repo id, because a fine-tune under
    somebody's own account is the same format and deserves the same tag.
    """
    target = config.get("target")
    return isinstance(target, str) and target.startswith(NEMO_ASR_TARGET)


def embed_model_type(config: dict) -> str | None:
    """The embedding family this config declares, or None.

    EITHER half of the gate — a dual encoder (`DUAL_EMBED_MODEL_TYPES`) or a
    text-only one (`TEXT_EMBED_MODEL_TYPES`). One function for both, because
    `loaders()` asks a single question ("is this an embedding checkpoint") and
    only then asks which half the answer is in; a function per half would be two
    places to forget a family in, and the halves are already two constants.

    Lowercased, because `model_type` is written by whoever exported the
    checkpoint and a `SigLIP` or a `ModernBERT` would otherwise read as an
    unknown family.

    **A TASK HEAD disqualifies the checkpoint whatever the family says** — see
    `has_task_head`. `model_type` is the architecture family and says nothing
    about what was fine-tuned onto it, so a reranker and the base encoder it was
    built from are indistinguishable by that field alone.
    """
    model_type = config.get("model_type")
    if not isinstance(model_type, str):
        return None
    if has_task_head(config):
        return None
    model_type = model_type.strip().lower()
    return model_type if model_type in EMBED_MODEL_TYPES else None


def has_mflux_components(dirnames) -> bool:
    return all(name in dirnames for name in MFLUX_COMPONENTS)


def has_h3_components(dirnames) -> bool:
    return H3_COMPONENT in dirnames


#: Laya's decision-head config (D887). `laya_mlx.agent.resolve_model` requires
#: this, `encoder/config.json` and `model.safetensors` before it will open a
#: directory, and the first of the three is the one no other layout ships.
LAYA_AGENT_CONFIG = "rl_agent_config.json"
LAYA_ENCODER_DIR = "encoder"


def is_laya_snapshot(names, dirnames) -> bool:
    """Is this a Laya typed-decision checkpoint (`laya-mlx` reads it)?

    The same two signals `laya_mlx`'s own `resolve_model` insists on before
    loading: the root `rl_agent_config.json` and an `encoder/` subfolder for
    the ModernBERT/mmBERT config. `model.safetensors` is not asked for here —
    a snapshot whose download has not finished has the small JSON files and
    not yet the weights, and the CURATION answer for such a card is still
    "this belongs to Laya", not "nothing reads this".
    """
    return LAYA_AGENT_CONFIG in names and LAYA_ENCODER_DIR in dirnames


#: The ONNX export of Laya (`onnx-community/laya-ONNX` and
#: `-multilingual-ONNX`, D1804): the encoder config under its own name plus a
#: `laya` section carrying `max_len`, `head_max_len` and the calibrated
#: temperatures, with the graph in `onnx/`. The `laya` section is the one thing no
#: other ModernBERT export ships — the architecture keys are the ones every
#: `fill-mask` or embedding export has.
LAYA_CONFIG_SECTION = "laya"
#: The one graph `runners/laya_onnx.py` opens. The repos publish fp32 beside
#: it; the runner never fetches that.
LAYA_ONNX_GRAPH = "onnx/model_fp16.onnx"
LAYA_ONNX_DIR = "onnx"
#: What `runners/laya_onnx.py` fetches and nothing else: the small configs, the
#: tokenizer and the fp16 graph with its external-data sidecar. The repos also
#: hold the fp32 pair (twice the bytes) and `conversion/` scripts, neither of
#: which is ever downloaded.
LAYA_ONNX_FILES = ("config.json", "tokenizer.json", "tokenizer_config.json",
                   LAYA_ONNX_GRAPH, LAYA_ONNX_GRAPH + "_data")
#: Both ONNX Runtime builds of the engine — CPU and MIGraphX — for
#: `ONNX_EMBED_RUNNERS`' reason: the format is the same whichever execution
#: provider opens it.
LAYA_ONNX_RUNNERS = ("laya-onnx", "laya-onnx-migraphx")


def is_laya_onnx_snapshot(config, dirnames) -> bool:
    """Is this the ONNX export of a Laya checkpoint (`laya-onnx` reads it)?

    The `laya` section of `config.json` plus an `onnx/` folder. The graph itself
    (`LAYA_ONNX_GRAPH`) is not asked for, on `is_laya_snapshot`'s argument: a
    snapshot whose download has not finished still belongs to Laya, and the
    runner names the missing file when it is asked to load one. Deliberately
    not `formats.onnx_export_graphs`, which looks for `onnx/model.onnx`, the
    fp32 graph this runner never downloads.
    """
    return (isinstance(config, dict)
            and isinstance(config.get(LAYA_CONFIG_SECTION), dict)
            and LAYA_ONNX_DIR in dirnames)


#: The repos `vision-torch` opens (SPEC AI-33) and the tasks each answers. A recipe
#: that fetches Python pins `revision` to a reviewed commit.
VISION_TORCH_RECIPES = {
    "IDEA-Research/grounding-dino-tiny": {
        "family": "grounding-dino",
        "allow": ["*.json", "model.safetensors"],
        "tasks": ("detect",),
    },
    "IDEA-Research/grounding-dino-base": {
        "family": "grounding-dino",
        "allow": ["*.json", "model.safetensors"],
        "tasks": ("detect",),
    },
    "vikhyatk/moondream2": {
        "family": "moondream",
        # Runs repo code (`trust_remote_code`): pinned to the reviewed "Support transformers 5".
        "revision": "5d6c926f44e26b07957b0dd315bbedcb4c17a5fe",
        "allow": ["*.py", "*.json", "model.safetensors"],
        "tasks": ("caption", "query", "detect", "point"),
    },
}


def vision_torch_recipe(repo_id: str) -> dict | None:
    """The `vision-torch` recipe for `repo_id` (a copy), or None when it is not one."""
    spec = VISION_TORCH_RECIPES.get(repo_id)
    return dict(spec) if spec else None


QWEN3_TTS_MODEL_TYPE = "qwen3_tts"
QWEN3_TTS_TOKENIZER_DIR = "speech_tokenizer"
SPEECH_VOICE_MODES = {"custom_voice": "preset", "base": "clone", "voice_design": "design"}
SPEECH_OPTIONS = ("voice", "instruct", "refAudio", "refText", "language")
_SPEECH_MODE_RULES = {
    "preset": ("speaks with preset voices", {"voice", "instruct"}, set()),
    "clone": ("clones a voice from a sample", {"refAudio", "refText"}, {"refAudio", "refText"}),
    "design": ("makes a voice from a description", {"instruct"}, {"instruct"}),
}


def is_qwen3_tts_snapshot(config: dict, dirnames) -> bool:
    return (config.get("model_type") == QWEN3_TTS_MODEL_TYPE
            and QWEN3_TTS_TOKENIZER_DIR in dirnames)


def speech_traits(config: dict) -> dict | None:
    if config.get("model_type") != QWEN3_TTS_MODEL_TYPE:
        return None
    mode = SPEECH_VOICE_MODES.get(config.get("tts_model_type", "base"))
    talker = config.get("talker_config")
    if mode is None or not isinstance(talker, dict):
        return None
    return {
        "mode": mode,
        "voices": sorted(map(str, talker.get("spk_id") or {})),
        "languages": sorted(str(name) for name in talker.get("codec_language_id") or {}
                            if "dialect" not in str(name)),
    }


#: Kokoro-82M v1.1-zh as sherpa-onnx ships it (`csukuangfj/kokoro-multi-lang-v1_1`,
#: and the int8 re-export `csukuangfj/kokoro-int8-multi-lang-v1_1`, whose only
#: difference is `model.int8.onnx` in place of `model.onnx`).
#: A snapshot is this when the engine files are at the root and the
#: espeak-ng phonemizer data sits beside them; `loaders()` hands it to
#: `sherpa-tts` and to nothing else, because a `model.onnx` at the root is
#: otherwise an `onnx-embed` graph question and this one is not an embedder.
KOKORO_WEIGHTS = ("model.onnx", "model.int8.onnx")
KOKORO_FILES = ("voices.bin", "tokens.txt")
KOKORO_DATA_DIR = "espeak-ng-data"
#: The Chinese front end's folder; `sherpa_tts.worker.load` always passes it, so
#: the claim requires it too rather than letting sherpa-onnx's constructor fail.
KOKORO_DICT_DIR = "dict"
#: Speaker id -> name, index = sid (the sherpa-onnx table for kokoro-multi-lang-v1_1:
#: https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese-English/kokoro-multi-lang-v1_1.html).
#: Three English voices, then 55 `zf_*` and 45 `zm_*` Chinese ones. The count is
#: fixed by `voices.bin`: 103 voices x 510 style rows x 256 float32 = 53,790,720
#: bytes, the file's size. NOT the v1.0 table (53 voices, `af_heart` ...) that
#: sits higher up the same docs page.
KOKORO_VOICES = (
     "af_maple", "af_sol", "bf_vale", "zf_001", "zf_002", "zf_003", "zf_004", "zf_005",
     "zf_006", "zf_007", "zf_008", "zf_017", "zf_018", "zf_019", "zf_021", "zf_022",
     "zf_023", "zf_024", "zf_026", "zf_027", "zf_028", "zf_032", "zf_036", "zf_038",
     "zf_039", "zf_040", "zf_042", "zf_043", "zf_044", "zf_046", "zf_047", "zf_048",
     "zf_049", "zf_051", "zf_059", "zf_060", "zf_067", "zf_070", "zf_071", "zf_072",
     "zf_073", "zf_074", "zf_075", "zf_076", "zf_077", "zf_078", "zf_079", "zf_083",
     "zf_084", "zf_085", "zf_086", "zf_087", "zf_088", "zf_090", "zf_092", "zf_093",
     "zf_094", "zf_099", "zm_009", "zm_010", "zm_011", "zm_012", "zm_013", "zm_014",
     "zm_015", "zm_016", "zm_020", "zm_025", "zm_029", "zm_030", "zm_031", "zm_033",
     "zm_034", "zm_035", "zm_037", "zm_041", "zm_045", "zm_050", "zm_052", "zm_053",
     "zm_054", "zm_055", "zm_056", "zm_057", "zm_058", "zm_061", "zm_062", "zm_063",
     "zm_064", "zm_065", "zm_066", "zm_068", "zm_069", "zm_080", "zm_081", "zm_082",
     "zm_089", "zm_091", "zm_095", "zm_096", "zm_097", "zm_098", "zm_100",
)


def kokoro_lexicons(names) -> list[str]:
    """The `lexicon-*.txt` files, sorted (`lexicon-us-en` before `lexicon-zh`,
    the order the model card gives). `load` passes them all to sherpa-onnx."""
    return sorted(name for name in names
                  if name.startswith("lexicon-") and name.endswith(".txt"))


def kokoro_weights(names) -> str | None:
    """The graph a Kokoro snapshot carries (`model.onnx` or `model.int8.onnx`),
    or None when it has neither."""
    return next((name for name in KOKORO_WEIGHTS if name in names), None)


def is_kokoro_snapshot(names, dirnames) -> bool:
    return (kokoro_weights(names) is not None
            and all(name in names for name in KOKORO_FILES) and bool(kokoro_lexicons(names))
            and KOKORO_DATA_DIR in dirnames and KOKORO_DICT_DIR in dirnames)


def kokoro_traits() -> dict:
    """What `speech_traits` says for Kokoro: preset voices, no style line.

    `languages` is empty on purpose: the export picks the language from the
    voice (English voices speak English, `z*` voices Chinese) and the engine
    has no language input, so an advertised list would be a selector that
    does nothing. An empty list hides the Language control.
    """
    return {"mode": "preset", "voices": list(KOKORO_VOICES),
            "languages": [], "instructable": False}


def kokoro_traits_from_names(names, dirnames) -> dict | None:
    return kokoro_traits() if is_kokoro_snapshot(names, dirnames) else None


def _option_names(keys) -> str:
    return ", ".join(f"'{key}'" for key in SPEECH_OPTIONS if key in keys)


def speech_options(model_id: str, traits: dict, options: dict) -> dict:
    what, allowed, required = _SPEECH_MODE_RULES[traits["mode"]]
    if traits.get("instructable") is False and options.get("instruct"):
        raise ValueError(f"{model_id} has no style line; it takes "
                         f"{_option_names(allowed - {'instruct'})}, not 'instruct'")
    resolved = {key: options[key] for key in SPEECH_OPTIONS if options.get(key)}
    given = set(resolved) - {"language"}
    if given - allowed:
        raise ValueError(f"{model_id} {what}; it takes {_option_names(allowed)}, "
                         f"not {_option_names(given - allowed)}")
    if required - given:
        raise ValueError(f"{model_id} {what}; it needs {_option_names(required - given)}")
    voices = traits.get("voices") or []
    if traits["mode"] == "preset" and voices:
        wanted = str(resolved.get("voice", voices[0]))
        match = next((v for v in voices if v.lower() == wanted.lower()), None)
        if match is None:
            raise ValueError(f"{model_id} has no voice {wanted!r}; it has {', '.join(voices)}")
        resolved["voice"] = match
    language = str(resolved.get("language", "auto")).lower()
    languages = traits.get("languages") or []
    if language != "auto" and languages:
        match = next((name for name in languages if name.lower() == language), None)
        if match is None:
            raise ValueError(f"{model_id} has no language {language!r}; "
                             f"use 'auto' or {', '.join(languages)}")
        language = match
    resolved["language"] = language
    return resolved


def has_ltx_split_layout(names) -> bool:
    """Is this an mlx-forge split conversion of LTX-2.3 — `ltx_video`'s own
    curated layout? `names` is the snapshot's TOP-LEVEL FILES (`loaders`'s
    own parameter, unlike `has_h3_components`'s `dirnames` — this format has
    no component subfolders at all, everything sits at the root).

    Two signals, both required: the manifest `LTX_SPLIT_MANIFEST` names, and
    at least one `transformer-*.safetensors` beside it (the dev transformer,
    the distilled one, or both — `ltx_video/worker.py`'s own
    `_distilled_transformer_filename` is stricter about WHICH one it wants to
    fetch; this check only asks whether the repo is shaped like one of these
    conversions at all).
    """
    if LTX_SPLIT_MANIFEST not in names:
        return False
    return any(name.startswith("transformer-") and name.endswith(".safetensors")
               for name in names)


def resolve_versioned_name(names, stem: str) -> str | None:
    """Mirrors `ltx_pipelines_mlx/_base.py::_resolve_safetensors`'s own
    rule — prefer a versioned `{stem}-*.safetensors`, alphabetically latest;
    else the plain `{stem}.safetensors` — against a Hub file LISTING rather
    than a local directory, so a caller (`ltx_video/worker.py::download`) can
    ask for the one file the loader will actually open instead of every name
    that could conceivably match. Returns `None` when neither form is
    present in `names`.

    Moved here from `ltx_video/worker.py` (item 2, D1287+) so `hub_loadable`
    can judge the same repo-shape rule the worker downloads against, without
    either copy drifting from the other — the worker runs in its own venv
    and cannot import `hub_loadable`, but both already import this module.
    """
    versioned = sorted(name for name in names
                       if fnmatch.fnmatch(name, f"{stem}-*.safetensors"))
    if versioned:
        return versioned[-1]
    plain = f"{stem}.safetensors"
    return plain if plain in names else None


def distilled_transformer_filename(names) -> str | None:
    """The one transformer file `DistilledPipeline.load()` would actually
    open: `transformer.safetensors` if present (no curated repo ships this
    name today, but upstream tries it FIRST), else the versioned-preferred
    `transformer-distilled*` — `resolve_versioned_name`'s own rule. `None`
    when the repo has neither, which both `ltx_video/worker.py::download`
    (a download-time refusal) and `hub_loadable` (a search-time "won't run
    here" chip) treat as "this repo is not ltx-2-mlx's curated layout"."""
    if "transformer.safetensors" in names:
        return "transformer.safetensors"
    return resolve_versioned_name(names, "transformer-distilled")


def missing_mflux_components(snapshot_dir: str) -> list[str]:
    """The component folders an mflux load needs and this snapshot lacks."""
    return [name for name in MFLUX_COMPONENTS
            if not os.path.isdir(os.path.join(snapshot_dir, name))]


#: **EVERY hardware variant of a torch runner, and this is the trap the split
#: had to walk around.** `ai_models.py` filters the engine row for a cached repo
#: on `r.code in meta.loaders`, so a code missing from here has no Load button
#: and no engine tag on a repo that engine loads perfectly — and AI-11e's
#: cached-model injection drops every such repo out of `models[]` as well. The
#: failure therefore lands exactly when an accelerated engine is the one
#: serving, and `test_ai_formats`'s original direction (every code named here is
#: registered) cannot see it, because the drift is the other way round.
#: `test_every_registered_runner_appears_in_loaders` closes that direction.
#:
#: A tuple per LIBRARY rather than four codes spelled into branches: the
#: variants read the same files by definition — the wheel differs, the format
#: does not — so a branch that could name three of them is a branch that can
#: forget one.
DIFFUSERS_RUNNERS = ("diffusers-image", "diffusers-image-cuda",
                     "diffusers-image-rocm")
#: Both llama.cpp builds — CPU/Metal and Vulkan — for the identical reason:
#: a root `.gguf` is the same FORMAT whichever wheel opens it, and naming only
#: `llamacpp-text` here is exactly the trap this comment already describes for
#: the other two families (see `test_every_registered_runner_appears_in_loaders`).
LLAMACPP_RUNNERS = ("llamacpp-text", "llamacpp-text-vulkan")
#: All three ONNX Runtime embedding builds — CPU, CUDA and ROCm — for
#: the same reason as the two tuples above: an `onnx/` tree holding a
#: `text_model.onnx` is the same FORMAT whichever execution provider's
#: `InferenceSession` opens it, and a branch that named only the CPU row would be
#: exactly the trap `test_every_registered_runner_appears_in_loaders` exists to
#: catch — a registered runner with no engine tag, no Load button and no cached
#: repos offered, on precisely the machines that chose it.
#:
#: `mlx-embed` stays OUT: it has no hardware variant of its own to enumerate,
#: and it is appended separately in `loaders()` because it is gated on
#: `MLX_EMBED_MODEL_TYPES` in a way none of these three are — and, since the
#: three `transformers-embed*` rows went, because it reads a different weight
#: layout entirely (safetensors, not `.onnx`).
ONNX_EMBED_RUNNERS = ("onnx-embed", "onnx-embed-cuda", "onnx-embed-rocm")


def is_diffusers_snapshot(names) -> bool:
    """LOADING predicate: a flat `model_index.json` is present. `loaders()`
    uses it. Admission (`hub_architecture.is_diffusers_repo`) is a wider
    Hub-metadata net (flat index, modular index or `library_name`), because
    the search path has only metadata, no filenames.

    Deliberately narrow. The worker only knows `AutoPipelineForText2Image.
    from_pretrained`, which needs the flat index; a modular-only repo has no
    loader until a `ModularPipeline` adapter exists, and `library_name:
    diffusers` is set on every LoRA repo, none of which load standalone. So
    such rows are admitted but not loadable; the gap is deliberate and
    recorded in D1455."""
    return DIFFUSERS_INDEX in names


def loaders(*, repo_id: str, names, dirnames, config: dict, torch_weights: bool,
           onnx_weights: bool = False,
           gguf_architecture: str | None = None) -> tuple[str, ...]:
    """Which runners' `load()` would accept this snapshot, by code.

    Format only: whether such a runner RUNS here, and whether the capability is
    one it serves, are the registry's questions and are asked by the caller.

    `names`/`dirnames` are the snapshot's top-level entries, `config` its
    `config.json` (empty when absent), `torch_weights` whether anything in the
    tree is a file torch can open, `onnx_weights` whether anything in it is a
    file `onnxruntime` can open (two INDEPENDENT facts, not a fork — a repo may
    publish both layouts, and each engine reads only its own), and
    `gguf_architecture` the caller's OWN
    reading of `gguf_architecture()` for whichever root `.gguf` file is
    present — passed in rather than read here because opening and parsing the
    file is I/O this pure evidence-classifier has never otherwise done, and
    the caller (`ai_models.py`) already has the snapshot path this needs.
    `None` when there is no GGUF, or when the caller could not read one.
    """
    found: list[str] = []
    if has_ct2_weights(names):
        found.append("faster-whisper")
    if is_sherpa_transducer_snapshot(names):
        # The runner's second format (D1423), and claimed EXCLUSIVELY: the
        # graphs are `.onnx`, which the ONNX embedding rows below would
        # otherwise be offered (`onnx_weights`), and nothing but sherpa-onnx
        # can open a transducer. Already decisive, via `faster-whisper`'s place
        # in `DECISIVE`.
        if "faster-whisper" not in found:
            found.append("faster-whisper")
        return tuple(found)
    # Checked EARLY and returned on unconditionally, ahead of mflux/diffusers
    # below: a `.gguf` at the root is llama.cpp's format and nothing else's
    # (`DECISIVE`), and letting it fall through to those checks first is how
    # a snapshot that happens to ALSO carry a `model_index.json` would have
    # come back `(*DIFFUSERS_RUNNERS, "llamacpp-text")` — which, because this
    # runner is registered ahead of the diffusers rows, would have labelled a
    # diffusion pipeline as text generation (`ai_models._engine`'s
    # `decisive[0]`). Gated on the architecture the GGUF itself declares
    # (`GGUF_TEXT_ARCHITECTURES`), not the extension alone — see
    # `is_text_gguf`'s docstring for the image/speech GGUF repos that check
    # exists to keep out.
    if (has_gguf_weights(names)
            and gguf_architecture in GGUF_TEXT_ARCHITECTURES):
        found.extend(LLAMACPP_RUNNERS)
        return tuple(found)
    if is_mlx_whisper_snapshot(names, config):
        found.append("mlx-whisper")
        # …and NOTHING else, for the Parakeet branch's reason: the newer
        # mlx-community re-uploads carry `model.safetensors` plus an MLX
        # `quantization` block, so the text branch below would offer to load a
        # speech model as a chat model. (The `weights.safetensors` era had the
        # same leak — `.safetensors` counts as torch weights — fixed by the
        # same return.)
        return tuple(found)
    if is_laya_snapshot(names, dirnames):
        found.append("laya-mlx")
        # …and NOTHING else, for the `ltx-video` branch's reason just below:
        # a Laya export is `model.safetensors` beside its configs, so the
        # fallthrough at the bottom would ALSO claim it and offer to load a
        # decision encoder as a chat model. (It would in fact fail the
        # `config` requirement there — Laya keeps its encoder config under
        # `encoder/`, not at the root — but the return states the intent
        # rather than leaning on that accident.)
        return tuple(found)
    if is_laya_onnx_snapshot(config, dirnames):
        found.extend(LAYA_ONNX_RUNNERS)
        # …and NOTHING else. This is the case the return exists for: the repo
        # is a ModernBERT `config.json` beside `onnx/model.onnx`, which is
        # exactly what the embedding branch below claims for `onnx-embed`.
        # Reading it as an embedder would load a decision model and return
        # vectors from the wrong graph.
        return tuple(found)
    if vision_torch_recipe(repo_id):
        # A curated vision repo and nothing else: Moondream's safetensors plus
        # config.json would otherwise fall through to the text runner below.
        found.extend(("vision-torch", "vision-torch-cuda"))
        return tuple(found)
    if is_qwen3_tts_snapshot(config, dirnames):
        found.append("mlx-audio-tts")
        return tuple(found)
    if is_kokoro_snapshot(names, dirnames):
        # …and NOTHING else: the root `model.onnx` would otherwise be offered
        # to the ONNX embedders below, which would refuse it after a download.
        found.append("sherpa-tts")
        return tuple(found)
    if has_ltx_split_layout(names):
        found.append("ltx-video")
        # …and NOTHING else, for the `mlx-text` branch's reason further
        # down: this snapshot IS a directory of safetensors (nothing here
        # gives it component subfolders), so without this return the
        # fallthrough at the bottom of this function would ALSO claim it
        # and offer to load an LTX-2.3 checkpoint as a chat model.
        return tuple(found)
    if has_h3_components(dirnames):
        # Claims NO runner — D468 dropped `h3-video`, which was the only
        # thing that could read this layout — but the early return MUST
        # stay, exactly as D406's Parakeet withdrawal kept its own. The
        # real repo carries a root `model_index.json` of its own (h3.c's
        # bookkeeping, not a diffusers manifest), so falling through would
        # let the check below claim it and the page would offer a Diffusers
        # Load button that opens on a layout diffusers cannot read.
        return tuple(found)
    # Either mflux table (`mflux_native_mode`): a Fill checkpoint is loaded
    # by the same runner as a Klein, only in a different mode — and
    # `hub_cache._format_task` tags it text-to-image off this same call, so
    # the two must not disagree about which repos are mflux's.
    if mflux_native_mode(repo_id) and has_mflux_components(dirnames):
        found.append("mflux-image")
    if is_diffusers_snapshot(names) or (
            DIFFUSERS_MODULAR_INDEX in names and repo_id in MODULAR_LOADABLE):
        found.extend(DIFFUSERS_RUNNERS)
    if is_parakeet_checkpoint(config) and PARAKEET_WEIGHTS in names:
        # D406 withdrew the `parakeet-mlx` runner (maintenance cost not
        # justified by use), so this branch now claims NO runner rather than
        # appending one — but it MUST keep the early return. A Parakeet/NeMo
        # ASR snapshot is a directory of safetensors identical in shape to a
        # transformers text checkpoint, so without this return the text
        # branch below would claim it and the page would offer to load a
        # speech model as a chat model. The correct answer for a cached NeMo
        # ASR repo is "a speech model nothing here can load" — matching no
        # runner, offered by nothing — not "matches nothing here so fall
        # through to whatever else recognises the file layout."
        return tuple(found)
    family = embed_model_type(config)
    if family and (torch_weights or onnx_weights):
        # TWO independent appends, not a fork. The same `onnx-community` account
        # sometimes re-uploads `model.safetensors` beside its export, and such a
        # repo really is readable by both engines — so each engine's rows are
        # gated on ITS OWN weight fact and neither excludes the other: MLX
        # reads safetensors and `onnxruntime` reads the `onnx/` graphs, and
        # those are two separate questions about one repo.
        if torch_weights and family in MLX_EMBED_MODEL_TYPES:
            found.append("mlx-embed")
        if onnx_weights and family in ONNX_EMBED_MODEL_TYPES:
            # All four execution providers, not just the CPU row —
            # `ONNX_EMBED_RUNNERS`' own comment gives the reason, and it is the
            # DIFFUSERS_RUNNERS/LLAMACPP_RUNNERS reason again: a variant
            # registered but absent here is invisible to the page. `mlx-embed`
            # gets no analogue on this side: MLX has no ONNX reader at all, so an
            # export is invisible to it whatever the family says.
            #
            # Gated on `ONNX_EMBED_MODEL_TYPES` exactly as the MLX row above is
            # gated on its own subset: "onnxruntime runs whatever graph it is
            # handed" is true of onnxruntime and not of this runner, whose output
            # names and image geometry were verified against one family. `clip`
            # is the family that falls through both gates — see that constant.
            found.extend(ONNX_EMBED_RUNNERS)
        # …and NOTHING else, for the `.gguf` branch's reason: an embedding
        # snapshot is a directory of weights like any other, so the text branch
        # below would claim it and the page would offer to load an encoder as a
        # chat model. Load-bearing along two axes now, not one:
        #
        # * both LAYOUTS — an ONNX export ships `tokenizer.json` and a
        #   `config.json` and would fall through just as readily as a
        #   safetensors one;
        # * both FAMILIES — and the prose half is the sharper case. A dual
        #   encoder at least has a vision tower to make it obviously not a chat
        #   model; `BAAI/bge-base-en-v1.5` is a directory of safetensors with a
        #   `bert` config, byte-for-byte the shape `mlx-text` reads, and it can
        #   never generate a token.
        #
        # It returns even when `found` is EMPTY, which is the case a fallthrough
        # looks harmless in: a `nomic_bert` SAFETENSORS snapshot is loadable by
        # nothing here (mlx-embeddings has no module for it and this is not an
        # ONNX export), and "an embedding model nothing here can load" is the
        # correct answer — not "matches nothing here, so fall through to whatever
        # else recognises the file layout."
        return tuple(found)
    # A directory of safetensors, which since D416 exactly one engine here
    # reads: `mlx-text`. This branch used to fork — an MLX-packed checkpoint
    # went to `mlx-text` alone, anything else to `mlx-text` plus all three
    # `transformers-text*` rows — and with the transformers family gone both
    # arms answered the same thing, so the fork (and `is_mlx_checkpoint`, whose
    # only caller it was) went with it. Deliberately NOT replaced by a
    # `.gguf`-style DECISIVE claim: safetensors says nothing about the modality,
    # which is why this branch sits last, after every check that does.
    #
    # **`config` is REQUIRED, not merely consulted.** `mlx_lm.load` resolves a
    # checkpoint by reading `config.json` and importing
    # `mlx_lm.models.<model_type>`, so a weights directory without one is not a
    # repo this engine can open, whatever the extensions say. Claiming it anyway
    # is how `SymphonyGen/SymphonyGen` — four bare `.pt` checkpoints of a
    # symbolic-music policy, no config, `library_name: pytorch` — matched
    # `mlx-text`, which then let the caller's format fallback call it a chat
    # model. Same shape as the Parakeet early return above: the honest answer
    # for weights nothing can resolve is "no runner", not "the one engine whose
    # file extensions happen to match".
    if torch_weights and config and not unloadable_quant(config):
        found.append("mlx-text")
    return tuple(found)
