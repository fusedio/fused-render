"""/api/ai-models/hub/* — models on the Hugging Face Hub that this machine can
actually run, told apart from the ones already on this disk.

The AI Models page (§37) answers "what did I already download". This answers the
other half — "what is there" — and the two are only useful *together*: the Hub
does not know your disk, and a browser tab open on huggingface.co cannot tell
you that the model you are looking at is already sitting in your cache, was last
read three weeks ago, and would cost nothing to open. Every result here is
cross-referenced against the local scan before it is returned, so a card can say
**downloaded**, **partly downloaded**, or **not downloaded, ~7.3 GB**.

**Every result is RUNNABLE HERE, and that constraint is the feature** (D313,
narrowed by D316). This search used to return whatever the Hub returned —
`sentence-transformers`, `bert-base-uncased`, a fill-mask model — over a page
that could load none of them, and it said so in a caption under the box:
"Search results are read-only". A browsing surface over tens of thousands of
repos in front of an app that runs about four kinds of model is not a feature
with a rough edge. So the constraint moved into the module: a row survives only
if

* its `pipeline_tag` maps, through the SAME table that decides whether a
  downloaded model gets a Load button (`registry.capability_for_task`), to a
  capability some registered runner serves. A repo with no pipeline tag at all
  is dropped too — we cannot promise something we cannot classify.
* it is not `private`. There is no step an ordinary account can take to reach
  one, so a card for it could never be actioned by the person reading it.
* its `library_name`, when it has one, is not a framework this app has no
  runner for at all. The tag above says what a model is FOR and is blind to
  what it is MADE OF, so a `text-to-image` repo of `.tflite` graphs passed it
  and arrived with a Download button in front of a load that could only fail.
  This is a NARROW test and stays narrow — see `_UNRUNNABLE_LIBRARIES`: it
  names formats with no path through any runner under any circumstances, and
  it is a denylist because the formats we DO read are open and
  community-labelled (one FLUX.2 klein loads from four different values of
  this field).

**The constraint is "an engine here can run it", not "nothing further is asked
of the user"** — that is D316's correction. Gated repos come BACK, carrying
their gate (`gated`: "auto" | "manual" | None), because a licence you accept by
signing in and clicking is a step the user can take, and several of the
best-known models on the Hub sit behind exactly one. The card says what is
needed instead of offering a button that 403s.

Every row therefore carries a non-null `capability`, which is exactly what the
page needs to hand to `POST /api/ai/runtime/download`. **The filter is by
CAPABILITY EXISTENCE, not by what resolves on this machine**: the Engines tab
lists all three capabilities on every platform, a runner that cannot run here
is a fact the download refuses with its own sentence, and making search results
depend on the host would mean the same query answered differently on two
machines for reasons neither user could see.

**Search is nevertheless a guarded POST, and the reason is worth stating.** The
app's rule is that reads are unguarded GETs (WF-5), because D36's protection is
the browser's own: a foreign page can fire a request but cannot read the reply.
That reasoning is about the RESPONSE. It says nothing about the REQUEST, and
search is the one read here that leaves the machine — it calls the Hub with the
user's token attached. Unguarded, a blind cross-origin GET could spend someone's
credential and their rate limit while learning nothing, which is a cost the
same-origin policy does not prevent. Rather than bolt a guard onto a GET and
leave a shape that contradicts the rule, the route takes the shape its effect
deserves: outward effect → POST → `X-Fused` (D36). `hub/tasks` remains a GET
beside it, because it is a static glossary and touches nothing.

**Why the server fetches, and not the page.** One place to hold the token, one
place to bound the timeout, one place to cache — and one place to audit what
this app sends to a third party. The page never talks to huggingface.co.

Three rules the outbound call follows:

* **The host is fixed.** Only the query string varies, so no request body can
  point this at another server. `HF_ENDPOINT` (the standard mirror override,
  which `huggingface_hub` honours) is the one exception: it comes from the
  user's own environment, and it is still checked to be an http(s) URL before it
  is used.
* **The token is hf's, not ours.** `hf_auth.token()` is `get_token()`, so this
  request carries whatever a `hf auth login` or the Preferences login button put
  in hf's own store — and nothing this app persists, because it persists none
  (D402).
* **The query is ENCODED, never concatenated.** `urlencode` builds it, so a
  search for `a&b=c` is a search, not a second parameter.
* **Every field is optional.** The Hub's list endpoint returns what it returns,
  and `expand[]` fields may be absent, renamed, or refused by an older
  deployment. Nothing here indexes blindly: a missing field is a field the card
  leaves out, never a 500.

**Sizes are estimates and say so.** `safetensors.parameters` is a dtype ->
count map, so the bytes are recovered by summing `count * bits / 8` — the same
arithmetic the model card does locally (HF-17), and the same `≈`. A repo
without safetensors metadata reports no size rather than a guessed one.

**And when there is no safetensors metadata, `hub/size` is the second ask —
one repo at a time, on purpose.** A GGUF, mflux or LoRA-only repo carries no
dtype map, so the arithmetic above has nothing to work from and the card shows
a dash, even though huggingface.co shows a real total on the model's own page.
That total is `usedStorage`, and it exists ONLY on the per-repo detail endpoint:
the list endpoint refuses `expand[]=usedStorage` with a 400 naming the fields it
does accept, so there is no way to fold it into the search. Getting it for a
page of results would therefore be one HTTP round trip PER ROW, on every
debounced keystroke — exactly the traffic the cache above exists to avoid. So it
is a separate route, and the page calls it lazily: only for a row that has no
estimate, and only once that card has actually scrolled into view. It is also a
DIFFERENT NUMBER and the page says so — the total of everything in the repo,
not the weights — because a tooltip claiming "computed from parameter counts"
over a figure that includes the tokenizer and three quantised copies would be a
sentence about work that never happened.

The TTL cache exists to be a good citizen: search-as-you-type would otherwise
put one request per keystroke on a public API. Identical queries inside the
window are answered from memory.
"""

from __future__ import annotations

import math
import os
import re
import threading
import time
from datetime import datetime, timezone
from urllib.parse import quote, urlencode, urlsplit

import httpx
from fastapi import APIRouter, Body, Header

from fused_render._view_url_codec import canonical_fs_path
from fused_render.ai import fit, footprints, hw_detect, registry, speed
from fused_render.ai import hub_architecture, hub_catalog, hub_catalog_builder
from fused_render.ai import hub_loadable
from fused_render.ai import tasks as ai_tasks
from fused_render.ai.registry import TEXT_GENERATION, available_runners, for_capability
from fused_render.ai.registry import all_runners as _all_runners
from fused_render.ai.runners import formats
from fused_render.server.common import _error, _require_fused
from fused_render.ai.hub_cache import (
    _default_snapshot,
    _entry_is_dir,
    _quantization as _config_quantization_bits,
    _scan_repo,
    _unfinished_fetch,
    hub_cache_dir,
)

router = APIRouter()

_DEFAULT_ENDPOINT = "https://huggingface.co"

# Long enough that a burst of typing costs one request, short enough that a
# model published this morning shows up this morning.
_CACHE_TTL_S = 90.0
_CACHE_MAX = 64

# The Hub is a third party on the far side of someone's home connection. A
# search that has not answered in this long is a search the page should be told
# about, not one it should keep waiting on.
_TIMEOUT_S = 12.0

# What a card can show. Anything the deployment does not know how to expand is
# simply absent from the reply (see the module docstring).
#
# **`siblings` (D412) is the one entry that is not for the card at all — it
# is for `_model_row`'s own GGUF resolution.** Confirmed directly against the
# live API rather than assumed: the bare list endpoint returns NO `siblings`
# at all, passing `full` at ANY value (including `full=false`) turns them on
# as a side effect, and `expand[]=siblings` composed with the rest of this
# tuple returns the repo's COMPLETE file list in the LIST response itself —
# no per-repo follow-up request. That is what makes resolving a GGUF search
# result at ROW-CONSTRUCTION time (`formats.pick_gguf_file`) cheap: the data
# this needs is already in the payload this module was fetching anyway.
#
# **`gguf` (fix for code review finding 1, amending D778) is the same shape
# of free ride.** Live-verified composed with the rest of this tuple against
# both a single-file and a multi-quant GGUF repo (`hugging-quants/Llama-3.2-
# 1B-Instruct-Q4_K_M-GGUF`, `bartowski/Llama-3.2-1B-Instruct-GGUF`): the Hub
# returns `{"total": <param count>, "architecture": ..., "totalFileSize":
# ...}` for every repo that ships a `.gguf` at all, absent otherwise. `total`
# is the checkpoint's REAL parameter count read off the GGUF header itself —
# confirmed IDENTICAL (1,235,814,432) across three different quantizations
# of the same model, i.e. it does not change with quantization the way
# `totalFileSize` (the repo-wide byte total across every file the author
# shipped, the same "whole repo standing in for one file" shape `_quant`/
# `_estimated_bytes` already refuse for safetensors) does. `_model_row` uses
# `total` as `params` for a `file`-resolved row that has no safetensors
# metadata of its own — a GENUINE Hub-reported fact, not a guess from the
# repo's name — and never `totalFileSize`, which would reintroduce the exact
# repo-wide-total bug D779's own fix corrected for `usedStorage`.
_EXPAND = (
    "pipeline_tag", "downloads", "likes", "lastModified", "createdAt",
    "library_name", "gated", "private", "tags", "safetensors", "siblings",
    "config", "gguf",
)

# Sorts the page offers. Keyed so a client cannot pass an arbitrary sort field
# through to the Hub. `trending` -> `trendingScore` is verified live against the
# API. `fit` is deliberately NOT a key here — it is not a field the Hub has, so
# there is no wire value to map it to; `api_hub_search` special-cases it below,
# the same honesty `hubSearchView.ts` documents for its own page-only "size".
_SORTS = {
    "downloads": ("downloads", -1),
    "likes": ("likes", -1),
    "updated": ("lastModified", -1),
    "created": ("createdAt", -1),
    "trending": ("trendingScore", -1),
}

# Part 3's three explicit filters — "any"/unset is always the no-op default,
# so a page that never touches these controls behaves exactly as it did
# before they existed.
_FIT_LEVELS = frozenset({"easy", "tight", "any"})
_PARAMS_BANDS = frozenset({"under4b", "4to15b", "over15b", "any"})

# The one sort value this endpoint accepts that is not in `_SORTS`: "fit" asks
# for a candidate set the Hub CAN rank (downloads — the same honest default
# `size` uses on the frontend) and reorders it here, over `fit.verdict`'s own
# `score`, after the per-request join. See `api_hub_search`.
_FIT_SORT = "fit"

# The DEFAULT ranking (D780): one 0-100 number blending memory fit, a
# params-based capability proxy, speed, recency and popularity, plus a small
# on-disk bonus — see `_composite_score` and D780 for the full defense of
# the weights and the axes rejected. Like `_FIT_SORT`, not a `_SORTS` key:
# there is no Hub wire field for it either, so it asks for the same
# most-downloaded candidate set and reorders it here.
_BEST_SORT = "best"

# D1268 (round-6 item 3): `_FIT_TIER` orders `best`'s rows by memory-fit
# TIER first, composite score only as the tie-break WITHIN a tier. Before
# this, `best` ranked purely by the D780 composite, and that composite
# weights fit at only 0.35 of the blend — enough that a "tight" row with a
# strong score on the other four axes can outscore an "easy" row that is
# weaker on them, so a yellow (tight-fit) row interleaved between two green
# (easy-fit) ones even though the legend says "memory fit first". A verdict
# nothing could be judged for (`None`) sits between "tight" and "no": it is
# neither a measured squeeze nor a measured failure, so it ranks below every
# row this machine is KNOWN to run easily or tightly, but above a row known
# NOT to fit (dropped by default anyway, and kept here only for
# `includeUnfit`/local-join rows the "no" filter never removes).
_FIT_TIER = {"easy": 0, "tight": 1, None: 2, "no": 3}


def _fit_tier(row: dict) -> int:
    """The `best` sort's primary key (D1268) — see `_FIT_TIER`'s own doc."""
    verdict = (row.get("fit") or {}).get("verdict")
    return _FIT_TIER.get(verdict, 2)

# ---- D780's composite score: weights, defaults, and the axis curves -------
#
# Every weight below is a DELIBERATE choice, not a magic tuple — see D780 for
# the reasoning this comment only summarizes. They sum to 1.0 before the
# on-disk bonus, which is additive and outside the blend.
_WEIGHT_FIT = 0.35
_WEIGHT_CAPABILITY = 0.25
_WEIGHT_SPEED = 0.15
_WEIGHT_RECENCY = 0.15
_WEIGHT_POPULARITY = 0.10

# A small nudge for a model already on this disk (D780) — it costs nothing to
# open, so it earns a push toward the top of a tie, never enough on its own
# to out-rank a genuinely better-suited model that lives only on the Hub.
_ON_DISK_BONUS = 6.0

# D1305: a row in the native format of the capability's ACTIVE engine (the one
# Preferences prefers) earns a flat nudge, because none of the five axes can
# tell an MLX build from a GGUF build of the same model — the speed axis is a
# machine-wide guess. Sized to decide between near-equal rows (the same model,
# two builds) and no more: 5 points is what a ~14-point gap on the fit axis
# (weight 0.35) is worth, so a materially better-fitting or larger model in
# another format still wins, and it stays under `_ON_DISK_BONUS` so a model
# already downloaded still outranks a not-yet-downloaded native build.
_ENGINE_MATCH_BONUS = 5.0

# D782: a row that only runs via CPU offload or CPU-only is a real cost the
# ranking must reflect — the speed axis (`_speed_score`) does NOT already
# cover this: it reads `speed.estimate_tok_s`'s `tokensPerSecond`, which is
# a MACHINE-WIDE backend guess (Metal/CUDA/CPU-ARM/…, `speed.py`'s own
# `backend_bucket`), not a per-row judgement of whether THIS repo's own
# footprint would spill out of fast memory on THIS machine — so without an
# explicit penalty here, two rows with the same speed estimate but
# different `runMode`s would tie on this axis despite one of them being
# visibly worse to actually use. Flat penalties, not a curve: this is a
# binary fact (offloaded or not), not a quantity with diminishing returns.
_CPU_OFFLOAD_PENALTY = 10.0
_CPU_ONLY_PENALTY = 20.0

# Defaults for a row with nothing to judge ONE axis by. Never 0 (reads as
# "definitely bad") and never the axis's own ceiling (reads as "definitely
# good") — "honest degrade to missing data" per the brief. Popularity is the
# one exception (see `_popularity_score`): a real absence of any download
# count is the worst case for a signal that measures nothing but downloads.
#
# **Every default here was re-checked against one question (code review
# finding 7): can this number ever score HIGHER than a real, honestly-
# measured value would for a genuinely capable/fast/recent row?** Only
# speed failed it. `_FIT_DEFAULT`/`_CAPABILITY_DEFAULT`/`_RECENCY_DEFAULT`
# each sit well below their own axis's ceiling and below what a
# comfortably-good real row scores (an "easy" fit is 100, a machine-
# saturating model's capability is ~86, a brand-new repo's recency is
# ~100) — a row with no evidence to judge those axes by never outranks one
# that is actually good on them, only ones that are actually bad, which is
# the intended "absence is not evidence of badness" reading. `_SPEED_
# DEFAULT` alone had a NAMED anchor to fail against: 70 (`_saturating`'s
# curve, corresponding to ~14.4 tok/s) sat ABOVE `_SPEED_CONVERSATIONAL_
# TOK_S` (12 tok/s) itself, so an unmeasured row scored higher than a real,
# measured, plainly-usable 8 tok/s model (score 48) ever could — absence
# beating weak-but-real evidence, not just beating bad evidence. Lowered to
# just AT the anchor (`_saturating(12, 12)` rounds to ~63.2): a row with no
# speed evidence now reads as "about as fast as barely-conversational",
# never faster than a model that is REALLY that fast.
_FIT_DEFAULT = 40.0
_CAPABILITY_DEFAULT = 30.0
_SPEED_DEFAULT = 63.0
_RECENCY_DEFAULT = 35.0

# Mirrors the frontend's identical anchor (`hubTableView.ts::SPEED_ANCHOR_
# PARAMS`, same value, same citation): below this many parameters,
# `speed.py`'s own bandwidth formula is documented as unvalidated (fixed
# per-call overhead dominates), so `speedLabel` renders the dash there
# rather than a number — and `_speed_score` (fix for finding 6) must not
# rank on a number the table itself refuses to print. Kept as a SEPARATE
# constant rather than importing the frontend's, because there is nothing
# in this backend module to import it FROM — see `_speed_score`'s own
# docstring for the bug this fixes.
_SPEED_ANCHOR_PARAMS = 1_000_000_000.0

# The capability axis turns `params` into a 0-100 score via a diminishing-
# returns curve anchored to what THIS machine could comfortably hold — so an
# 8B model on a 32GB Mac scores near its ceiling while a 137M model on the
# same machine scores near zero, without the axis needing to know anything
# about quality. The anchor assumes BF16 (2 bytes/param, the middle ground
# between full precision and a 4-bit quant) over `fit.COMFORT`'s own
# utilization ceiling — the SAME "comfortable" fraction `fit.verdict` scores
# 100 at, so this axis and the fit axis agree on what "comfortable" means
# rather than fighting over two different budgets.
_CAPABILITY_BYTES_PER_PARAM = 2.0
# No RAM reading at all (`fit.machine_ram_gb()` returned None or 0) — a
# reasonable mid-catalog anchor rather than refusing to rank the axis.
_CAPABILITY_DEFAULT_ANCHOR_PARAMS = 8_000_000_000.0
# `1 - exp(-k*x)` reaches ~86% of its ceiling at `x == 1` when `k == 2` — a
# model sitting exactly at the machine's own comfortable-capacity anchor
# should read as "near-saturated", not as "at the curve's inflection point".
_CAPABILITY_STEEPNESS = 2.0

# "Roughly conversational speed" (the brief's own words) — the tok/s past
# which more speed stops earning much on this axis. A UX anchor, not a
# hardware calibration constant, and deliberately not shared with anything
# in `speed.py`.
_SPEED_CONVERSATIONAL_TOK_S = 12.0

# Half-life, in days, for the recency decay (`0.5 ** (age_days / this)`). A
# repo exactly this old scores half of a brand-new one. One year: at four
# years old (`gpt2`, the screenshot's own example) that is `0.5**4 ≈ 6%` —
# visibly near the bottom with no hard cliff at an arbitrary birthday, which
# is the whole complaint about the old downloads-only ranking.
_RECENCY_HALF_LIFE_DAYS = 365.0

# The download count at which the (weak, log-scaled) popularity axis
# saturates near its ceiling — a handful of the most-downloaded repos on the
# Hub at any given time. Beyond this, "more downloads" stops being a
# meaningfully different fact for a TIEBREAK axis, which is all popularity
# is supposed to be here.
_POPULARITY_ANCHOR_DOWNLOADS = 5_000_000.0

# Fix round 11, item 2: `_facets` counts publishers over the ~200
# most-downloaded rows in the candidate set — a publisher with only one or
# two rows in that window sorts alphabetically behind the top-40 cutoff and
# never appears in the Publisher dropdown, even though a search for it by
# name returns a full page (the Hub has far more of that publisher's repos
# than this window ever saw). This hides the ONE publisher an Apple-Silicon
# user looks for first (`mlx-community`) behind an arbitrary top-40 count
# cutoff, so a small set is pinned to the FRONT of the list regardless of
# its count in this window — keyed by this machine's backend bucket
# (`speed.backend_bucket`, the same helper `_speed_score` already uses),
# since the publisher someone reaches for first depends on what their
# machine can actually run fast. Text-generation only (or no capability
# filter, which still error toward text-gen as the common case) — an
# image/speech/embedding search has no reason to pin a text-gen publisher.
_PINNED_PUBLISHERS_METAL = ["mlx-community", "lmstudio-community"]
_PINNED_PUBLISHERS_OTHER = ["bartowski", "unsloth", "lmstudio-community"]


def _pin_publisher_facets(facets: dict, facet_models: list[dict],
                          capability_filter: str, hardware) -> None:
    """Mutates `facets["publishers"]` in place, pinning this machine's
    go-to runner publishers to the front (see `_PINNED_PUBLISHERS_METAL`/
    `_OTHER` above). No-op for any capability other than text-generation or
    none at all (`""`, the "no capability filter yet" wire shape)."""
    if capability_filter not in ("", "text-generation"):
        return
    is_apple = fit.is_apple_silicon()
    backend = speed.backend_bucket(hardware, is_apple_unified=is_apple)
    pinned = _PINNED_PUBLISHERS_METAL if backend == "metal-mlx" else _PINNED_PUBLISHERS_OTHER

    counts: dict[str, int] = {}
    for row in facet_models:
        model_id = row.get("id")
        if isinstance(model_id, str) and "/" in model_id:
            name = model_id.split("/", 1)[0]
            if name:
                counts[name] = counts.get(name, 0) + 1

    publishers = facets.get("publishers")
    if not isinstance(publishers, list):
        return
    rest = [p for p in publishers if p.get("id") not in pinned]
    pinned_entries = [{"id": name, "count": counts.get(name, 0)} for name in pinned]
    facets["publishers"] = (pinned_entries + rest)[:40]


def _saturating(value: float, scale: float, steepness: float = 1.0) -> float:
    """0-100 via `100 * (1 - exp(-steepness * value / scale))` — the one
    diminishing-returns curve shape every axis below shares. `<= 0` input or
    scale is a flat `0`, never a stray negative from floating point."""
    if value <= 0 or scale <= 0:
        return 0.0
    return 100.0 * (1.0 - math.exp(-steepness * value / scale))


def _capability_anchor_params(ram_gb: float | None) -> float:
    """How many BF16-equivalent parameters this machine could comfortably
    hold — the capability axis's own scale, not a size estimate anyone
    reads a number off of (that stays `fit.py`'s job, per row, off real
    evidence). See the constants above for the reasoning."""
    if not ram_gb or ram_gb <= 0:
        return _CAPABILITY_DEFAULT_ANCHOR_PARAMS
    comfortable_bytes = ram_gb * fit.GB_BYTES * fit.COMFORT
    return comfortable_bytes / _CAPABILITY_BYTES_PER_PARAM


def _capability_score(params: int | None, ram_gb: float | None) -> float:
    """The params-as-capability-proxy axis (D780) — never a guess when
    `params` is unknown, which is exactly the row shape D775/D777 already
    guard against inventing a number for."""
    if params is None or params <= 0:
        return _CAPABILITY_DEFAULT
    anchor = _capability_anchor_params(ram_gb)
    return _saturating(float(params), anchor, _CAPABILITY_STEEPNESS)


def _speed_score(speed_estimate: dict | None, params: int | None) -> float:
    """The speed axis. Saturates past `_SPEED_CONVERSATIONAL_TOK_S` by
    construction (`_saturating`), which is what stops a bandwidth formula's
    own known blind spot — an anchor-less sub-billion-parameter model's
    inflated tok/s (`speed.py:283`'s own documented gap) — from winning this
    axis outright: it saturates at the same ceiling a genuinely fast,
    correctly-modelled model already reaches, never above it.

    **`params` gates the SAME anchor `speedLabel` already refuses to print a
    number below** (fix for code review finding 6). Below `_SPEED_ANCHOR_
    PARAMS`, `speedTitle`'s own words are "a number here would not be a real
    estimate" — but this function used to score `tokensPerSecond` in
    unchanged regardless, so `_saturating(17_324.6, 12)` (the tiny CI-stub
    example the frontend's own doc cites) rounded to the axis's CEILING,
    100.0, while the cell right beside it showed a dash. One source of
    truth for "this estimate isn't real": a row below the anchor gets
    `_SPEED_DEFAULT` here too, the identical default an estimate-less row
    already gets, rather than trusting a number this app's own UI does not
    trust."""
    if params is not None and params < _SPEED_ANCHOR_PARAMS:
        return _SPEED_DEFAULT
    if not isinstance(speed_estimate, dict):
        return _SPEED_DEFAULT
    tok_s = speed_estimate.get("tokensPerSecond")
    if not isinstance(tok_s, (int, float)) or tok_s <= 0:
        return _SPEED_DEFAULT
    return _saturating(float(tok_s), _SPEED_CONVERSATIONAL_TOK_S)


def _recency_score(created: str | None) -> float:
    """The recency axis — exponential decay off `created` (ISO8601), or the
    default for a repo the Hub gave no `createdAt` for, or one this server
    could not parse. Never negative: a clock-skewed "future" timestamp is
    floored to age zero rather than scored ABOVE a brand-new repo."""
    if not created:
        return _RECENCY_DEFAULT
    try:
        parsed = datetime.fromisoformat(created.replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return _RECENCY_DEFAULT
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    age_days = max(0.0, (datetime.now(timezone.utc) - parsed).total_seconds() / 86400.0)
    return 100.0 * (0.5 ** (age_days / _RECENCY_HALF_LIFE_DAYS))


def _popularity_score(downloads: int | None) -> float:
    """The popularity axis — log-scaled, and DELIBERATELY the one axis whose
    "nothing known" default is 0 rather than a middle value (D780): every
    other axis's default sits in the middle because the absence of evidence
    should not read as "definitely bad", but popularity is a WEAK signal by
    design (the brief's own instruction) — this axis measures downloads and
    nothing else, so a repo the Hub reports no count for genuinely has no
    popularity evidence to credit it with, unlike a missing `params` or
    `created` where the model still plainly exists and simply was not
    described."""
    if downloads is None or downloads <= 0:
        return 0.0
    return min(100.0, 100.0 * math.log1p(downloads) / math.log1p(_POPULARITY_ANCHOR_DOWNLOADS))


def _row_native_format(row: dict) -> str | None:
    """The engine-native format a built row is in — `"mlx"`, `"gguf"` — or
    None for anything else (plain transformers safetensors, ONNX, unknown).

    `fileFormat` alone cannot do this: `_file_format` reports `safetensors`
    for an MLX repo exactly as for a plain transformers one, so MLX is read off
    the Hub's own `library_name` (`row["library"]`), and GGUF off a resolved
    `file`, the `format` flag, or `fileFormat`. The values are the ones
    `Runner.native_format` declares."""
    if isinstance(row.get("library"), str) and row["library"].lower() == "mlx":
        return "mlx"
    if row.get("file") or row.get("format") == "gguf" or row.get("fileFormat") == "gguf":
        return "gguf"
    return None


def _active_engine_format(capability: str | None) -> str | None:
    """`Runner.native_format` of `capability`'s ACTIVE runner
    (`for_capability`, the Preferences choice — not merely an available one),
    or None. Resolved once per request by the callers, never per row, and
    never cached across requests: the engine can change live."""
    if not capability:
        return None
    runner = for_capability(capability)
    return (getattr(runner, "native_format", "") or None) if runner is not None else None


def _engine_formats_for(models: list[dict]) -> dict[str, str | None]:
    """`_active_engine_format` for every capability present in `models`."""
    return {cap: _active_engine_format(cap)
            for cap in {m.get("capability") for m in models} if isinstance(cap, str)}


def _axis_scores(row: dict, ram_gb: float | None, engine_format: str | None = None) -> dict:
    """The five raw 0-100 axis scores plus the flat-adjustment facts, read
    off `row` exactly once — the single source both `_composite_raw_score`
    (the blend) and `_score_breakdown` (the per-axis explanation, D1245)
    read from, so the two can never disagree about what one row's axes
    actually are."""
    fit_verdict = row.get("fit")
    fit_axis = (
        float(fit_verdict["score"])
        if isinstance(fit_verdict, dict) and isinstance(fit_verdict.get("score"), (int, float))
        else _FIT_DEFAULT
    )
    return {
        "fit": fit_axis,
        "capability": _capability_score(row.get("params"), ram_gb),
        "speed": _speed_score(row.get("speedEstimate"), row.get("params")),
        "recency": _recency_score(row.get("created")),
        "popularity": _popularity_score(row.get("downloads")),
        "on_disk": (row.get("local") or {}).get("state", "none") != "none",
        "run_mode": fit_verdict.get("runMode") if isinstance(fit_verdict, dict) else None,
        "engine_match": engine_format is not None and _row_native_format(row) == engine_format,
    }


def _composite_raw_score(row: dict, ram_gb: float | None,
                         engine_format: str | None = None) -> float:
    """The composite blend BEFORE the `[0, 100]` clamp `_composite_score`
    applies for display — see that function for the full description of the
    five axes and the bonus/penalties below.

    **Kept separate from the clamp, and this is what the SORT must use**
    (fix for code review finding 8). `_ON_DISK_BONUS` and `_CPU_OFFLOAD_
    PENALTY`/`_CPU_ONLY_PENALTY` are flat adjustments that do not change one
    row's rank RELATIVE to another with the same blend — but clamping BEFORE
    comparing does: on a GPU-less machine every row takes the identical
    `_CPU_ONLY_PENALTY`, and a typical pre-penalty blend down the tail (say
    25-50) lands under 20 post-penalty, so `max(0.0, blended)` flattened a
    real slice of the tail to exactly 0.0 — a comparison the CLAMPED number
    can no longer make, silently falling the sort back to the Hub's own
    downloads order for every tied-at-zero row. `_ON_DISK_BONUS` does the
    same at the ceiling. The fix is to compare on THIS unclamped figure and
    only clamp the number actually shown."""
    axes = _axis_scores(row, ram_gb, engine_format)
    blended = (
        _WEIGHT_FIT * axes["fit"]
        + _WEIGHT_CAPABILITY * axes["capability"]
        + _WEIGHT_SPEED * axes["speed"]
        + _WEIGHT_RECENCY * axes["recency"]
        + _WEIGHT_POPULARITY * axes["popularity"]
    )
    if axes["on_disk"]:
        blended += _ON_DISK_BONUS
    if axes["engine_match"]:
        blended += _ENGINE_MATCH_BONUS
    if axes["run_mode"] == "cpu-offload":
        blended -= _CPU_OFFLOAD_PENALTY
    elif axes["run_mode"] == "cpu-only":
        blended -= _CPU_ONLY_PENALTY
    return blended


# The weight each axis in `_score_breakdown`'s output carries — read off the
# same five constants `_composite_raw_score` blends with, so the two can
# never drift apart.
_AXIS_WEIGHTS = {
    "fit": _WEIGHT_FIT,
    "capability": _WEIGHT_CAPABILITY,
    "speed": _WEIGHT_SPEED,
    "recency": _WEIGHT_RECENCY,
    "popularity": _WEIGHT_POPULARITY,
}


def _age_days(created: str | None) -> float | None:
    """The same age-in-days `_recency_score` decays on, exposed on its own
    for the breakdown's `ageDays` fact — a reader/tooltip wants "2 years
    old", not the 0-100 recency score that number was folded into."""
    if not created:
        return None
    try:
        parsed = datetime.fromisoformat(created.replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return max(0.0, (datetime.now(timezone.utc) - parsed).total_seconds() / 86400.0)


def _score_breakdown(row: dict, ram_gb: float | None,
                      pool_gb: float | None = None,
                      engine_format: str | None = None) -> list[dict]:
    """D1245/D1246: `row["matchBreakdown"]` — one entry per axis (plus the
    on-disk bonus and any run-mode penalty) explaining, in the SAME blended
    points `matchScore` is made of, what this row gained and lost.

    Each of the five weighted axes reports `gained` (`weight * axis`, the
    blended points this row actually earned) and `lost` (`weight * (100 -
    axis)`, the blended points a perfect score on that one axis would have
    added) — the two always sum to that axis's full weight in blended
    points, so a reader can see exactly how much of the 100-point ceiling
    one weak axis cost without re-deriving the weights or anchors, which
    live only in this module (frontend cannot reconstruct them, see D1245).

    Each axis also carries the raw fact that drove it — `downloads`,
    `ageDays`, `params`, `tokensPerSecond`, or `footprintGb`/`poolGb` for
    fit — so a tooltip can name a number ("12 downloads", "2 years old")
    instead of only a 0-100 axis score nobody outside this module can
    interpret. `poolGb` is the caller's own machine-pool reading (`fit.
    available_budget_bytes`, threaded through rather than computed per row
    here) — `None` when the caller does not have one, matching `fit.verdict`
    itself returning no pool when RAM cannot be read.

    The on-disk bonus and run-mode penalty are flat, not scaled off an
    0-100 axis, so they report only `gained`/`lost` (never both nonzero)
    and are OMITTED entirely when they do not apply — a row that runs on
    the GPU has no run-mode entry at all, rather than a zero-cost one a
    frontend would have to know to ignore."""
    axes = _axis_scores(row, ram_gb, engine_format)
    entries: list[dict] = []
    for axis, weight in _AXIS_WEIGHTS.items():
        score = axes[axis]
        gained = round(weight * score, 2)
        lost = round(weight * (100.0 - score), 2)
        entry = {"axis": axis, "gained": gained, "lost": lost}
        if axis == "popularity":
            entry["downloads"] = row.get("downloads")
        elif axis == "recency":
            entry["ageDays"] = _age_days(row.get("created"))
        elif axis == "capability":
            entry["params"] = row.get("params")
        elif axis == "speed":
            speed_estimate = row.get("speedEstimate")
            tok_s = speed_estimate.get("tokensPerSecond") if isinstance(speed_estimate, dict) else None
            params = row.get("params")
            below_anchor = isinstance(params, (int, float)) and params < _SPEED_ANCHOR_PARAMS
            entry["tokensPerSecond"] = None if below_anchor else tok_s
        elif axis == "fit":
            fit_verdict = row.get("fit")
            footprint_bytes = (
                fit_verdict.get("footprintBytes")
                if isinstance(fit_verdict, dict) else None
            )
            entry["footprintGb"] = (
                round(footprint_bytes / fit.GB_BYTES, 2)
                if isinstance(footprint_bytes, (int, float)) else None
            )
            # C4: prefer the pool `fit.verdict()` actually selected for THIS
            # row (`poolBytes`, e.g. VRAM alone for a row that fits on the
            # GPU) over the caller's combined-budget `pool_gb` reading — the
            # two can disagree whenever a discrete GPU is present, since
            # `available_budget_bytes()` always reports the bigger combined
            # VRAM+RAM figure regardless of which pool this row was actually
            # judged against. Fall back to `pool_gb` only when this row has
            # no verdict (`fit` is None) to read a pool from.
            row_pool_bytes = (
                fit_verdict.get("poolBytes") if isinstance(fit_verdict, dict) else None
            )
            if isinstance(row_pool_bytes, (int, float)):
                entry["poolGb"] = round(row_pool_bytes / fit.GB_BYTES, 2)
            else:
                entry["poolGb"] = round(pool_gb, 2) if isinstance(pool_gb, (int, float)) else None
        entries.append(entry)
    if axes["on_disk"]:
        entries.append({"axis": "onDisk", "gained": _ON_DISK_BONUS, "lost": 0.0})
    if axes["engine_match"]:
        entries.append({"axis": "engineMatch", "gained": _ENGINE_MATCH_BONUS, "lost": 0.0})
    if axes["run_mode"] == "cpu-offload":
        entries.append({"axis": "runMode", "gained": 0.0, "lost": _CPU_OFFLOAD_PENALTY,
                         "runMode": "cpu-offload"})
    elif axes["run_mode"] == "cpu-only":
        entries.append({"axis": "runMode", "gained": 0.0, "lost": _CPU_ONLY_PENALTY,
                         "runMode": "cpu-only"})
    return entries


def _composite_score(row: dict, ram_gb: float | None) -> float:
    """`row["matchScore"]` (D780) — the composite 0-100 the DEFAULT sort
    ranks by and the merged Fit+Score cell renders, blending:

    * memory fit (`row["fit"]["score"]`, `fit.verdict`'s own 0-100) — the
      heaviest weight, because a row already carries this as a hard GATE
      elsewhere (`verdict: "no"` is dropped by default) and a row merely
      "tight" should still visibly rank below one that is "easy" rather
      than tying with it the way the pre-D780 fit-only sort did.
    * capability (`_capability_score`) — a params-based proxy for "how much
      model", scaled to what THIS machine can comfortably hold, so a
      machine that can run 8B stops surfacing 137M models ahead of it.
    * speed (`_speed_score`) — saturating past conversational pace, so an
      anchor-less tiny model's inflated tok/s cannot win outright.
    * recency (`_recency_score`) — exponential decay, so a 4-year-old repo
      sinks well below a current one with no hard cliff.
    * popularity (`_popularity_score`) — log-scaled and the LOWEST weight, a
      tiebreak rather than a ranking driver, per the brief's own instruction.

    Plus `_ON_DISK_BONUS` when this row is already on disk, MINUS
    `_CPU_OFFLOAD_PENALTY`/`_CPU_ONLY_PENALTY` when `fit.runMode` says this
    row would not run on the GPU/unified memory (D782 — the speed axis is a
    machine-wide backend guess, not a per-row judgement of THIS repo's own
    offload, so it does not already cover this). The blend is clamped to
    `[0, 100]` afterward: the bonus can push a near-ceiling row past 100 on
    its own, and a reader comparing this number to the 0-100 axes it is
    made of should never see it escape that range.

    **This is the DISPLAYED number only — `api_hub_search`'s own sort uses
    `_composite_raw_score` (unclamped) instead, see that function's own
    docstring for why (code review finding 8).**
    """
    return min(100.0, max(0.0, _composite_raw_score(row, ram_gb)))


_MAX_LIMIT = 60

# Longer than any real `org/name` and short enough that nothing hand-written
# turns into a long URL this server goes and fetches.
_MAX_ID_LEN = 200

# An unfiltered query is filtered HERE, so the Hub has to be asked for more rows
# than the page will show or a search for a common word would come back nearly
# empty after the supported-tag pass. Bounded, because this is somebody's home
# connection and a public API: four pages' worth, never more than _MAX_FETCH.
_OVERFETCH = 4
_MAX_FETCH = 200

# `_pull_in_family_members`'s own bounds. Per-family: a republish spree
# (a base with two dozen quantizations) must not by itself blow out a page,
# so only the highest-ranked dozen of any one family's overflow members ride
# along. Overall: a query where MANY kept rows each have their own overflowing
# family must still return a payload of bounded size — capped independently of
# `count` so a `limit=60` request cannot add another 720 rows on top.
_FAMILY_PULL_IN_PER_FAMILY_CAP = 12
_FAMILY_PULL_IN_TOTAL_CAP = 60

# The tags a filter menu could offer are `ai/tasks.py`'s table, in its order —
# every `pipeline_tag` the Hub serves, vendored from `@huggingface/tasks`. This
# module used to keep its own hand-picked subset beside that; two lists of tags
# with different edit histories is exactly the drift `supported_tags` exists to
# prevent, and the local subset had already gone stale (it still offered
# `text2text-generation`, a tag the Hub retired and now returns nothing for).

# Bits per safetensors dtype, for turning a parameter count back into bytes.
# Deliberately the same table the model card uses on local files (HF-17): one
# model must not be 16GB on the Hub tab and 8GB on its card.
_DTYPE_BITS = {
    "U8": 8, "I8": 8, "F8_E4M3": 8, "F8_E5M2": 8,
    "U16": 16, "I16": 16, "F16": 16, "BF16": 16,
    "U32": 32, "I32": 32, "F32": 32,
    "U64": 64, "I64": 64, "F64": 64,
}

# The INTEGER dtypes, which a quantized MLX/GPTQ/AWQ checkpoint reports its
# packed weight matrix under (D775-amending finding, code review F2). `_quant`
# must never report one of these as the model's quantization on its own: an
# integer dtype name (`U32`) is a STORAGE CONTAINER, not a precision, and
# reporting it as one is a label as wrong in substance as guessing from the
# repo's name — the thing D775 exists to rule out.
#
# **Amending D777 (D1297): the Hub LIST endpoint's `safetensors.parameters`
# count for a packed dtype is already the real logical weight count, not a
# count of storage WORDS.** D777 assumed the opposite — that a packed dtype's
# count needed expanding by `storage_bits / declared_bits` — reasoning from
# `hub_cache._safetensors_params`, which parses a LOCAL file's safetensors
# header directly and DOES need that expansion there, because a tensor's
# recorded `shape` there is genuinely in storage words. The Hub's own bulk
# list aggregate is a different code path with different semantics, and D777
# never checked it against a repo whose real parameter count was independently
# knowable. Live-verified against `mlx-community/Qwen3-30B-A3B-4bit` (a
# 30B-parameter model): the Hub's `parameters.U32` is `30_531_911_680` —
# already ~30.5B, matching the model's own name, not ~5x that. Expanding it
# by a packing ratio (D777's `_params`) turned this repo into a fabricated
# ~187B and, on the fixture that motivated D777 in the first place
# (`aufklarer/Voxtral-Mini-3B-2507-MLX-5bit`, a real 4.68B-parameter model per
# its own `usedStorage`/safetensors total), produced 24.9B — a 5.3x
# overcount, not the undercount D777 set out to fix. `_params` now reports a
# packed dtype's count exactly as published; only `_quant`'s "which dtype
# counts as float evidence" rule and `_estimated_bytes`'s "how many BYTES does
# one packed WEIGHT cost" rule still need to know which dtypes are packed,
# which is what this set is for now.
_PACKED_DTYPES = frozenset({"U8", "I8", "U16", "I16", "U32", "I32", "U64", "I64"})

# Hub `library_name` values NOTHING here can ever open, and the reason this is a
# DENYLIST rather than an allowlist.
#
# The tag filter above asks "is this KIND of model runnable"; it cannot see the
# FORMAT, so `litert-community/FLUX.2-klein-4B-LiteRT` — a `text-to-image` repo
# of `.tflite` graphs — arrived with a Download button in front of a load that
# could only fail. `grep -rn litert fused_render/` finds nothing, and no
# quantization, platform or wheel would change that.
#
# An allowlist keyed to the libraries the runners are BUILT on (diffusers,
# transformers, mlx) is the tempting version and it is wrong, because it is not
# what the repos we load actually report. Read off the Hub, not guessed: the
# FLUX.2 klein family alone loads today from `diffusers`
# (black-forest-labs/FLUX.2-klein-4B), `ggml`
# (unsloth/FLUX.2-klein-4B-GGUF, the recipe's quantized transformer),
# `diffusion-single-file` (mlx-community/FLUX.2-Klein-4B-4bit, the one repo
# `MFLUX_VARIANTS` names) and `mflux` (Runpod/FLUX.2-klein-4B-mflux-4bit) —
# four values for one model — while Whisper adds `ctranslate2` and `mlx`. A
# three-name allowlist would hide most of what works. The set of formats we
# read is open and community-labelled; the set we provably cannot is small and
# nameable, so the small one is the one written down.
#
# **What this claims and what it does not.** It claims only that the named
# framework has no runner in this app AT ALL — not that a repo passing it will
# load. It deliberately does NOT try to predict quantization, file layout or
# anything host-specific: that is D316's line, and a diffusers-tagged repo with
# a bespoke quantization still gets through and still fails, which is a
# different and harder problem. When in doubt a value is LEFT OUT: a card that
# should not be there is the status quo, and hiding a repo that would have
# loaded is a regression this filter must not introduce.
_UNRUNNABLE_LIBRARIES = frozenset({
    # Graph formats for other runtimes entirely. No runner imports any of them.
    "litert", "tflite", "coreml", "onnx", "openvino", "unity-sentis",
    "keras", "tf-keras",
    # Speech stacks that are not the two this app has. `nemo` used to need a
    # caveat here — `parakeet-mlx` read the MLX CONVERSION of a NeMo export
    # (`library_name: "mlx"`), never the archive itself — but D406 withdrew
    # that runner, so a raw `.nemo` archive (`library_name: "nemo"`) is
    # unloadable with no exception now.
    #
    # **Known, accepted gap left by that withdrawal (D406):** an MLX
    # CONVERSION of a Parakeet checkpoint reports `library_name: "mlx"`, which
    # is a format this app DOES run other things on (MLX LM, MLX FLUX, MLX
    # Whisper) — so it is not in this denylist and cannot be, without also
    # hiding every repo those runners actually load. Such a repo still passes
    # `supported_tags()` and appears in Hub search with a Download button;
    # `formats.py`'s trap catches it only AFTER download, once `config.json`
    # is on disk to read `target` from — the card then shows no engine tag and
    # no Load button, same as any other unloadable cached repo, but the
    # Download button upstream of that is honest-looking and wrong. Fixing it
    # would need a per-repo config fetch inside search results, which this
    # filter deliberately does not do (see "What this claims" above).
    "nemo", "espnet", "speechbrain", "k2",
    # Classical NLP toolkits, which publish under supported pipeline tags.
    "spacy", "fasttext", "flair", "stanza", "allennlp", "sklearn", "paddlenlp",
})

_cache: dict[tuple, tuple[float, dict]] = {}
_cache_lock = threading.Lock()


def hub_endpoint() -> str:
    """The Hub base URL. `HF_ENDPOINT` is the standard mirror override and is
    honoured, but only when it parses as an http(s) URL — an unset or malformed
    value falls back to the real Hub rather than being used."""
    raw = (os.environ.get("HF_ENDPOINT") or "").strip().rstrip("/")
    if not raw:
        return _DEFAULT_ENDPOINT
    parts = urlsplit(raw)
    if parts.scheme in ("http", "https") and parts.netloc:
        return raw
    return _DEFAULT_ENDPOINT


def _token() -> str | None:
    """The user's Hub token, if they have one, for gated repos and a higher rate
    limit. NEVER returned to the client, and never logged.

    `hf_auth.token()` — i.e. `huggingface_hub.get_token()` — rather than a
    resolution of its own (D402). The same credential decides this search and
    every model download, and a download resolves it by calling hf inside the
    worker; a second copy of the order here is how a page comes to report itself
    authenticated while the download beside it goes out anonymous. Read per
    request, so a login applies to the next search with no restart — and so that
    an OAuth token hf refreshed in place is the one that gets sent."""
    from fused_render.server.routers import hf_auth

    return hf_auth.token()


def supported_tags() -> tuple[str, ...]:
    """The Hub pipeline tags this app can download AND run, in menu order.

    Asked of `ai/tasks.py` rather than listed here, and that is the whole point
    of the split: it is the SAME table that decides whether a repo already on
    this disk gets a Load button, so a search result and a downloaded card
    cannot disagree about whether a kind of model is runnable — which they would
    the moment two hand-maintained lists drifted, and the drift would be
    invisible until a user downloaded 8GB of something that then refused to
    load.

    It follows that adding a runner for, say, text-to-speech makes that filter
    appear here with no edit to this module, and that removing one makes it
    vanish. `tests/test_hub_models.py` pins both directions.
    """
    return ai_tasks.supported_tags()


def _estimated_bytes(safetensors, config=None) -> tuple[int | None, bool]:
    """Bytes on disk, recovered from the dtype -> parameter-count map, and
    whether that figure is an ESTIMATE (the second element of the tuple).
    `(None, False)` when the repo carries no safetensors metadata (a size we
    cannot compute is left out, never guessed from the parameter count alone)
    OR when neither a declared bit width nor a clean float-only map is
    available to size a packed dtype's count honestly.

    **`_PACKED_DTYPES`'s count is the real weight count (D1297) — the byte
    question is which WIDTH each of those weights costs, not how many
    weights there are.** A dtype like `U32` names the storage container a
    quantized checkpoint packs its weights into, not the per-weight width, so
    `count * 32 bits` overstates a 4-bit or 5-bit weight's real cost by
    exactly the packing factor. When `config` declares a bit width
    (`_config_quantization_bits`, the same source `_quant` trusts), a packed
    dtype's row is sized at that DECLARED width instead of the container's —
    verified live against `aufklarer/Voxtral-Mini-3B-2507-MLX-5bit`
    (`config.quantization_config.bits = 5`): this yields ~3.80 GB against the
    Hub's own `usedStorage` of ~4.07 GB (the shortfall is the quantization
    scale/zero-point tensors this dtype-map arithmetic has no line item for,
    same gap `_quant`'s own docstring for GGUF sizing accepts), a real
    estimate — not the OLD ~24.6 GB the container-width sum produced for the
    same repo (a ~6x over-report, the `_estimated_bytes` analogue of the
    D1297 params bug). The returned `bool` is `True` whenever any packed
    dtype's bytes were sized this way, so a caller can present the number as
    an ESTIMATE rather than a measured fact (it excludes those scale/bias
    tensors, so it runs a little under the real total).

    **Without a declared bit width, this function is unchanged from before
    D1297/this fix**: no honest per-weight width is knowable for a packed
    dtype, so it falls back to the OLD refusal rule — refuse (`None, False`)
    when packed-dtype rows account for a STRICT MAJORITY of the NAIVE
    (container-width) byte sum. Verified live against the repo that
    originally surfaced that rule: `mlx-community/Lens-3.8B-4bit` and
    `-8bit` report the IDENTICAL dtype map — `{"BF16": 27_361_664, "U32":
    4_076_863_488}` — for two different quantizations and no declared
    `config` bit width, and the naive container-width sum (~15.24 GiB) is
    *larger* than the real BF16 original (`mlx-community/Lens-3.8B-bf16`,
    ~7.65 GiB). Deliberately not "any packed dtype present" or "majority of
    PARAMETERS packed" — a repo can legitimately mix a small integer buffer
    (a quantization scale/zero-point tensor) alongside real float weights,
    and refusing a size for that case would be an over-correction with no
    evidence behind it.
    """
    if not isinstance(safetensors, dict):
        return None, False
    by_dtype = safetensors.get("parameters")
    if not isinstance(by_dtype, dict):
        return None, False
    quantized_bits = _config_quantization_bits(config) if isinstance(config, dict) else None
    total = 0
    naive_total = 0
    naive_packed = 0
    used_declared_bits = False
    for dtype, count in by_dtype.items():
        dtype_u = str(dtype).upper()
        bits = _DTYPE_BITS.get(dtype_u)
        if not bits or not isinstance(count, int) or count < 0:
            continue
        naive_row = count * bits // 8
        naive_total += naive_row
        if dtype_u in _PACKED_DTYPES:
            naive_packed += naive_row
            if quantized_bits:
                row_bytes = count * quantized_bits // 8
                used_declared_bits = True
            else:
                row_bytes = naive_row
        else:
            row_bytes = naive_row
        total += row_bytes
    if naive_total <= 0:
        return None, False
    if not quantized_bits and naive_packed * 2 > naive_total:
        return None, False
    if total <= 0:
        return None, False
    return total, used_declared_bits


def _quant(safetensors, file: str | None, config=None) -> str | None:
    """The row's quantization, when it is a MEASURED fact — never a guess from
    the repo's own NAME (the user's explicit complaint about llmfit's
    approach, and the reason this function exists at all).

    Three sources, in priority order, all real evidence:

    * a GGUF row's own resolved `file` — the quant token IN the filename
      llama.cpp's own ecosystem publishes it under (`formats.gguf_quant_token`),
      which is a real published fact about the one file this row would
      actually download. Wins outright when set (F3): `_model_row` clears
      `safetensors` for a `file`-resolved row precisely so a repo publishing
      BOTH formats cannot have its OTHER upload's dtype decide this row's
      label while the Download button fetches the GGUF.
    * `config`'s own `quantization`/`quantization_config` block (D777,
      amending D775) — MLX writes `quantization: {bits}`, transformers writes
      `quantization_config: {bits | load_in_4bit | load_in_8bit}`. This is the
      checkpoint's own declaration of its precision, read via the same
      `hub_cache._quantization` a downloaded model's card already trusts, so
      the two surfaces cannot label the same repo two different ways.
    * `safetensors.parameters` — the SAME dtype -> count map `_estimated_bytes`
      already sums, but **only a FLOAT dtype is reported this way.** An
      integer dtype (`_PACKED_DTYPES`) with no `config` evidence names a
      STORAGE CONTAINER, not a quantization — an MLX/GPTQ 4-bit checkpoint
      bit-packs eight weights into each `U32`, and `U32` is not "the
      quantization" any more than "gzip" would be. Among float dtypes, the one
      with the most BYTES (not the most parameters — a small embedding table
      at a different width must not decide the label for an otherwise-uniform
      model) is the one reported.

    `None` when nothing above has real evidence: an unquantifiable repo (no
    GGUF file, no declared config quantization, and either no safetensors
    metadata or only a packed integer dtype with nothing corroborating it)
    renders nothing rather than an inference.
    """
    if file:
        return formats.gguf_quant_token(file)
    if isinstance(config, dict):
        bits = _config_quantization_bits(config)
        if isinstance(bits, int) and bits > 0:
            return f"{bits}-bit"
    if isinstance(safetensors, dict):
        by_dtype = safetensors.get("parameters")
        if isinstance(by_dtype, dict):
            best_dtype, best_bytes = None, -1
            for dtype, count in by_dtype.items():
                dtype_u = str(dtype).upper()
                bits = _DTYPE_BITS.get(dtype_u)
                if not bits or not isinstance(count, int) or count < 0:
                    continue
                total_bytes = count * bits
                if total_bytes > best_bytes:
                    best_dtype, best_bytes = dtype_u, total_bytes
            if best_dtype is not None and best_dtype not in _PACKED_DTYPES:
                return best_dtype
    return None


def _params_band(params: int | None) -> str | None:
    """Which of Part 3's three size bands `params` falls in, or `None` for a
    row with no known parameter count — a band filter drops those rather than
    guessing which one they would belong to."""
    if params is None:
        return None
    if params < 4_000_000_000:
        return "under4b"
    if params <= 15_000_000_000:
        return "4to15b"
    return "over15b"


def _params(safetensors) -> int | None:
    """The repo's real parameter count, read off the Hub's own aggregate
    dtype -> count map exactly as published.

    **D777's "a packed dtype's count needs expanding by a packing ratio" is
    disproven and reverted (D1297).** D777 reasoned that `U32` (say) named a
    count of storage WORDS in a 4-bit checkpoint, each holding several real
    weights, and multiplied by `storage_bits / declared_bits` to recover a
    weight count. That premise does not hold against the Hub's LIST endpoint:
    live-verified against `mlx-community/Qwen3-30B-A3B-4bit`, a model whose own
    name states its size, `parameters.U32` is `30_531_911_680` — already the
    real ~30.5B parameter count, not a ~5x-smaller word count. Multiplying it
    by a packing ratio would fabricate a ~187B model. Applied to the fixture
    that motivated D777 in the first place, `aufklarer/Voxtral-Mini-3B-2507-
    MLX-5bit` (a real 4.68B-parameter model, confirmed against its own
    `usedStorage`/safetensors total), the multiply produced 24.9B: a 5.3x
    OVERcount, the opposite of the undercount D777 set out to fix. `config`'s
    declared bit width is therefore not used here at all any more — see
    `_estimated_bytes`, which still needs it for a different question (how
    many bytes one already-correctly-counted weight costs).

    `total` is used only as a fallback for the shape `parameters` cannot cover
    (present on the row, but not itself a dict) — it is the Hub's own sum of
    the same per-dtype counts, so it agrees with the primary path by
    construction.
    """
    if not isinstance(safetensors, dict):
        return None
    by_dtype = safetensors.get("parameters")
    if isinstance(by_dtype, dict):
        counted = 0
        saw_any = False
        for dtype, count in by_dtype.items():
            if not isinstance(count, int) or count < 0:
                continue
            saw_any = True
            counted += count
        if saw_any:
            return counted or None
    total = safetensors.get("total")
    if isinstance(total, int) and total > 0:
        return total
    return None


def _cached_dirs() -> dict[str, str]:
    """Repo id (`org/name`) -> cache folder name, for MODEL repos.

    One `scandir` of the cache root and nothing else — no `stat`, no walk, no
    reading of anyone's metadata. This runs on every search (HS-5: what is on
    this disk is never served stale), so it has to cost about nothing on a cache
    holding hundreds of repos.
    """
    dirs = {}
    try:
        entries = list(os.scandir(hub_cache_dir()))
    except OSError:
        return dirs
    for entry in entries:
        if not entry.name.startswith("models--"):
            continue  # datasets/spaces/.locks — this search is models only
        if not _entry_is_dir(entry):
            continue
        dirs["/".join(entry.name.split("--")[1:])] = entry.name
    return dirs


def _local_state(cache_dir: str, dirname: str | None) -> dict:
    """How ONE Hub result stands on this disk.

    Measuring is per RESULT, not per cached repo: a page shows at most a couple
    of dozen rows, and of those only the ones actually present cost a walk. The
    AI Models listing would answer this too, but it also reads every repo's
    model card, config and safetensors headers to say what each model is FOR —
    work no row here needs, and work a debounced keystroke must not pay for
    across an entire cache.

    `partial` is a real state, not a rounding of `downloaded`: an interrupted
    pull leaves bytes behind, and calling those "downloaded" would send someone
    to a model that cannot load.

    **The line is `_unfinished_fetch`, not "has at least one snapshot" (D424).**
    A snapshot directory is materialised FILE BY FILE — our own fetcher links
    each blob as it lands — so a repo whose first small file arrived before the
    user pressed ✕ had a revision, had no weights, and read as "downloaded"
    here. What answers honestly is the residue of the stopped fetch itself, and
    that reading lives in `ai_models` beside the listing's own, so this tab and
    that page cannot disagree about one folder.
    """
    if dirname is None:
        return {"state": "none"}
    repo_dir = os.path.join(cache_dir, dirname)
    scan = _scan_repo(repo_dir)
    gguf_on_disk: list[str] = []
    snapshot = _default_snapshot(repo_dir)
    if snapshot is not None:
        try:
            gguf_on_disk = [f for f in os.listdir(snapshot) if f.lower().endswith(".gguf")]
        except OSError:
            gguf_on_disk = []
    return {
        "state": "partial" if _unfinished_fetch(repo_dir) else "downloaded",
        "size": scan.size,
        "files": scan.files,
        # Item 6: WHICH GGUF file is actually on disk, when exactly one is —
        # so a row's variant list (`_model_row`'s new `variants` array) can
        # mark the already-downloaded one without the caller re-deriving it
        # from `files` itself. `None` for a non-GGUF repo, an empty snapshot,
        # or (deliberately) a repo with more than one `.gguf` present — an
        # ambiguous case this field refuses to guess at rather than naming
        # the wrong file as "the one you have".
        "file": gguf_on_disk[0] if len(gguf_on_disk) == 1 else None,
        # Newest atime — "last read", the same measure the cached tab shows.
        "lastUsed": scan.atime or None,
        # Canonicalized like every other fs path the frontend gets, so it can go
        # straight to navigate(path, {isDir: true}).
        "path": canonical_fs_path(repo_dir),
        "dir": dirname,
    }


#: `(baseModel, relation)` parsed off a repo's own `base_model:<relation>:
#: <id>` tag. Moved to `hub_architecture.py` (D1298-adjacent architecture-
#: name recovery) so that module's `_resolve_name` can recover an
#: architecture family name from the SAME tag this row already parses to
#: show "from <org>/<Base>" — one parse, not two independently-maintained
#: copies. Aliased here under the old private name since this module's own
#: call site below predates the move.
_base_model = hub_architecture.parse_base_model_tag


def _gate(raw) -> str | None:
    """The Hub's `gated` field as one of None / "auto" / "manual".

    The Hub sends `False` for an open repo and the two strings for a gated one.
    Anything else truthy is read as "manual": that is the stricter of the two
    gates, and telling somebody a gate opens by signing in when it does not is
    worse than telling them to go and look.
    """
    if not raw:
        return None
    return "auto" if raw == "auto" else "manual"


def _count_variants(raw: dict) -> int:
    """Item 9c (fix round 5); item 5 (round 2): how many distinct weight
    variants this repo ships, best-effort and from data already in `raw`
    (`siblings`, `gguf`, `safetensors` — all already in `_EXPAND`, so this
    costs no extra request). 1 when nothing suggests more than one, never 0
    — a repo the rest of this row exists to describe always has at least
    the one weight set the Download button would fetch.

    GGUF repos: one `.gguf` sibling is one quantization of the SAME
    checkpoint (`Q4_K_M.gguf`, `Q8_0.gguf`, …) — counted via
    `formats.gguf_candidate_files`, the SAME root-level/non-auxiliary/
    shard-collapsing filter `pick_gguf_file` itself uses to decide what
    counts as a real quantization (round 2: this used to be a narrower,
    ad-hoc `("mmproj", "vision")` substring exclusion of its own, which
    could both undercount a sharded quant — one `.gguf` sibling per shard,
    not per quantization — and overcount a `mtp-`/`draft-`/`projector`-named
    helper file the picker already knew to refuse).

    Safetensors/MLX repos: no per-file quant list to count the same way (a
    dtype conversion is usually one subfolder, not one file) — counted only
    when the repo obviously carries more than one, via a Hub-name convention
    a handful of publishers use (`mlx-community`'s own `4bit/`, `8bit/`,
    `bf16/` subfolders being the common case): distinct top-level directories
    among `siblings` whose name looks like a bit-width or dtype token.
    Anything else (the overwhelming majority of repos) reads as 1 rather
    than guessing.
    """
    siblings = raw.get("siblings")
    names = ([s.get("rfilename") for s in siblings if isinstance(s, dict)]
              if isinstance(siblings, list) else [])
    names = [n for n in names if isinstance(n, str)]
    gguf_files = formats.gguf_candidate_files(siblings if isinstance(siblings, list) else [])
    if gguf_files:
        return max(1, len(gguf_files))
    dtype_dirs = {
        n.split("/", 1)[0].lower()
        for n in names
        if "/" in n and re.fullmatch(r"(?:[1248]bit|fp16|bf16|f16|f32|int8|int4)", n.split("/", 1)[0].lower())
    }
    if len(dtype_dirs) > 1:
        return len(dtype_dirs)
    return 1


_FILE_FORMAT_EXTS: tuple[tuple[str, str], ...] = (
    (".safetensors", "safetensors"),
    (".gguf", "gguf"),
    (".npz", "npz"),
    (".onnx", "onnx"),
    (".bin", "bin"),
)


def _file_format(raw: dict) -> str | None:
    """Item 3: the repo's on-disk weight format, read off the SAME
    `siblings` list `_count_variants`/`pick_gguf_file` already read (already
    in `_EXPAND`, so no extra request) — first match in
    `_FILE_FORMAT_EXTS`'s own order, since a repo can ship more than one
    extension (a `.safetensors` main tree beside a `README.md`/config files
    is the common case; a community GGUF republish that also carries an
    unrelated `.bin` LFS pointer is not — `safetensors` before `gguf` before
    the rest matches how `weight_format`/`_quant` already prefer
    safetensors-first when both are present).

    `None` for a repo whose `siblings` names none of these — a PyTorch
    `.pt`/`.ckpt`-only repo, or one this server could not read `siblings`
    for at all. Never guessed from `library`/`pipeline_tag`; only from the
    files actually listed.
    """
    siblings = raw.get("siblings")
    if not isinstance(siblings, list):
        return None
    names = [s.get("rfilename") for s in siblings if isinstance(s, dict)]
    names = [n.lower() for n in names if isinstance(n, str)]
    for ext, token in _FILE_FORMAT_EXTS:
        if any(n.endswith(ext) for n in names):
            return token
    return None


#: The `tags` entry every Laya checkpoint carries (upstream's and the
#: `aac6fef/*-mlx` conversions alike, checked against the Hub API
#: 2026-09-22), and the one word a search hit on a `format_gated` tag must
#: say for itself when it is not already a curated id. The runner code is the
#: key because the gate is about ONE runner's format (`registry.DECISIONS`'s
#: docstring); a second format-gated runner adds a row here, not a branch.
_FORMAT_GATE_FAMILY_TAGS = {"laya-mlx": ("laya",), "mlx-audio-tts": ("qwen3_tts",)}
#: The family tag alone is not enough: upstream's bundle repo
#: (`convaiinnovations/laya`, `library_name: transformers`) wears `laya` too,
#: and a Download there pulls three checkpoints plus eval PNGs into a runner
#: that wants ONE pre-converted MLX export. So the tag branch also asks the
#: card's `library_name` to be the runner's own framework.
_FORMAT_GATE_FAMILY_LIBRARY = {"laya-mlx": "mlx", "mlx-audio-tts": "mlx-audio"}


def _passes_format_gate(reading, model_id: str, raw: dict) -> bool:
    """HS-0 for a tag the runner shares with models it cannot open (D887).

    `text-classification` is supported — `laya-mlx` serves it — but the tag
    is worn by every sentiment BERT, cross-encoder and NLI head on the Hub,
    and after download those cards would say "no engine here reads this
    format" beside a Download button this tab had offered. The cached path
    has the files and lets `formats.loaders()` decide; a search result has
    only metadata, so it needs something besides the tag: the repo is one the
    catalog curates for the runner, or its own `tags` name the runner's
    family. Both are the author's or the curation's claim about the FORMAT,
    which is what `pipeline_tag` on every other row already is.

    Not gated: any reading whose tag is not `format_gated`, and any reading
    with no capability (already dropped by the caller).
    """
    if not ai_tasks.is_format_gated(reading.tag):
        return True
    from fused_render.ai import catalog
    runners = [r for r in available_runners(reading.capability)] or [
        r for r in _all_runners() if r.capability == reading.capability]
    tags = {t for t in (raw.get("tags") or []) if isinstance(t, str)}
    for runner in runners:
        if any(entry.get("id") == model_id for entry in catalog.for_runner(runner.code)):
            return True
        if tags & set(_FORMAT_GATE_FAMILY_TAGS.get(runner.code, ())):
            wanted = _FORMAT_GATE_FAMILY_LIBRARY.get(runner.code)
            if wanted is None or raw.get("library_name") == wanted:
                return True
    return False


def _model_row(raw: dict, cache_dir: str, dirs: dict[str, str],
               footprint_store: dict | None, hardware,
               runner_codes_cache: dict[str, tuple[str, ...]] | None = None,
               ) -> dict | None:
    """One Hub result, joined to the local cache — or None for a row this app
    has no business offering.

    **Five ways to be dropped, and they are the search's whole contract**
    (D313, narrowed by D316, widened by D412). A row that reaches the page
    comes with a Download button or with the one sentence that says what to
    do first, so every one of these is the difference between an actionable
    card and one that apologises:

    * no id — a row the page could not act on at all.
    * a `pipeline_tag` no registered runner serves, or none at all. The tag is
      classified by `capability_for_task`, the same function the Local tab's
      Load button asks, so "searchable" and "loadable" cannot come apart.
    * `private` — visible only because this machine happens to hold a token
      that can see it. There is no step an ordinary account can take to reach
      one: no licence to accept, no queue to join, so a card for it could never
      be actioned by the person reading it.
    * a `library_name` in `_UNRUNNABLE_LIBRARIES` — the right KIND of model in
      a format nothing here reads. The tag says what a repo is FOR and cannot
      see what it is MADE OF, which is how a `.tflite` FLUX got a Download
      button; see that set for why it is a denylist and, importantly, for the
      much smaller thing it claims. A MISSING or non-string `library_name` is
      not a drop: the Hub often does not set it, and silence about the format
      is not evidence against it — only an explicit unrunnable value counts,
      the same way `_gate` reads only what the Hub actually said.
    * (D412) the capability's ACTIVE runner here declares a format tag
      (`Runner.hub_filter_tags`) and `formats.pick_gguf_file` finds nothing
      loadable among the repo's own `siblings` — see below for why this is
      the one drop reason that depends on the resolved runner rather than on
      capability existence alone, and is therefore the one exception to this
      module's "search does not depend on the host" rule.

    **(D779) A GGUF pick is not limited to the ACTIVE runner.** D412 reads as
    "the active runner decides", but a Mac with `mlx-text` active and
    `llamacpp-text` merely AVAILABLE (not preferred) was falling through
    every GGUF-only repo with `file` left `None` — no drop (mlx-text
    declares no format tag, so the D412 branch above never runs), but no
    resolution either, so `quant`/`params`/`estimatedSize`/`fit` were all
    `None` and the client's lazy per-file size lookup (keyed on `file`)
    never fired, leaving the repo's whole-repo `usedStorage` as the only
    number the page had — a multi-quant repo's TOTAL standing in for one
    file's size. So the GGUF pick is tried against the active runner FIRST
    (unchanged), and — only when the active runner declares no format tag at
    all — against the first OTHER runner this machine has AVAILABLE for the
    same capability that does declare one (`registry.available_runners`).
    Still no outbound Hub request: `pick_gguf_file` reads the same `siblings`
    already on the row. The drop rule above is UNCHANGED — it fires only when
    the ACTIVE runner itself needed a pick and found none; a repo the
    secondary runner also cannot resolve simply keeps `file=None`, same as
    before this fix, because the active runner never asked to be a gatekeeper
    for a format it does not speak.

    **`gated` is NOT a drop, and the distinction is the point** (D316). It was
    one, on the rule that every card must be downloadable — a rule drawn one
    step too tight. A gate you open by signing in and accepting a licence is
    not a repo nobody can have; several of the best-known models on the Hub sit
    behind exactly that, and a search that silently omitted them was answering
    a question nobody asked. The gate TRAVELS instead (`gated`: "auto",
    "manual" or None), so the card can say what is needed rather than offering
    a button that 403s. `manual` — the owner grants access by hand — is the one
    case that needs more than logging in, and the Hub does tell us, so it stays
    its own value; a truthy gate we do not recognise is read as `manual`, the
    stricter reading, because guessing "just sign in" about an unknown gate is
    the guess that wastes someone's afternoon.

    **Why the fifth drop is allowed to depend on the resolved runner, when
    every other check here is capability-only (D412).** `llamacpp-text`'s
    GGUF format and `mlx-text`'s safetensors are the first time one capability
    has had two genuinely different on-disk formats behind it — every earlier
    multi-runner capability's variants
    share a format, so `_UNRUNNABLE_LIBRARIES` never had to choose between
    them. A search result this machine's ACTIVE text-generation engine
    cannot resolve at all (a safetensors repo, while llamacpp is the engine
    in force) is not actionable HERE regardless of what a different engine
    elsewhere could do with it — the identical argument
    `_UNRUNNABLE_LIBRARIES` already makes about FORMAT, only now decided per
    machine because the format itself varies per machine. Two people running
    the same query see different results only after making different,
    VISIBLE choices in Preferences, never for a reason neither could see —
    which is what keeps this inside the spirit of "not by what resolves on
    this machine", even though it reads the resolved runner to answer it.
    """
    model_id = raw.get("id") or raw.get("modelId")
    if not isinstance(model_id, str) or not model_id:
        return None
    if raw.get("private"):
        return None
    # `classify_repo`, not `classify`: the repo's `tags` list gets a say when
    # its `pipeline_tag` slot names a task nothing here runs. That slot holds
    # ONE of the tasks a repo may claim, and a search that reads only the slot
    # dropped every `black-forest-labs/FLUX.2-klein-*` repo — `image-to-image`
    # in the slot, `text-to-image` in the tags — while happily listing fifteen
    # community quants OF those repos, which put the runnable task in the slot.
    # See that function for why the widening cannot manufacture a capability.
    reading = ai_tasks.classify_repo(raw.get("pipeline_tag"), raw.get("tags"))
    capability = reading.capability
    if capability is None:
        # HS-0: everything on this tab is runnable HERE. A ruled-out task and an
        # unrecognised one are both dropped, and now for stateable reasons —
        # `reading.support` says which, for a future face that wants to show
        # rather than hide them.
        return None
    if not _passes_format_gate(reading, model_id, raw):
        # HS-0 again, for the one supported tag that is shared with models
        # nothing here opens (D887) — see `_passes_format_gate`.
        return None
    task = reading.label
    library = raw.get("library_name") if isinstance(raw.get("library_name"), str) else None
    if library and library.lower() in _UNRUNNABLE_LIBRARIES:
        return None
    file = None
    runner = for_capability(capability)
    gguf_runner = None
    if runner is not None and "gguf" in runner.hub_filter_tags:
        gguf_runner = runner
    elif runner is not None:
        # D779: the active runner speaks no format this picker knows, but
        # another runner registered for the SAME capability may still be
        # able to load this repo — merely not preferred, not unavailable.
        # Only tried when the active runner itself declared no tag at all;
        # an active runner that DID declare one and found nothing already
        # took the drop branch above, and that verdict is the active
        # runner's alone to make (see the docstring's D779 paragraph).
        for candidate in available_runners(capability):
            if candidate.code != runner.code and "gguf" in candidate.hub_filter_tags:
                gguf_runner = candidate
                break
    if gguf_runner is not None:
        # The one runner-specific branch in this module (see the docstring's
        # last section) — `pick_gguf_file` is a GGUF-specific function, and
        # `hub_filter_tags` names the FILTER TAG generically but not the
        # picker that goes with it, since llama.cpp's is the only format
        # that needs one today. A future second format-specific runner would
        # need its own branch here, not a new item in `hub_filter_tags`.
        siblings = raw.get("siblings")
        names = ([s.get("rfilename") for s in siblings if isinstance(s, dict)]
                 if isinstance(siblings, list) else [])
        file = formats.pick_gguf_file(names)
        if file is None and gguf_runner is runner:
            # Only the ACTIVE runner's own inability to resolve a pick drops
            # the row (D412) — a secondary runner finding nothing is not a
            # verdict the active runner ever asked for.
            return None
    safetensors = raw.get("safetensors")
    config = raw.get("config")
    # F3 (code review): a `file`-resolved row (llama.cpp is the active text
    # engine and this repo also ships GGUF) downloads THAT file — a repo that
    # ALSO publishes safetensors is publishing a different upload the Download
    # button never touches. Reading size/params/quant off it here would make
    # every one of those fields describe the full-precision weights while the
    # button fetches a quantized GGUF, and — because `estimated_size` would
    # then be non-null — would suppress `HubResultRow`'s lazy per-file lookup
    # that would otherwise correct it (`wantsTotal` goes false). Treating
    # safetensors as absent for this row is what lets the file's own token
    # (`_quant`, below) and the file's own bytes (the lazy `hub/size` lookup,
    # once the fix for F1 keys it by `file` too) win instead, exactly as this
    # repo's Download button would.
    if file is not None:
        safetensors = None
    params = _params(safetensors)
    estimated_size, estimated_size_is_estimate = _estimated_bytes(safetensors, config)
    quant = _quant(safetensors, file, config)
    # `params` from the Hub's own `gguf` metadata expand (`_EXPAND`, no extra
    # request), which reports the checkpoint's REAL parameter count straight
    # off the GGUF header — quantization-invariant, unlike `estimatedSize` —
    # and costs nothing extra to keep. `_capability_score` reads `params`
    # directly with no bytes-per-param conversion, so this figure alone
    # cannot leak a memory verdict; it is only ever a capability-axis input
    # and a Params-column fact.
    #
    # **Read for EVERY GGUF repo, not only a `file`-resolved one** (D793).
    # Gating this on `file` tied it to `pick_gguf_file` having run, which
    # only happens when some runner for the capability declares the `gguf`
    # format tag — true for text generation and false for the other three.
    # So a `text-to-image` GGUF republish (`leejet/FLUX.2-klein-4B-GGUF`)
    # arrived with `params`, `estimatedSize`, `quant` and `fit` ALL null,
    # and `_composite_raw_score` then read three of its five axes off pure
    # missing-evidence defaults (`_FIT_DEFAULT` 40, `_capability_score(None)`
    # 30, `_speed_score(None, None)` 63) — the same three constants for every
    # such repo, leaving only recency and popularity (0.25 of the blend) able
    # to tell any two of them apart. Every GGUF diffusion repo therefore
    # clustered in one flat band near the truncation boundary regardless of
    # how good or how popular it was, which is not a ranking, it is a coin
    # flip. `gguf.total` is the one real fact available to break that tie,
    # and reading it does not depend on any runner: it is the Hub's answer
    # about the repo, not this machine's answer about the format.
    gguf_meta = raw.get("gguf")
    gguf_total = gguf_meta.get("total") if isinstance(gguf_meta, dict) else None
    params_from_gguf = False
    if params is None and isinstance(gguf_total, int) and gguf_total > 0:
        params = gguf_total
        params_from_gguf = True
    # Fit/speed derivation for a GGUF row was DELETED (three code review
    # rounds each caught the same under-report class re-emerging — see the
    # DECISIONS.md entry recorded alongside this change). It is not a bug
    # this module can patch by recognising more quant tokens: `formats.
    # gguf_quant_token`'s regex resolves tokens (`Q8_K_XL`, `FP8`, `Q5_1`,
    # `IQ4_NL`, `Q4_1`, ...) that `fit._quant_key` has no bytes-per-param
    # entry for, and `_weight_bytes` silently falls back to
    # `DEFAULT_BYTES_PER_PARAM` (0.58, "4-bit-ish") for ANY unrecognised
    # string whenever there is no real `size_gb` to prefer — which is always
    # true here, since a `file`-resolved row has no safetensors-derived
    # `estimated_size`. A 30B `Q8_K_XL` file computes 30e9 x 0.58 = 17.4GB
    # against a real ~31.5GB and still reads "easy" on a 32GB machine. There
    # is no whitelist of tokens that makes `params x bytes-per-param` safe
    # in general — only the actual file's bytes do — so a GGUF row's `fit`
    # and `speedEstimate` are unconditionally `None` here. The client's lazy
    # per-file `hub/size` lookup, which fires anyway for every row without a
    # server-supplied `estimatedSize`, is the ONLY thing that ever produces
    # a memory verdict or a tok/s figure for such a row.
    #
    # `params_from_gguf` joins `file` as a reason to refuse (D793), and it has
    # to: the paragraph above argues from the PARAMS being a GGUF
    # checkpoint's, not from `pick_gguf_file` having run. Feeding a
    # `gguf.total` params count into `fit.verdict` with no `size_gb` beside it
    # is precisely the `params x DEFAULT_BYTES_PER_PARAM` guess three review
    # rounds deleted — widening where that count comes from must not quietly
    # re-open the door it came out of.
    size_gb = (estimated_size / fit.GB_BYTES) if estimated_size else None
    judgeable = file is None and not params_from_gguf
    # SPEC item 3: a GGUF row's `file` may ALREADY have a real byte count on
    # hand — not guessed, not fetched here, but the exact same
    # `("size", ...)` cache entry `api_hub_size` populates once a card for
    # this (model_id, file) pair scrolled into view and resolved its true
    # size (see that route's own docstring for why a per-row Hub round trip
    # inside a search reply is refused). Reusing it here costs nothing
    # extra — no request, just a dict read — and turns "you have to open
    # this card once before its verdict shows up on the NEXT search" into
    # "shows up immediately once it is known at all". A cache miss (the
    # common case, nothing has ever measured this file) leaves `judgeable`
    # exactly as the three code-review rounds above pinned it: unconditionally
    # unjudgeable off `params * DEFAULT_BYTES_PER_PARAM`.
    # `params=None` on this branch specifically — NOT the shared `params`
    # variable — is load-bearing: `_weight_bytes` prefers `params x bpp` over
    # a real `size_gb` whenever the quant token is one `_quant_key` happens to
    # recognise (see its own docstring's "measured beats guessed" precedence,
    # one level down), which for a recognised token like `Q8_K_XL` would
    # silently throw the real bytes away and reconstruct the exact guess this
    # whole `judgeable` gate exists to refuse. Passing `None` here forces
    # `_weight_bytes` onto its `size_gb`-branch, the same way `api_hub_size`
    # itself already calls `fit.verdict(..., params=None, ...)` for the
    # identical reason.
    real_file_size = _cached_gguf_file_size(model_id, file) if file is not None else None
    # Item 2 (fix round, D1298): a safetensors row's `estimatedSize`, when it
    # came from a PACKED dtype sized at `config`'s declared bit width rather
    # than a plain float dtype sum, excludes the quantization scale/zero-point
    # tensors and so runs a little under the real total (see
    # `_estimated_bytes`'s own docstring) — reusing the existing `sizeSource`
    # convention (already `"estimated"`/`"cached"`/`None` for a GGUF row's
    # fit/speed footprint) rather than inventing a second "is this a real
    # measurement" flag for the same fact. Overwritten below by `"cached"` or
    # a fresh `"estimated"` for a `file`-resolved GGUF row, neither of which
    # can fire here (both require `file is not None`, and `estimated_size` is
    # already forced to `None` for such a row above).
    size_source = "estimated" if estimated_size_is_estimate else None
    if real_file_size is not None:
        size_gb = real_file_size / fit.GB_BYTES
        judgeable = True
        verdict_params = None
        size_source = "cached"
    else:
        verdict_params = params
        # B (bugbot): a GGUF row with no cached byte count is not
        # automatically ungoverned by the `judgeable` refusal above (D1249) —
        # the reason that gate exists is `_weight_bytes` silently falling
        # back to `DEFAULT_BYTES_PER_PARAM` (0.58, "4-bit-ish") for a quant
        # token it does NOT recognise. D1250 filled `QUANT_BYTES_PER_PARAM`
        # with real bytes/param figures for the GGUF suffixes this codebase
        # already ranks, so a token `fit._quant_key` DOES recognise, paired
        # with a real `params` count (read off the Hub's `gguf.total`/
        # safetensors metadata above, not guessed), is a real footprint —
        # `params x quant_bytes_per_param(token)` — not the guess the gate
        # was written to refuse. Only fires when there is no better, real
        # per-file size on hand (the branch above) and only for a
        # recognised token; an unrecognised one (`IQ9_FAKE`) still leaves
        # this row unjudgeable exactly as before.
        if (not judgeable and quant is not None
                and fit._quant_key(quant) is not None
                and isinstance(params, (int, float)) and params > 0):
            bpp = fit.quant_bytes_per_param(quant)
            size_gb = (params * bpp) / fit.GB_BYTES
            judgeable = True
            verdict_params = None
            size_source = "estimated"
    fit_verdict = (
        fit.verdict(capability, model_id, size_gb, params=verdict_params,
                    footprint_store=footprint_store, hardware=hardware)
        if judgeable else None)
    speed_estimate = (
        speed.estimate_tok_s(size_gb, params=verdict_params, hardware=hardware)
        if judgeable and capability == TEXT_GENERATION else None)
    created = raw.get("createdAt") if isinstance(raw.get("createdAt"), str) else None
    base_model, relation = _base_model(raw.get("tags"))
    # (D793) The repo's weight FORMAT, when the Hub said something that
    # amounts to one — `"gguf"` for a repo that ships `.gguf` and carries no
    # safetensors metadata of its own, `None` for everything else, including
    # a mixed repo that publishes both (its safetensors upload is the one
    # every other field on this row already describes).
    #
    # Its only consumer is `hubFamilies.ts`'s grouping key, and that is the
    # whole reason it exists: a GGUF republish and a 4-bit safetensors
    # republish of one base model are not two views of the same download,
    # and collapsing them into one family made the GGUF one unreachable —
    # its `matchScore` can never win the primary contest (see the
    # `params_from_gguf` note above for why three of its axes are constants),
    # so it was always the variant behind the expander. Read off the Hub, not
    # guessed from the repo's name, exactly like `_quant` and `library`.
    weight_format = "gguf" if gguf_meta and not isinstance(raw.get("safetensors"), dict) else None
    # Item 3: the on-disk FILE format, read off the same `siblings` list
    # `_count_variants`/`pick_gguf_file` already read (no extra request) —
    # first match in priority order, since a repo can ship more than one
    # (a safetensors main tree beside a community GGUF quant folder is
    # common; the main tree is what `formatToken()` should name).
    file_format = _file_format(raw)
    # Item 2 (scope-corrected)/item 3 of the architecture-detection brief
    # (D1287+): is ANYTHING available for this row's capability actually
    # going to be able to open it, once downloaded? Widened from the single
    # ACTIVE runner to every runner `registry.available_runners` says CAN
    # run here — a row only the non-preferred runner can open must not be
    # flagged just because it is not the one currently in force (see that
    # function's own docstring for the identical argument about FORMAT).
    #
    # `architecture` (D1287, item 1 + the mid-task "always list the
    # architecture" addition): resolved for EVERY row, not only ones that
    # end up flagged — `hub_architecture.resolve` is a pure `raw`-dict walk,
    # no extra Hub request. Its own `shipped` memoization IS a registry
    # touch, cached by `(engine, capability)` after the first row of a given
    # pair — see that function's own docstring; the false "no per-row
    # registry/filesystem cost" claim this comment used to make (finding 7
    # of the follow-up review) was about a DIFFERENT cost, `available_
    # runners(capability)` below, not this call. Feeds both the new
    # `architecture`/`engine` fields below AND `admission()`'s reason text
    # when nothing available admits the row. `capability` is now threaded
    # through (finding 4): `_is_shipped` must judge "is this engine shipped"
    # against runners for THIS row's capability, not any capability at all —
    # otherwise a text-to-video Diffusers repo reads "shipped" off the
    # Diffusers IMAGE runners, which cannot open it.
    model_type = config.get("model_type") if isinstance(config, dict) else None
    architecture = hub_architecture.resolve(raw, capability=capability)
    if runner is not None:
        siblings = raw.get("siblings")
        sibling_names = frozenset(
            s.get("rfilename") for s in siblings if isinstance(s, dict)
        ) if isinstance(siblings, list) else frozenset()
        sibling_names = frozenset(n for n in sibling_names if isinstance(n, str))
        # Finding 7: `available_runners(capability)` does an `os.path.isfile`
        # plus uncached platform probes per runner — real cost when called
        # once per row. `runner_codes_cache`, when the caller supplies one
        # (every production call site now does; see the three `_model_row`
        # call sites), memoizes it per capability for the life of one
        # request/pool build instead of paying that cost per row.
        if runner_codes_cache is not None:
            runner_codes = runner_codes_cache.get(capability)
            if runner_codes is None:
                runner_codes = tuple(r.code for r in available_runners(capability))
                runner_codes_cache[capability] = runner_codes
        else:
            runner_codes = tuple(r.code for r in available_runners(capability))
        # Finding 1: judged against every AVAILABLE runner (unchanged
        # ranking/sorting/loadable verdict), but now ALSO told which runner
        # is ACTIVE — `admission()` only uses this to populate the new,
        # informational `runs_on` value (a "Runs on <Engine>" chip) when the
        # active runner itself refuses but another available one admits.
        # `loadable`/`loadable_reason` are unaffected by this addition, and
        # `supervisor.load`'s own download routing (via `_runner_or_raise`)
        # is untouched — this is a display-only fact.
        #
        # Round "Diffusers admission is unconditional": `library_name` is
        # ALSO threaded through now, for the Diffusers runners' own
        # `"diffusers"` admission kind (`hub_loadable.loadable_kind`) — the
        # same `raw["library_name"]` `architecture` above already reads via
        # `hub_architecture.resolve`, no new fact, no extra Hub request.
        library_name = raw.get("library_name")
        library_name = library_name if isinstance(library_name, str) else None
        # Round "derive mflux admission from the installed engine": `base_model`
        # is ALSO threaded through now, for `mflux-image`'s own `"mflux"` kind
        # (mflux's `explicit_base` rule) — the exact same `base_model` this
        # function already computed above (from the row's own `base_model:`
        # tag) for the "from <org>/<Base>" display line; no new fact, no
        # extra Hub request.
        loadable, loadable_reason, runs_on = hub_loadable.admission(
            runner_codes=runner_codes, model_id=model_id, model_type=model_type,
            names=sibling_names, library_name=library_name, base_model=base_model,
            architecture=architecture, active_runner_code=runner.code)
    else:
        loadable, loadable_reason, runs_on = True, None, None
    return {
        "id": model_id,
        # Measured, never guessed from the repo's own name — see `_quant`'s
        # own docstring for the two sources this can come from and why a
        # third (name-matching) is deliberately not one of them.
        "quant": quant,
        # What this repo was derived from, and how — parsed off the Hub's own
        # `base_model:<relation>:<id>` tag, or (None, None) for a row standing
        # alone or one whose tags this server could not read. The GROUPING
        # rule that turns this into one row per family is the frontend's
        # (`hubFamilies.ts`) — this is the raw fact, not the judgement.
        "baseModel": base_model,
        "relation": relation,
        # Item 9c (fix round 5): how many weight variants this repo ships —
        # `_count_variants`'s own docstring for the (best-effort, no extra
        # request) rule. Renamed from `variants` (item 6): that name now
        # belongs to the array below, and a bare count vs. a list of the
        # actual files must not share one key.
        "variantCount": _count_variants(raw),
        # Item 6: the actual GGUF files this repo ships, one entry per
        # `formats.gguf_candidate_files` result (same filter `variantCount`
        # itself now reads, D1251) — `None` for every non-GGUF row, since
        # there is no per-file listing to offer one for (a safetensors/MLX
        # "variant" is a whole subfolder, not a pickable single file this
        # download path could act on). Each entry's `quant` is `formats.
        # gguf_quant_token`'s read of the file's OWN name — the same real,
        # published fact `_quant` itself prefers over a repo-name guess.
        "variants": (
            [{"file": f, "quant": formats.gguf_quant_token(f),
              "downloadable": formats.gguf_file_is_downloadable(f)}
             for f in formats.gguf_candidate_files(raw.get("siblings") or [])]
            if weight_format == "gguf" else None),
        # "gguf" or None — the other half of that grouping key. See
        # `weight_format` above.
        "format": weight_format,
        # {verdict, basis, footprintBytes, score, runMode} or None — the same
        # judgement `ai_runtime.describe_catalog` computes for a downloaded
        # model, over the SAME `fit.verdict` this app already trusts, so a
        # Hub row and a local card cannot disagree about what "fits" means.
        "fit": fit_verdict,
        # {tokensPerSecond, method, backend, bandwidthGbS, contextTokens,
        # calibrated, calibrationFactor} or None — text-generation only, the
        # same restriction `ai_runtime.describe_catalog` applies, because the
        # unit means nothing for the other three capabilities.
        "speedEstimate": speed_estimate,
        # ISO8601 or None. Already in `_EXPAND` and thrown away before this —
        # the field the "New" sort orders by but the page never drew.
        "created": created,
        "task": task,
        # The same sentence the local cards show on hover, so a task means the
        # same thing on both tabs or it means nothing.
        "taskHelp": ai_tasks.help_for(reading.tag),
        "pipelineTag": raw.get("pipeline_tag"),
        # Use case(s) by `registry.use_cases`' heuristic over the repo id, the
        # pipeline tag and the Hub tags (SPEC AI-28b) — text generation only, `[]`/False
        # for every other capability. A guess; curated models never come here.
        "useCases": (list(registry.use_cases(
            model_id, pipeline_tag=raw.get("pipeline_tag"),
            hub_tags=tuple(t for t in (raw.get("tags") or ()) if isinstance(t, str))))
            if capability == TEXT_GENERATION else []),
        # Never null, by the drop rule above — it is what the page hands to
        # `POST /api/ai/runtime/download`, which needs to know which runner is
        # being asked for.
        "capability": capability,
        # The ONE file `pick_gguf_file` chose, for a GGUF row — None for
        # every other row. Carried so `POST /api/ai/runtime/download` can act
        # without re-deriving the pick from `siblings` a second time; the id
        # stays a bare repo id regardless (no `repo:file` grammar — see
        # `llama_text.py`'s own docstring for why one was rejected).
        "file": file,
        # None, "auto" or "manual" — never absent and never False, so the page
        # tests one field for "is there a gate and what kind". A missing key
        # would make "no gate" and "the Hub did not say" the same answer.
        "gated": _gate(raw.get("gated")),
        # Whatever the Hub said, minus the values dropped above — so the badge
        # on a card and the reason a card exists read off the same field.
        "library": library,
        "downloads": raw.get("downloads") if isinstance(raw.get("downloads"), int) else None,
        "likes": raw.get("likes") if isinstance(raw.get("likes"), int) else None,
        "updated": raw.get("lastModified") if isinstance(raw.get("lastModified"), str) else None,
        "params": params,
        "estimatedSize": estimated_size,
        # B (bugbot): whether this row's fit/speed footprint came from a real
        # measured byte count ("cached"), a `params x quant_bytes_per_param`
        # estimate off a recognised GGUF quant token ("estimated"), or
        # neither (`None` — an unrecognised token, or params unknown). The
        # client's lazy `hub/size` lookup, once it lands, still overrides
        # whatever this says with the real measured size.
        "sizeSource": size_source,
        "local": _local_state(cache_dir, dirs.get(model_id)),
        "url": f"{hub_endpoint()}/{model_id}",
        # Item 3: the on-disk file format read off `siblings` — see
        # `_file_format`'s own docstring. Independent of `format` above,
        # which is a grouping key for GGUF republishes specifically, not a
        # general "what's in the repo" fact; `formatToken()` combines this
        # with `library` for the badge text.
        "fileFormat": file_format,
        # Item 2 (scope-corrected): never drops a row — `admission()` only
        # flags one the ACTIVE runner for this capability will refuse once
        # downloaded. `loadableReason` is the bare clause the frontend's
        # chip appends after "Won't run here · "; always `None` when
        # `loadable` is True.
        "loadable": loadable,
        "loadableReason": loadable_reason,
        # Finding 1 of the follow-up review: a third, neutral row state,
        # distinct from `loadableReason` (which is only ever set when
        # `loadable` is False). Set ONLY when `loadable` is True, the ACTIVE
        # runner for this capability itself refuses this row, and another
        # AVAILABLE runner would admit it — names that other engine (e.g.
        # `"Diffusers"`) for a plain, non-warning "Runs on <Engine>" chip.
        # `None` otherwise, including every row where the active runner
        # itself admits (the common case) and every row nothing admits at
        # all (that is `loadableReason`'s case, not this one).
        "runsOnEngine": runs_on,
        # Mid-task addition to D1287+: the same `hub_architecture.resolve`
        # fact `loadableReason` above draws its wording from, surfaced
        # unconditionally so the drawer can show an Architecture line for
        # EVERY row, not only ones that fail loadability. `None`/`None` for
        # a repo whose `raw` names nothing this module recognises — never a
        # reason to blank the row, only to render the drawer's existing
        # "not recorded" convention.
        "architecture": architecture.name,
        "engine": architecture.engine,
        # Finding 5: `architecture.name` is sometimes nothing more than the
        # bare `library_name` that ALSO produced `engine` (e.g. "diffusers"
        # / "Diffusers") — a stutter, not two facts. The frontend uses this
        # to suppress its own drawer " · <engine>" suffix and the loadable
        # chip's parenthetical already suppresses it server-side (see
        # `hub_loadable._generic_reason`).
        "architectureNameIsLibrary": architecture.name_is_bare_library,
    }


#: `_get`'s 401/403 sentence, our own constant (not the Hub's text): a response
#: carrying it also carries `fix: hf-login` (fixes.py) — `_hf_fix`.
HUB_REFUSED = ("The Hub refused this request. A private or gated repo needs a token — "
               "sign in to Hugging Face in Preferences → Integrations, or set HF_TOKEN.")


def _hf_fix(error: str | None) -> dict:
    """Only while no token is saved: with one, a refusal is a gated repo whose
    terms are not accepted yet, which signing in again does not fix."""
    return {"fix": "hf-login"} if error == HUB_REFUSED and not _token() else {}


def _get(url: str) -> tuple[httpx.Response | None, str | None]:
    """One authenticated GET at the Hub: (response, error). Never raises — an
    unreachable Hub is a sentence on the page, not a 500 from this server.

    Shared by the two outbound calls this module makes, so a rate limit or a
    refused token reads the same whether the page was searching or asking one
    repo how big it is.
    """
    headers = {"Accept": "application/json"}
    token = _token()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        response = httpx.get(url, headers=headers, timeout=_TIMEOUT_S,
                             follow_redirects=True)
    except httpx.HTTPError as e:
        # Offline, DNS, TLS, timeout — all the same to the person looking at the
        # page, and all worth naming rather than spinning forever.
        return None, f"Could not reach {urlsplit(hub_endpoint()).netloc}: {e.__class__.__name__}"
    if response.status_code == 401 or response.status_code == 403:
        return None, HUB_REFUSED
    if response.status_code == 429:
        return None, "The Hub is rate-limiting this machine. Try again in a minute."
    if response.status_code >= 400:
        return None, f"The Hub answered {response.status_code}."
    return response, None


def _fetch(params: dict) -> tuple[list, str | None]:
    """The Hub's model list for one query: (rows, error)."""
    response, error = _get(f"{hub_endpoint()}/api/models?{urlencode(params, doseq=True)}")
    if error or response is None:
        return [], error
    try:
        payload = response.json()
    except ValueError:
        return [], "The Hub sent something that is not JSON."
    if not isinstance(payload, list):
        return [], "The Hub sent an unexpected reply."
    return payload, None


def _fetch_query_tags(base_params: dict, query_tags: tuple[str, ...],
                       extra_tags: tuple[str, ...], sort_field: str,
                       direction: int) -> tuple[list, str | None]:
    """One or more Hub fetches for `query_tags`, merged: (rows, error).

    Extracted (fix round 6, item 5) so `api_hub_search`'s facet computation
    can run the identical single-tag/multi-tag fetch a second time with a
    different `base_params` (author dropped) without duplicating this logic
    — see that call site for why. Behaviour is otherwise unchanged from the
    inline version this replaced: a single tag (or none) is one request; more
    than one tag is one request PER TAG, merged and de-duped by repo id (the
    Hub can return the same id on more than one tag's keyword-search page),
    then re-sorted by the requested field so a multi-tag merge ranks
    identically to a single-tag fetch.
    """
    if len(query_tags) <= 1:
        params = dict(base_params)
        if query_tags:
            tag = query_tags[0]
            params["filter"] = [tag, *extra_tags] if extra_tags else tag
        return _fetch(params)
    rows: list = []
    seen_ids: set[str] = set()
    error = None
    for tag in query_tags:
        tag_params = dict(base_params)
        tag_params["filter"] = [tag, *extra_tags] if extra_tags else tag
        tag_rows, tag_error = _fetch(tag_params)
        if tag_error:
            error = tag_error
            continue
        for row in tag_rows:
            row_id = row.get("id") if isinstance(row, dict) else None
            if row_id is not None and row_id in seen_ids:
                continue
            if row_id is not None:
                seen_ids.add(row_id)
            rows.append(row)
    if not rows and error:
        return [], error

    def _sort_key(row: object) -> tuple[bool, object]:
        value = row.get(sort_field) if isinstance(row, dict) else None
        return (value is not None, value if value is not None else 0)

    rows.sort(key=_sort_key, reverse=(direction == -1))
    return rows, None


def _facets(models: list[dict]) -> dict:
    """Publisher/quant option lists for the search screen's dropdown menus
    (fix round 6, item 5) — `{"publishers": [{"id", "count"}, ...],
    "quants": [...]}`, each sorted by count desc then name and capped at 40.

    Computed over the same rows the caller already has in hand: publisher is
    parsed off the repo id (`org/name`), quant is the row's own MEASURED
    `quant` (never a guess). Callers are responsible for handing this a row
    set that has NOT yet been narrowed by the quant filter or (for
    publisher) the wire-level `author` param — see `api_hub_search`'s own
    comment on why an already-narrowed set would collapse the menu to the
    one value already picked.
    """
    publisher_counts: dict[str, int] = {}
    quant_counts: dict[str, int] = {}
    for row in models:
        model_id = row.get("id")
        if isinstance(model_id, str) and "/" in model_id:
            publisher = model_id.split("/", 1)[0]
            if publisher:
                publisher_counts[publisher] = publisher_counts.get(publisher, 0) + 1
        quant = row.get("quant")
        if isinstance(quant, str) and quant:
            quant_counts[quant] = quant_counts.get(quant, 0) + 1

    def _top(counts: dict[str, int]) -> list[dict]:
        ordered = sorted(counts.items(), key=lambda pair: (-pair[1], pair[0]))
        return [{"id": name, "count": count} for name, count in ordered[:40]]

    return {"publishers": _top(publisher_counts), "quants": _top(quant_counts)}


def _fetch_used_storage(model_id: str) -> tuple[int | None, str | None]:
    """One repo's total bytes on the Hub: (usedStorage, error).

    The DETAIL endpoint, which answers with an object rather than the list
    `_fetch` reads — and it is the only endpoint that will expand this field at
    all (see the module docstring). The id is quoted into the PATH with its
    slash intact and nothing else surviving, so a repo name carrying a `?`
    cannot become a second query parameter.

    Anything that is not a plain non-negative int is no answer: a string of
    digits, a float, a `True`. This route's only job is the total, so a repo the
    Hub does not measure reports None rather than falling back to the dtype map
    the search already tried.
    """
    url = (f"{hub_endpoint()}/api/models/{quote(model_id, safe='/')}"
           f"?{urlencode({'expand[]': 'usedStorage'})}")
    response, error = _get(url)
    if error or response is None:
        return None, error
    try:
        payload = response.json()
    except ValueError:
        return None, "The Hub sent something that is not JSON."
    if not isinstance(payload, dict):
        return None, "The Hub sent an unexpected reply."
    used = payload.get("usedStorage")
    if isinstance(used, bool) or not isinstance(used, int) or used < 0:
        return None, None
    return used, None


def _fetch_file_size(model_id: str, file: str) -> tuple[int | None, str | None]:
    """One named file's own bytes within a repo: (size, error) — the bytes
    the row's resolved GGUF `file` would actually add to disk, never the
    repo-wide total `_fetch_used_storage` answers.

    **`blobs=true` on the SAME detail endpoint**, not a second one — verified
    against `huggingface_hub`'s own `HfApi.model_info(files_metadata=True)`
    (`hf_api.py`: `if files_metadata: params["blobs"] = True`), which is what
    turns the bare-filename `siblings` the LIST endpoint already returns (see
    `_EXPAND`'s own docstring) into filename + size + LFS metadata on this
    per-repo endpoint. Still one GET, still one round trip.

    A file the Hub does not list among `siblings` (renamed since the search
    that resolved it, or simply wrong) reports no size rather than a stale
    guess. Anything that is not a plain non-negative int is the same "no
    answer" `_fetch_used_storage` already reads for `usedStorage`.
    """
    url = f"{hub_endpoint()}/api/models/{quote(model_id, safe='/')}?{urlencode({'blobs': 'true'})}"
    response, error = _get(url)
    if error or response is None:
        return None, error
    try:
        payload = response.json()
    except ValueError:
        return None, "The Hub sent something that is not JSON."
    if not isinstance(payload, dict):
        return None, "The Hub sent an unexpected reply."
    siblings = payload.get("siblings")
    if not isinstance(siblings, list):
        return None, None
    for sibling in siblings:
        if not isinstance(sibling, dict) or sibling.get("rfilename") != file:
            continue
        size = sibling.get("size")
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            return None, None
        return size, None
    return None, None


def _cached(key: tuple):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < _CACHE_TTL_S:
            return hit[1]
    return None


def _cached_gguf_file_size(model_id: str, file: str) -> int | None:
    """A real byte count for `(model_id, file)`, IF `api_hub_size` already
    resolved and cached one within its own TTL — the exact same `("size",
    ...)` cache key that route reads/writes, never a second cache with its
    own invalidation story. `None` for a miss (never measured, or the TTL
    already lapsed), which callers must treat as "unknown", not "zero"."""
    key = ("size", hub_endpoint(), model_id, file, bool(_token()))
    payload = _cached(key)
    if not isinstance(payload, dict):
        return None
    size = payload.get("fileSize")
    return size if isinstance(size, int) and not isinstance(size, bool) and size > 0 else None


def _store(key: tuple, value: dict) -> None:
    with _cache_lock:
        if len(_cache) >= _CACHE_MAX:
            # Oldest first — this is a politeness cache, not a correctness one,
            # so the cheapest eviction that bounds memory is the right one.
            for stale, _ in sorted(_cache.items(), key=lambda kv: kv[1][0])[: _CACHE_MAX // 2]:
                _cache.pop(stale, None)
        _cache[key] = (time.monotonic(), value)


def _mirror_key(row: dict) -> tuple[str, int, str] | None:
    """`(trailing name segment, params, quant)` — the untagged-republish
    signal `hubFamilies.ts` mirrors on the frontend, absent (`None`) whenever
    `params` or `quant` is unmeasured, since a null is not a value two rows
    can agree on."""
    params, quant = row.get("params"), row.get("quant")
    if params is None or quant is None:
        return None
    return (row["id"].rsplit("/", 1)[-1], params, quant)


def _pull_in_family_members(kept: list[dict], remaining: list[dict]) -> list[dict]:
    """`kept` (the rows `limit` would otherwise cut the response to) with any
    `remaining` candidate reinserted that belongs to a family a kept row
    already heads or belongs to — so a family never straddles the page
    boundary with only its weaker half showing.

    **`limit` counts MODELS, not rows returned by the Hub.** Grouping quant
    and finetune republishes into one family is entirely the frontend's job
    (`hubFamilies.ts`) — this function never groups anything itself — but a
    family can only fold together the rows a search actually hands back, and
    the Hub's own ranking routinely puts a base model and its strongest
    republish on opposite sides of an ordinary page size. Reaching a little
    past `limit` here is what keeps that fold from depending on where the cut
    happened to fall.

    **The membership test only has to be a SUPERSET of `hubFamilies.ts`'s own
    key equality, never an exact match.** A row this function pulls in that
    the frontend then declines to group renders as its own standalone family
    — a harmless miss in the other direction. A row this function fails to
    pull in reproduces the exact bug this exists to close. So every branch
    below errs toward including a candidate, and the three tests it runs
    mirror the frontend's own signals directly: a candidate names a kept
    row as its base; a candidate and a kept row agree on the untagged mirror
    triple (`_mirror_key`); or — the direction that is easy to skip and just
    as necessary — a KEPT row names the CANDIDATE as its base, because the
    base heads its family (D802) and its absence below the cut is exactly
    what let a republish stand in for its own parent.

    **A pulled-in row is built by the identical `_model_row` call as every
    other row on the page** — this function only reorders and filters an
    already-built list, so a reader cannot tell a pulled-in row from one that
    was never in danger of being cut.

    **Placement.** This function decides MEMBERSHIP only — it never decides
    where a pulled-in row is drawn. It used to reinsert a pulled-in base
    immediately before the kept variant that named it (and every other
    pulled-in row immediately after its match), on the theory that
    `HubResults.tsx` would draw a whole family at its primary member's index
    and delete every other member from the drawn order. That table is gone:
    `HubSearchScreen.tsx` draws every row flat, in payload order, with no
    family grouping (see that file's own header comment) — so a placement
    rule tuned for a grouping consumer that no longer exists just meant a
    pulled-in base could land ahead of a variant that outranks it, visibly
    breaking the sort (D859). The caller now re-sorts the union this
    function returns by the same key the page was already ranked on, so
    this function is free to return members in whatever order it finds
    them.

    **Ranking within the pull-in.** `remaining` arrives already in the same
    rank order `kept` was truncated from, so scanning it in order and
    stopping at each cap keeps the highest-ranked overflow members and drops
    the rest — the cap bites on the weakest candidates, never the strongest.
    """
    kept_ids = {row["id"] for row in kept}
    total_added = 0
    result: list[dict] = []
    for row in kept:
        before: list[dict] = []
        after: list[dict] = []
        added_here = 0
        row_base = row.get("baseModel")
        row_mirror = _mirror_key(row)
        for cand in remaining:
            if added_here >= _FAMILY_PULL_IN_PER_FAMILY_CAP:
                break
            if total_added + added_here >= _FAMILY_PULL_IN_TOTAL_CAP:
                break
            cand_id = cand.get("id")
            if cand_id is None or cand_id in kept_ids:
                continue
            if row_base is not None and row_base == cand_id:
                # (c) — this candidate IS the kept row's declared base.
                before.append(cand)
            elif cand.get("baseModel") == row["id"] or (
                row_mirror is not None and _mirror_key(cand) == row_mirror
            ):
                # (a) — the candidate declares this kept row as its base.
                # (b) — the candidate mirrors this kept row's untagged triple.
                after.append(cand)
            else:
                continue
            kept_ids.add(cand_id)
            added_here += 1
        total_added += added_here
        result.extend(before)
        result.append(row)
        result.extend(after)
    return result


#: The escape character used by every `_catalog_ilike_escape`d clause's own
#: `ESCAPE '\'` — a literal backslash must be doubled FIRST (before `%`/`_`
#: are prefixed with one), or a caller-supplied backslash would itself start
#: escaping the following character.
_CATALOG_LIKE_ESCAPE = "\\"


def _catalog_ilike_escape(value: str) -> str:
    """Quote a value for embedding inside a DuckDB SQL string literal used in
    an ILIKE/LIKE clause. Three things need escaping, not one: a literal
    single quote (the standard SQL-string escape, doubled), and `%`/`_` —
    LIKE/ILIKE wildcards (any-substring / any-single-char) DuckDB otherwise
    honours even inside caller-supplied search text, so `llama_3` would also
    match `llama-3`/`llama33` and a bare `%` would match the whole pool,
    silently widening the substring match every caller of this function
    assumes. Every clause built from this escaped value MUST append
    `ESCAPE '\\'` (see `_CATALOG_LIKE_ESCAPE`) so DuckDB treats the inserted
    backslashes as the escape character rather than literal text."""
    value = value.replace("\\", "\\\\")
    value = value.replace("%", "\\%").replace("_", "\\_")
    return value.replace("'", "''")


#: Item 1 (D1278+): one entry per capability — `{capability: (key, rows)}`.
#: `rows` is the list of `_model_row` outputs for the WHOLE pool, already
#: past the D851 capability over-match guard, but before any query/publisher/
#: fit/quant/params filter, sort, or facet computation. A search that only
#: narrows or re-sorts that same slice (the overwhelming majority of repeat
#: searches in one pane — typing, changing a filter chip, paging) costs zero
#: `_model_row` calls once this is warm; only a genuinely new slice (a pool
#: rebuild, a hardware change, a newly downloaded model, a runner swap)
#: re-scores. Bounded to one entry per capability by construction: writing a
#: new `(key, rows)` for a capability simply replaces whatever was there.
#: Finding 6: a request only reaches `_scored_pool` after its `capability`
#: has already cleared `ai_tasks.tags_for_capability` (else a 400, before
#: any pool lookup) and `hub_catalog.pool_exists` — both gates limit
#: `capability` to the small, fixed set of capability strings the registry
#: declares (`TEXT_GENERATION`, `IMAGE_GENERATION`, etc.,
#: `fused_render/ai/registry.py`), never arbitrary caller-supplied text. So
#: this dict's TOTAL size is bounded by that same small, fixed count, not
#: by request volume or pool size; no separate eviction policy is needed on
#: top of the one-entry-per-capability replacement above.
_SCORED_POOL_CACHE: dict[str, tuple[tuple, list[dict]]] = {}
_SCORED_POOL_LOCK = threading.Lock()


def reset_scored_pool_cache() -> None:
    """Test hook — a fixture-driven pool rebuild/hardware swap must not leak
    a stale scored slice into the next test."""
    with _SCORED_POOL_LOCK:
        _SCORED_POOL_CACHE.clear()


def _hardware_fingerprint(hardware) -> tuple:
    """A value (not identity) fingerprint of `hw_detect.cached_hardware()`'s
    reading: two calls describing the same machine state must compare equal
    even if `hw_detect` happens to hand back a fresh `HardwareInfo` instance,
    and two describing DIFFERENT states (a GPU appearing, a bandwidth re-read)
    must compare unequal so the cache re-scores rather than serving a fit
    verdict computed against the wrong machine."""
    if hardware is None:
        return (None,)
    gpus = getattr(hardware, "gpus", None) or ()
    gpus_fp = tuple((getattr(g, "name", None), getattr(g, "vram_gb", None),
                      getattr(g, "unified_memory", None)) for g in gpus)
    return (getattr(hardware, "total_vram_gb", None),
            getattr(hardware, "bandwidth_gb_s", None), gpus_fp)


def _footprint_fingerprint(store: dict | None) -> tuple:
    """A value fingerprint of `footprints.load_store()`'s reading (findings
    2): two calls describing the same recorded footprints must compare
    equal, and a benchmark or a load that records/updates a peak-usage
    entry (changing what `fit.py`'s measured verdict would be for some row)
    must compare unequal so the cache re-scores rather than serving a fit
    verdict computed before that measurement landed. `observedAt` alone is
    enough to detect an add/update/evict — the store's own bound
    (`footprints.MAX_MODELS`) keeps this tuple small regardless."""
    if not isinstance(store, dict):
        return (None,)
    models = store.get("models")
    if not isinstance(models, dict):
        return (None,)
    # Sorted, not a bare tuple(models.items()): dict iteration order is not
    # guaranteed stable across two calls describing the same store, and this
    # value has to compare equal when that's all that differs. Sorting by
    # `key` alone is enough to make the order deterministic — `models` is a
    # dict, so keys are already unique and the second element never has to
    # break a tie.
    return tuple(sorted(
        (key, entry.get("observedAt") if isinstance(entry, dict) else None)
        for key, entry in models.items()))


def _scored_pool_cache_key(cfg, capability: str, hardware, dirs: dict[str, str],
                            footprint_store: dict | None) -> tuple:
    """Every fact that can change what `_model_row` would output for this
    capability's pool: which pool GENERATION, ROW SCHEMA VERSION, BUILD TIME
    and ROW COUNT it is (`hub_catalog.pool_entry`, one small JSON read — a
    rebuild or the daily delta bumps `generation`, a schema-version bump
    forces a rebuild anyway; `updated`/`rows` catch a delete-and-rebuild
    that lands on the SAME generation number, finding 4 — `delete_catalog`
    removes the manifest entirely, so the next `write_pool` starts counting
    generations from 1 again, and a stale in-memory cache entry left over
    from before the delete could otherwise read as still-valid if that
    earlier generation happened to be 1 too), which runner is
    ACTIVE for this capability right now AND the full set of runners
    `available_runners` would fall back to (finding 3 — installing a
    second runner for this capability changes the GGUF-picker fallback
    `_model_row` computes even while the active runner is unchanged), this
    machine's HARDWARE reading (fit verdicts), the FOOTPRINT STORE's own
    reading (finding 2 — a benchmark/load can change a measured fit verdict
    with no other fact here moving), and which repos are ALREADY ON DISK
    (`_local_state`'s onDisk bonus) — plus `cfg.dir` itself, since two
    catalogs living in different homes (two dev servers, or two test
    fixtures in the same process) must never be mistaken for the same
    cache slot even if every other fact matches."""
    entry = hub_catalog.pool_entry(cfg, capability) or {}
    runner = for_capability(capability)
    runner_code = runner.code if runner is not None else None
    runner_codes = tuple(r.code for r in available_runners(capability))
    return (cfg.dir, capability, entry.get("generation"), entry.get("schemaVersion"),
            entry.get("updated"), entry.get("rows"), runner_code, runner_codes,
            _hardware_fingerprint(hardware), _footprint_fingerprint(footprint_store),
            frozenset(dirs.items()))


def _refresh_row_local_state(row: dict, cache_dir: str, dirs: dict[str, str]) -> dict:
    """A SHALLOW COPY of `row` with `local` recomputed from the CURRENT
    `dirs`/on-disk contents (finding 1), never the cached copy sitting under
    it. `_local_state` is a no-op-cheap dict build for a repo not on disk at
    all (`dirname is None`, `_cached_dirs()`'s own docstring: "no stat, no
    walk"), so re-running it for every row on every call — cache hit or
    miss — is affordable and closes the gap `_scored_pool_cache_key`'s
    `frozenset(dirs.items())` leaves open: that key only changes when a
    repo's cache DIRECTORY appears/disappears, never when a fetch already
    in progress for a directory that already exists finishes (`partial` ->
    `downloaded`), so without this refresh a warm cache could keep serving
    a stale `local.state` across that whole transition.

    Returning a COPY (finding 5) also means the caller's later in-place
    writes (`_catalog_search`'s own `row["matchScore"]`/`matchBreakdown`
    assignments, outside this function's lock) land on a dict private to
    this one request/response, never on the shared object another
    concurrent request's cache hit just returned a reference to."""
    row_id = row.get("id")
    dirname = dirs.get(row_id) if isinstance(row_id, str) else None
    new_row = dict(row)
    new_row["local"] = _local_state(cache_dir, dirname)
    return new_row


def _scored_pool(cfg, capability_filter: str, cache_dir: str, dirs: dict[str, str],
                  footprint_store: dict | None, hardware) -> list[dict]:
    """Item 1 (SPEC docs/HUB_CATALOG_SPEC.md, this file's own follow-up):
    every row of `capability_filter`'s pool run through `_model_row` and the
    D851 capability guard — cached in-process, keyed by
    `_scored_pool_cache_key`, so a warm cache costs one dict lookup instead of
    however many thousand `_model_row` calls the pool holds. Every row
    returned — cache hit or miss — is refreshed and copied by
    `_refresh_row_local_state` (findings 1+5): callers never see a stale
    on-disk state, and never share a mutable dict with another concurrent
    request or with what is sitting in `_SCORED_POOL_CACHE` itself."""
    key = _scored_pool_cache_key(cfg, capability_filter, hardware, dirs, footprint_store)
    with _SCORED_POOL_LOCK:
        hit = _SCORED_POOL_CACHE.get(capability_filter)
        if hit is not None and hit[0] == key:
            return [_refresh_row_local_state(row, cache_dir, dirs) for row in hit[1]]

    raw_rows = hub_catalog.query_pool(cfg, capability_filter)
    # Finding 7: one memoized dict for the whole pool build, not one
    # `available_runners()` call per row — see `_model_row`'s own docstring
    # for the cost this avoids.
    runner_codes_cache: dict[str, tuple[str, ...]] = {}
    models = [row
              for row in (_model_row(r, cache_dir, dirs, footprint_store, hardware,
                                      runner_codes_cache)
                          for r in raw_rows if isinstance(r, dict))
              if row is not None]
    # D851's over-match guard: the pool was built from a `filter=<tag>`
    # request too, which matches ANY tag in a repo's list, not only its
    # classified `pipeline_tag`.
    models = [row for row in models if row.get("capability") == capability_filter]

    with _SCORED_POOL_LOCK:
        _SCORED_POOL_CACHE[capability_filter] = (key, models)
    return [_refresh_row_local_state(row, cache_dir, dirs) for row in models]


def _catalog_search(capability_filter: str, query: str, publisher: str | None,
                     count: int, sort: str, fit_level: str, quant_filter: str,
                     params_band: str, task_filter: str) -> dict:
    """The whole-pool search path (SPEC docs/HUB_CATALOG_SPEC.md, item 3):
    every row of `capability_filter`'s on-device pool, run through the exact
    same `_model_row` drop rules and D780 scoring the live path uses, then the
    same post-join filters/sort/facets/pull-in/pagination — but over the
    WHOLE pool rather than one overfetched Hub page, and with zero Hub
    requests. No `_MAX_FETCH`/`_OVERFETCH`, no 90s `_cache`: the pool query
    itself is the only "fetch", and it is cheap enough (a local DuckDB scan)
    that recomputing it every request is simpler than caching a second thing
    that would need its own invalidation story once the daily delta lands.
    """
    cfg = hub_catalog.load_config()
    cache_dir = hub_cache_dir()
    dirs = _cached_dirs()
    footprint_store = footprints.load_store()
    hardware = hw_detect.cached_hardware()

    # Item 1: the whole pool, scored once and cached — a repeat search in
    # this capability (typing, a filter chip, paging) costs zero `_model_row`
    # calls once this is warm. Item 2: text/publisher narrowing is a plain
    # Python substring/prefix test over that cached, already-scored slice
    # rather than a fresh DuckDB `ILIKE` query — cheaper on a warm cache (no
    # query at all) and just as safe against `%`/`_` wildcard injection,
    # since `str.__contains__`/`str.startswith` have no LIKE-style wildcard
    # semantics to escape against in the first place (see
    # `_catalog_ilike_escape`'s own docstring for the SQL-side hazard this
    # sidesteps entirely; that helper has no caller left in this module —
    # it is retained, with its own direct unit test, as the escaping
    # primitive a future SQL-side ILIKE/LIKE clause here would need).
    scored_pool = _scored_pool(cfg, capability_filter, cache_dir, dirs, footprint_store, hardware)

    def _id_contains(row: dict, needle: str) -> bool:
        return needle.lower() in (row.get("id") or "").lower()

    def _id_under_publisher(row: dict, pub: str) -> bool:
        return (row.get("id") or "").lower().startswith(pub.lower() + "/")

    models = scored_pool
    if query:
        models = [row for row in models if _id_contains(row, query)]
    if publisher:
        models = [row for row in models if _id_under_publisher(row, publisher)]

    # D853's live-path behaviour, mirrored here: the publisher facet must be
    # computed over the slice WITHOUT the publisher filter (all other filters
    # still applied) or picking a publisher collapses the dropdown to just
    # that one entry with no way back to "any". Filtering the same cached
    # `scored_pool` a second way costs nothing extra to score — no
    # `_model_row` call either branch below.
    if publisher:
        facet_models = ([row for row in scored_pool if _id_contains(row, query)]
                         if query else list(scored_pool))
    else:
        facet_models = models

    facets = _facets(facet_models)
    _pin_publisher_facets(facets, facet_models, capability_filter, hardware)

    ram_gb = fit.machine_ram_gb()
    # D1245: one `available_budget_bytes` reading per REQUEST (not per row —
    # it is the same machine for every row `_score_breakdown` explains), the
    # same `hardware` reading already threaded through `_model_row` above
    # rather than a second `hw_detect.cached_hardware()` call.
    pool_bytes = fit.available_budget_bytes(hardware=hardware)
    pool_gb = pool_bytes / fit.GB_BYTES if pool_bytes else None
    raw_scores: dict[int, float] = {}
    engine_formats = _engine_formats_for(models)
    for row in models:
        engine_format = engine_formats.get(row.get("capability"))
        raw_score = _composite_raw_score(row, ram_gb, engine_format)
        raw_scores[id(row)] = raw_score
        row["matchScore"] = round(min(100.0, max(0.0, raw_score)), 1)
        row["matchBreakdown"] = _score_breakdown(row, ram_gb, pool_gb=pool_gb,
                                                 engine_format=engine_format)

    sort_field, direction = _SORTS[sort] if sort in _SORTS else _SORTS["downloads"]
    if sort == _BEST_SORT:
        # D1268: tier first (easy/tight/unknown/no), composite score only the
        # tie-break WITHIN a tier — see `_fit_tier`'s own doc for why a
        # tight-fit row could otherwise interleave between two easy ones.
        models.sort(key=lambda row: (_fit_tier(row), -raw_scores.get(id(row), 0.0)))
    elif sort == _FIT_SORT:
        models.sort(key=lambda row: (row.get("fit") or {}).get("score", -1.0),
                    reverse=True)
    else:
        models.sort(key=lambda row: (row.get(sort_field) is not None,
                                     row.get(sort_field) if row.get(sort_field) is not None else 0),
                    reverse=(direction == -1))

    if fit_level != "any":
        allowed = {"easy"} if fit_level == "easy" else {"easy", "tight"}
        models = [
            row for row in models
            if (row.get("fit") or {}).get("verdict") in allowed
            or (row.get("fit") or {}).get("verdict") is None
        ]
    if quant_filter:
        models = [row for row in models if (row.get("quant") or "").upper() == quant_filter]
    if params_band != "any":
        models = [row for row in models if _params_band(row.get("params")) == params_band]

    # `includeUnfit` is unconditionally True today (see the live path's own
    # comment) — the unfit-hide-by-default block never runs there either, so
    # `hiddenUnfit` is always 0 on both paths.
    hidden_unfit = 0

    if sort == _BEST_SORT:
        # D1268: re-sort after `_pull_in_family_members` the same tier-first
        # way as the initial sort above — a pulled-in family member must not
        # re-flatten the tier ordering back to score-only.
        def _rank_key_best(row: dict) -> tuple[bool, int, float]:
            # Use the SAME unclamped raw_scores the initial sort above
            # used, not the clamped/rounded matchScore stored on the row —
            # two rows that both clamp to 100 but differ before clamping
            # would otherwise swap order after _pull_in_family_members.
            value = raw_scores.get(id(row))
            return (value is not None, -_fit_tier(row), value if value is not None else 0.0)
        _rank_key = _rank_key_best
        rank_reverse = True
    elif sort == _FIT_SORT:
        def _rank_key_fit(row: dict) -> tuple[bool, float]:
            value = row.get("matchScore")
            return (value is not None, value if value is not None else 0.0)
        _rank_key = _rank_key_fit
        rank_reverse = True
    else:
        def _rank_key_default(row: dict) -> tuple[bool, object]:
            value = row.get(sort_field)
            return (value is not None, value if value is not None else 0)
        _rank_key = _rank_key_default
        rank_reverse = direction == -1

    models = _pull_in_family_members(models[:count], models[count:])
    models.sort(key=_rank_key, reverse=rank_reverse)
    return {
        "models": models,
        "query": {"q": query, "task": task_filter, "capability": capability_filter,
                  "sort": sort, "limit": count},
        "endpoint": hub_endpoint(),
        "authenticated": bool(_token()),
        "hiddenUnfit": hidden_unfit,
        "facets": facets,
        # SPEC item 2: the pool backing THIS response is already built and
        # being served from, so the pane never shows the "still building"
        # banner over rows that already came from the finished pool.
        "poolState": "ready",
    }


@router.post("/api/ai-models/hub/search")
def api_hub_search(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """Hub models matching a query, each told apart from the local cache.

    **A POST, and guarded, even though it reads nothing on this machine.** Every
    other read in the app is an unguarded GET (WF-5), because D36's protection
    is the browser's: a foreign page can fire the request but cannot read the
    reply. That argument covers the RESPONSE and says nothing about the REQUEST,
    and this is the one read that leaves the machine — it makes an outbound call
    to the Hub carrying the user's token. A blind cross-origin GET could
    therefore spend someone's credential and their rate limit without ever
    seeing an answer.

    So the shape follows the rule rather than the rule acquiring an exception:
    a request with an outward effect is a POST, and POSTs carry `X-Fused` (D36).
    `hub/tasks` stays a GET beside it — it is a static glossary and touches
    nothing. Still NOT authentication (D3 stands); it only forces a preflight
    that a cross-origin caller cannot satisfy.

    Sync `def` on purpose: it makes one bounded outbound request and one cache
    walk, so FastAPI runs it in the threadpool rather than parking the event
    loop behind someone else's network.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    # Lazy start of the Hub refresh threads (no boot hook): idempotent.
    from fused_render.ai import supervisor as _supervisor

    _supervisor.start_hub_refreshers()
    q, task = body.get("q"), body.get("task")
    # D843: `capability` is the search screen's own scope now that the left
    # pane, not this screen's own (now-removed) Task menu, picks the job — a
    # capability key (`ai/registry.py`'s constants), never a Hub tag. `task`
    # stays accepted for whatever still sends a single tag (an old saved URL,
    # `tests/test_hub_models.py`'s existing pins) and wins ties with
    # `capability` never arising in practice (the frontend sends exactly one).
    capability = body.get("capability")
    # D780: the composite match score, not raw downloads, is the default —
    # see that decision for why downloads-first rewards age and CI traffic
    # over usefulness. `downloads` stays a fully explicit choice, unchanged.
    sort = body.get("sort") or _BEST_SORT
    limit = body.get("limit")
    query = (q or "").strip()[:120] if isinstance(q, str) else ""
    task_filter = (task or "").strip()[:60] if isinstance(task, str) else ""
    capability_filter = (capability or "").strip()[:60] if isinstance(capability, str) else ""
    # Item 7 (fix round 5): the "Show models that will not fit" toggle is
    # gone from the frontend — every row is always shown now (the per-row
    # red "Will not fit" line, untouched by this change, is the only warning
    # left). `includeUnfit` is still accepted on the wire (an old saved page,
    # or a stale client) but is ignored: this always behaves as if it were
    # true, never dropping a `verdict: "no"` row.
    include_unfit = True
    # Part 3's three explicit filters. All server-side, and for the SAME
    # reason `includeUnfit` already is (see the `fetch` comment below): each
    # one only removes rows AFTER the Hub's own answer, so filtering them
    # client-side over an already-truncated page would under-fill it exactly
    # the way the unfit drop used to before that bug was fixed.
    fit_level = (body.get("fitLevel") or "any").strip() if isinstance(body.get("fitLevel"), str) else "any"
    # Capped like `q`/`task` above (code review F6) — a real quant token
    # (`Q4_K_M`, `4-bit`, a dtype name) is short, so an uncapped string here
    # was never functional, only an unbounded value nothing else in this
    # section had.
    quant_filter = (body.get("quant") or "").strip().upper()[:40] if isinstance(body.get("quant"), str) else ""
    params_band = (body.get("paramsBand") or "any").strip() if isinstance(body.get("paramsBand"), str) else "any"
    # Publisher/org is the one exception: `author` is a real Hub query
    # parameter (verified against `huggingface_hub.HfApi.list_models`'s own
    # `params["author"] = author`), so this narrows the WIRE request itself
    # rather than the join — the Hub does the filtering, before this route's
    # own overfetch multiplier even applies. Capped (code review F6): unlike
    # `q`/`task`/`file`, this had no length limit at all before this fix, and
    # it is the one of these four that goes straight onto the OUTBOUND Hub
    # URL as `params["author"]` — a hand-written megabyte-long value became a
    # megabyte-long URL this server would actually go and fetch, and would
    # sit in the cache key forever within the TTL. No real Hub org name
    # approaches `_MAX_ID_LEN`, the same cap `file`/a repo id already use.
    publisher = body.get("publisher")
    publisher = publisher.strip()[:_MAX_ID_LEN] if isinstance(publisher, str) and publisher.strip() else None
    if sort not in _SORTS and sort not in (_FIT_SORT, _BEST_SORT):
        return _error(f"unknown sort {sort!r}", status=400)
    if fit_level not in _FIT_LEVELS:
        return _error(f"unknown fitLevel {fit_level!r}", status=400)
    if params_band not in _PARAMS_BANDS:
        return _error(f"unknown paramsBand {params_band!r}", status=400)
    # A task nothing here can run is refused rather than searched for. The menu
    # only offers supported tags, so reaching this is either a stale page or a
    # hand-written request — and answering it with an empty grid would look
    # like "the Hub has no summarization models" rather than "this app does not
    # run them".
    if task_filter and task_filter not in supported_tags():
        return _error(f"nothing here runs {task_filter!r}", status=400)
    # D843: a capability that resolves to no tags (a typo, or a capability
    # nothing here serves) gets the identical 400 an unsupported `task`
    # already does — `tags_for_capability` is total (empty tuple for
    # anything it does not recognise), so this is the one place that has to
    # turn "no tags" into an error rather than a silent zero-result search.
    capability_tags: tuple[str, ...] = ()
    if capability_filter and not task_filter:
        capability_tags = ai_tasks.tags_for_capability(capability_filter)
        if not capability_tags:
            return _error(f"nothing here runs {capability_filter!r}", status=400)
    try:
        count = 24 if limit is None else max(1, min(int(limit), _MAX_LIMIT))
    except (TypeError, ValueError):
        return _error("limit must be a number", status=400)

    # SPEC docs/HUB_CATALOG_SPEC.md item 3: a BUILT on-device pool for this
    # capability serves the whole request locally, zero Hub calls, ranked
    # over the whole pool rather than one overfetched page. Only reachable
    # via `capability` (the pool is keyed by capability, not by a bare Hub
    # tag) — a request that only sends the legacy `task` param always takes
    # the live path below.
    if capability_filter and hub_catalog.pool_exists(hub_catalog.load_config(), capability_filter):
        # C3 follow-up: `ensure_build_started` is a no-op unless the pool is
        # missing, blocked, or `_formats_are_stale` (D1258) says this
        # machine can now serve a wider format set than the built pool
        # covers — the catalog gate above returning early on `pool_exists`
        # meant a stale-but-existing pool never reached this call, so a
        # second runner installed after the pool was built stayed invisible
        # forever. The stale pool still serves THIS request; the wider
        # rebuild (if one starts) lands for the next one.
        hub_catalog_builder.ensure_build_started(capability_filter)
        return _catalog_search(capability_filter, query, publisher, count, sort,
                                fit_level, quant_filter, params_band, task_filter)
    pool_state = "none"
    pool_pages_done: int | None = None
    if capability_filter:
        # Non-blocking: kicks off a background build if none is running,
        # blocked on a 429 backoff, or already built. The pane stays on the
        # live path below for this and every request until the build lands.
        hub_catalog_builder.ensure_build_started(capability_filter)
        status = hub_catalog_builder.build_status(capability_filter)
        pool_state = status["state"]
        pool_pages_done = status["pagesDone"]

    # "fit" is not a Hub field: the candidate set the Hub is asked for is the
    # same honest default `size` uses on the frontend — most-downloaded — and
    # this route reorders it below, over `fit.verdict`'s own score, once every
    # row's fit is known.
    sort_field, direction = _SORTS[sort] if sort in _SORTS else _SORTS["downloads"]
    # With a task filter AND `includeUnfit`, the Hub already returns only rows
    # we keep and nothing here drops any more of them, so asking for `count`
    # is asking for what will be shown. In every OTHER case something between
    # here and the reply can still throw rows away: WITHOUT a task filter, the
    # supported-tag pass runs here and throws most of a page away (a search
    # for "small" sorted by downloads is mostly embedding models); and by
    # DEFAULT (`includeUnfit` false) the verdict:"no" drop below removes rows
    # a task filter alone cannot see coming (fit is a fact about this
    # machine, not about the pipeline tag). Either reason over-fetches, or
    # the reply truncates to fewer than `count` rows with headroom left
    # unused on the Hub's own answer.
    #
    # Part 3's fitLevel/quant/paramsBand filters widen the same problem: each
    # one runs in this same post-join, pre-truncation section (below) and can
    # throw away MORE of the candidate set than the unfit drop alone would —
    # a `quant=Q4_K_M` filter over a page of mostly-BF16 results, say. Any of
    # them being active forces the full overfetch multiplier, the same as an
    # unfiltered query already gets by default.
    # D851: a `capability_filter` also throws away rows now (the per-row
    # capability check just above), so it forces the same full overfetch the
    # other three explicit filters already get — otherwise a page under a
    # capability scope would under-fill exactly like the unfit drop used to.
    extra_filters_active = (fit_level != "any" or bool(quant_filter)
                             or params_band != "any" or bool(capability_filter))
    single_tag_task = task_filter or (capability_tags[0] if len(capability_tags) == 1 else "")
    fetch = (count if single_tag_task and include_unfit and not extra_filters_active
             else min(count * _OVERFETCH, _MAX_FETCH))
    base_params: dict[str, object] = {
        "sort": sort_field,
        "direction": direction,
        "limit": fetch,
        "expand[]": list(_EXPAND),
    }
    if query:
        base_params["search"] = query
    if publisher:
        base_params["author"] = publisher
    # (D412) When a task filter is set AND the runner actually serving that
    # capability HERE declares a format tag (`Runner.hub_filter_tags`), the
    # Hub is asked to AND it onto the pipeline-tag filter already sent —
    # confirmed live that multiple `filter=` values are ANDed, and the Hub
    # request already uses `urlencode(..., doseq=True)` below, so a list
    # value here is not a new parameter shape. Without a task filter there is
    # no single capability to resolve a runner for (a bare keyword search
    # spans every supported tag at once), so this narrowing is skipped and
    # `_model_row`'s own per-row check is the only gate — the same
    # two-layer shape the pipeline-tag filter itself already has.
    #
    # D843: `capability_tags` widens this from "one tag" to "one tag per
    # request, merged" — the Hub's own `filter=` params are ANDed together
    # (confirmed live, see above), so there is no single request that asks
    # for "feature-extraction OR sentence-similarity OR
    # zero-shot-image-classification". Embeddings is the one capability more
    # than one tag reaches (`ai_tasks.tags_for_capability`'s docstring), so
    # this is one `_fetch` call per tag, merged and de-duped by repo id
    # below — the simplest shape that keeps a single Hub request's
    # AND-semantics intact for every other capability, which still resolves
    # to exactly one tag and takes the old one-request path.
    query_tags: tuple[str, ...] = capability_tags if capability_tags else ((task_filter,) if task_filter else ())
    filter_capability = (
        capability_filter if capability_tags
        else (ai_tasks.capability_for_tag(task_filter) if task_filter else None)
    )
    filter_runner = for_capability(filter_capability) if filter_capability else None
    extra_tags: tuple[str, ...] = filter_runner.hub_filter_tags if filter_runner is not None else ()

    # `extra_tags` is part of the cache key because it is part of the
    # ANSWER: a preference switched live (CT-5, no restart needed) changes
    # which runner serves the capability and therefore what this narrows to,
    # so the SAME query/task/sort/count must not be served from a cache
    # entry built under a different engine choice. `fetch` is in the key for
    # the same reason: it is exactly how many raw rows the cached payload
    # holds, and `include_unfit` (the only other thing `fetch` depends on
    # besides `task_filter`, already in the key) can flip within the TTL —
    # toggling it off after an on request must not hand back the smaller
    # `count`-sized payload the "on" request fetched, or the verdict:"no"
    # drop below runs with no headroom left to backfill from.
    # `publisher` joins the key for the identical `extra_tags` reason: it
    # changes the WIRE request (`params["author"]`), so two different values
    # are genuinely two different Hub answers. `fit_level`/`quant_filter`/
    # `params_band` do NOT need to — they never reach the Hub, they run fresh
    # every request in the post-join section below exactly like
    # `include_unfit` already does, and their only effect on what gets FETCHED
    # is already captured by `fetch`'s own value, which is already here.
    # `query_tags` (D843) replaces `task_filter` in the key for the same
    # reason as `extra_tags`: it is the actual set of tags fetched, and two
    # different capabilities that happened to share a `task_filter` string
    # can never occur, but a capability resolving to different tags across a
    # runner change must not share a cache entry with the old tag set.
    key = (hub_endpoint(), query, query_tags, sort, count, bool(_token()),
           extra_tags, fetch, publisher)
    payload = _cached(key)
    if payload is None:
        rows, error = _fetch_query_tags(base_params, query_tags, extra_tags,
                                        sort_field, direction)
        if not rows and error:
            return {"models": [], "error": error, **_hf_fix(error), "query": {
                "q": query, "task": task_filter, "sort": sort, "limit": count}}
        payload = {"raw": rows}
        _store(key, payload)

    # The JOIN is deliberately outside the cache: the Hub's answer is stable for
    # the TTL, but what is on this disk changes the moment someone deletes a
    # model, and a stale "downloaded" badge would send them to a folder that is
    # no longer there. It can afford to run every time because it is scoped to
    # the rows being returned — one scandir of the cache root, then a measure of
    # only the handful of repos that turned out to be present.
    cache_dir = hub_cache_dir()
    dirs = _cached_dirs()
    # Read ONCE per request, exactly like `ai_runtime.py:906-923` — both are a
    # `storage.read_json` open plus a parse (`hw_detect.cached_hardware()` also
    # re-checks machine identity), and this join answers as many rows as the
    # Hub sent back before truncation. `_model_row` threads both straight
    # through to `fit.verdict`/`speed.estimate_tok_s` rather than letting
    # either call resolve its own reading per row. `hw_detect.cached_
    # hardware()` kicks the background refresh thread awake itself on a
    # cache miss, so a lean process (which skips `server/app.py`'s
    # `@on_startup` hook) still gets it started by this very read.
    footprint_store = footprints.load_store()
    hardware = hw_detect.cached_hardware()
    # `_model_row` is also the supported-tag filter (see its docstring): a row
    # this app could not download and run comes back None and never reaches the
    # page. Both the "cannot run here" drop below and the fit reorder run
    # BEFORE truncation, so `limit` keeps meaning "rows you will be shown"
    # rather than "rows the Hub was asked for".
    # Finding 7: memoized per this request's whole batch (main rows plus the
    # facet/publisher-unpinned rows below), not one `available_runners()`
    # call per row.
    runner_codes_cache: dict[str, tuple[str, ...]] = {}
    models = [row
              for row in (_model_row(r, cache_dir, dirs, footprint_store, hardware,
                                      runner_codes_cache)
                          for r in payload["raw"] if isinstance(r, dict))
              if row is not None]

    # D851 (fix round 6, item 1): the Hub's own `filter=<tag>` matches ANY tag
    # in a repo's tag list, not only its `pipeline_tag` — a repo classified as
    # text-generation or image-text-to-image that merely CARRIES
    # `feature-extraction` among its other tags still comes back from a
    # `filter=feature-extraction` request. `_model_row`'s classified
    # `capability` (the same ground truth the Local tab's own Load button
    # reads) is authoritative, so a mismatch here means the Hub's tag match
    # over-matched — drop it BEFORE count/limit truncation (`extra_filters_active`
    # above already forces the full overfetch multiplier whenever
    # `capability_filter` is set, so a filtered page still fills). The legacy
    # `task` path is untouched: `task` names one Hub tag directly and never
    # goes through this extra check.
    if capability_filter:
        models = [row for row in models if row.get("capability") == capability_filter]

    # D853 (fix round 6, item 5): publisher/quant option lists for the two
    # new dropdown menus, computed over this same row set BEFORE the
    # quant/fitLevel/paramsBand filters below narrow it further — narrowing
    # first would make picking a quant collapse the menu to just that one
    # value, with no way back to "any" without reloading. `publisher`
    # narrows differently: it already went out on the WIRE (`base_params
    # ["author"]`), so `models` here is already scoped to one publisher
    # whenever one is picked — the SAME collapse problem, one step earlier.
    # Rather than re-fetch the whole candidate set unscoped (a second full
    # multi-tag fetch, cache-shared with the un-pinned key), the publisher
    # narrowing is undone by a second `_fetch_query_tags` call with `author`
    # dropped, cached under a `publisher=None` key so an unpinned search for
    # the same query/tags/sort reuses it directly instead of paying twice.
    if publisher:
        facet_key = (hub_endpoint(), query, query_tags, sort, count, bool(_token()),
                     extra_tags, fetch, None)
        facet_payload = _cached(facet_key)
        if facet_payload is None:
            facet_params = dict(base_params)
            facet_params.pop("author", None)
            facet_rows, facet_error = _fetch_query_tags(
                facet_params, query_tags, extra_tags, sort_field, direction)
            facet_payload = {"raw": [] if facet_error and not facet_rows else facet_rows}
            _store(facet_key, facet_payload)
        facet_models = [row
                        for row in (_model_row(r, cache_dir, dirs, footprint_store, hardware,
                                                runner_codes_cache)
                                    for r in facet_payload["raw"] if isinstance(r, dict))
                        if row is not None]
        if capability_filter:
            facet_models = [row for row in facet_models
                             if row.get("capability") == capability_filter]
    else:
        facet_models = models
    facets = _facets(facet_models)
    _pin_publisher_facets(facets, facet_models, capability_filter, hardware)

    # D780: every row gets a `matchScore` regardless of which sort was asked
    # for — the merged Fit+Score cell renders it on every row, not only when
    # ranking by it. Computed once per request off a single `machine_ram_gb()`
    # reading (already `lru_cache`d, like `fit.verdict`'s own per-row reads
    # of the same value), never per-row.
    #
    # `raw_scores` (fix for code review finding 8) keeps the UNCLAMPED blend
    # beside the displayed, clamped `matchScore` — keyed by `id(row)` rather
    # than written onto the row itself, so it never reaches the JSON reply
    # (an internal sort key, not a wire field). See `_composite_raw_score`'s
    # own docstring for why sorting on the clamped number ties a real slice
    # of a GPU-less machine's tail at exactly 0.0.
    ram_gb = fit.machine_ram_gb()
    pool_bytes = fit.available_budget_bytes(hardware=hardware)
    pool_gb = pool_bytes / fit.GB_BYTES if pool_bytes else None
    raw_scores: dict[int, float] = {}
    engine_formats = _engine_formats_for(models)
    for row in models:
        engine_format = engine_formats.get(row.get("capability"))
        raw_score = _composite_raw_score(row, ram_gb, engine_format)
        raw_scores[id(row)] = raw_score
        row["matchScore"] = round(min(100.0, max(0.0, raw_score)), 1)
        row["matchBreakdown"] = _score_breakdown(row, ram_gb, pool_gb=pool_gb,
                                                 engine_format=engine_format)

    if sort == _BEST_SORT:
        # D1268: tier first (easy/tight/unknown/no) — see `_fit_tier`'s own
        # doc — then descending composite score, on the UNCLAMPED figure
        # (finding 8), as the tie-break WITHIN a tier. `sort` is Python's own
        # stable sort, so ties within a tier keep the Hub's own
        # most-downloaded order as the further tie-break, same guarantee
        # `_FIT_SORT` documents below.
        models.sort(key=lambda row: (_fit_tier(row), -raw_scores.get(id(row), 0.0)))
    elif sort == _FIT_SORT:
        # Descending score, nulls (nothing to judge) sorted last — `sort` is
        # Python's own stable sort, so ties (including every null-fit row
        # among themselves) keep the Hub's own most-downloaded ordering as
        # the tie-break, the same guarantee `bySizeAscending` documents for
        # the frontend's own page-side sort. Sorted BEFORE the unfit drop
        # below so the "would have been shown" window it counts against, and
        # the page actually returned, agree on one order.
        models.sort(key=lambda row: (row.get("fit") or {}).get("score", -1.0),
                    reverse=True)

    # Part 3's three explicit filters — run BEFORE the unfit-hide-by-default
    # block below, so a reader who has already narrowed to (say) "easy fits
    # under 4B" sees `hiddenUnfit` counted against THAT window, not the wider
    # one they asked to leave behind. A row with nothing to judge a filter
    # against (no fit, no quant, no params) is dropped rather than kept: these
    # are the reader's own explicit ask, unlike the unfit-by-default hide
    # below, which carries the on-disk exemption because IT is a default
    # nobody asked for.
    if fit_level != "any":
        allowed = {"easy"} if fit_level == "easy" else {"easy", "tight"}
        # D806: a row with NO verdict (`fit` missing, or present with
        # `verdict: None` — the Hub never said how big the file is, so
        # `fit.verdict` had nothing to judge) now PASSES this filter instead
        # of being dropped. Before this fix an unknown-fit row read
        # identically to a `verdict: "no"` row here — both failed `in
        # allowed` — so "Easy fit only" silently hid every unmeasured repo
        # alongside the ones that actually would not fit, with no count and
        # no way to ask for them back (the unfit-hidden counter below only
        # ever watched `verdict == "no"`). Unknown is not a claim that the
        # model will not fit; it is the absence of a claim, and the two-pane
        # search screen renders it with its own `?` glyph specifically so a
        # reader can tell "measured, and it's bad" from "not measured yet"
        # apart — a filter that conflated them upstream would make that
        # on-screen distinction a lie about what was even offered.
        models = [
            row for row in models
            if (row.get("fit") or {}).get("verdict") in allowed
            or (row.get("fit") or {}).get("verdict") is None
        ]
    if quant_filter:
        models = [row for row in models if (row.get("quant") or "").upper() == quant_filter]
    if params_band != "any":
        models = [row for row in models if _params_band(row.get("params")) == params_band]

    def _on_disk(row: dict) -> bool:
        return (row.get("local") or {}).get("state", "none") != "none"

    # A `verdict: "no"` row is a fact about THIS MACHINE's memory, not about
    # how popular or well-classified the model is — dropped by default so a
    # search does not fill a page with models nothing here could hold, but
    # never silently: `hiddenUnfit` says how many, and `includeUnfit` asks for
    # them back. A row already on this disk — downloaded, or a fetch still in
    # flight — is NEVER dropped by this filter regardless of verdict: this
    # search's local join exists so someone can find a model they already
    # have (HubResults.tsx's own header comment), and a 70B repo pulled
    # months ago must still turn up when its name is searched, verdict or no.
    if include_unfit:
        hidden_unfit = 0
    else:
        # Counted only against the WINDOW this page would have shown absent
        # any hiding (`models[:count]`, in the order fixed above), not the
        # whole overfetched candidate set behind it. A search can fetch up to
        # `_OVERFETCH`x a page's worth just to backfill after this drop, and
        # counting hidden rows across that entire buffer reports a number far
        # bigger than un-hiding could ever add back to THIS page — 96 rows
        # fetched behind a 24-row page reading "71 hidden" when un-hiding only
        # ever adds a handful. This is therefore a floor on the true count
        # across the query, not an exact total: rows past the window are
        # never inspected.
        window = models[:count]
        hidden_unfit = sum(
            1 for row in window
            if (row.get("fit") or {}).get("verdict") == "no" and not _on_disk(row))
        models = [row for row in models
                  if (row.get("fit") or {}).get("verdict") != "no" or _on_disk(row)]

    # `limit` means "this many MODELS", not "this many rows the Hub sent" —
    # see `_pull_in_family_members`'s own docstring for the full reasoning.
    # Reordering the response over rows already fetched, so this costs
    # nothing beyond the loop itself: no second Hub call, no extra join.
    #
    # `_pull_in_family_members` decides membership only, never placement
    # (D859) — so the union it returns is re-sorted here by the identical key
    # `models` was already ranked on before truncation, the same
    # `(value is not None, value)`-with-nulls-last convention `_sort_key`
    # uses for a Hub sort. `HubSearchScreen.tsx` draws every row flat in
    # payload order with no family grouping, so this is the only ordering
    # rule left that the page actually honours.
    if sort == _BEST_SORT:
        # D1268: re-sort after `_pull_in_family_members` the same tier-first
        # way as the initial sort above — a pulled-in family member must not
        # re-flatten the tier ordering back to score-only.
        def _rank_key_best(row: dict) -> tuple[bool, int, float]:
            # Use the SAME unclamped raw_scores the initial sort above
            # used, not the clamped/rounded matchScore stored on the row —
            # two rows that both clamp to 100 but differ before clamping
            # would otherwise swap order after _pull_in_family_members.
            value = raw_scores.get(id(row))
            return (value is not None, -_fit_tier(row), value if value is not None else 0.0)
        _rank_key = _rank_key_best
        rank_reverse = True
    elif sort == _FIT_SORT:
        def _rank_key_fit(row: dict) -> tuple[bool, float]:
            value = row.get("matchScore")
            return (value is not None, value if value is not None else 0.0)
        _rank_key = _rank_key_fit
        rank_reverse = True
    else:
        def _rank_key_default(row: dict) -> tuple[bool, object]:
            value = row.get(sort_field)
            return (value is not None, value if value is not None else 0)
        _rank_key = _rank_key_default
        rank_reverse = direction == -1

    models = _pull_in_family_members(models[:count], models[count:])
    models.sort(key=_rank_key, reverse=rank_reverse)
    response = {
        "models": models,
        "query": {"q": query, "task": task_filter, "capability": capability_filter,
                  "sort": sort, "limit": count},
        "endpoint": hub_endpoint(),
        "authenticated": bool(_token()),
        "hiddenUnfit": hidden_unfit,
        "facets": facets,
        # SPEC item 2: "none" when there is no capability filter (no pool is
        # ever built for a bare `task` search) or nothing has started yet;
        # "building"/"blocked" mirror `hub_catalog_builder.build_status`.
        "poolState": pool_state,
    }
    if pool_state == "building":
        response["poolPagesDone"] = pool_pages_done
    return response


@router.post("/api/ai-models/hub/size")
def api_hub_size(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """One repo's size on the Hub, for a card the dtype map could not measure
    — the repo's TOTAL by default, or one named FILE's own bytes when the
    caller already knows which single file a row would download.

    **Guarded POST for exactly the reason search is** — see `api_hub_search`:
    the cost of this request is in the REQUEST, not the reply, because it leaves
    the machine carrying the user's Hub token. Nothing about it being a "read"
    changes that, so it takes the same shape rather than the rule acquiring a
    second exception.

    **One repo per call, and the page asks lazily.** The Hub only expands
    `usedStorage` (or, for a named `file`, per-file sizes via `blobs=true`) on
    the per-repo detail endpoint, so a page of two dozen results is two dozen
    round trips — which is why this is not folded into search and why the
    frontend calls it only for a row with no estimate whose card has actually
    scrolled into view (see the module docstring).

    **`usedStorage` is NOT the search's `estimatedSize` and must not be
    presented as one**: it is everything in the repo — tokenizer, configs,
    every quantised copy the author published — rather than the weights a load
    would read. This is exactly why a GGUF row must NOT be sized off it: the
    row already knows (`_model_row`'s own `file`, via `formats.pick_gguf_file`)
    which ONE file it would actually download, and passing that back as `file`
    here gets that file's own bytes off the SAME endpoint instead of the whole
    repo's total.

    **`fit`/`speedEstimate` ride the SAME round trip, when they can be judged
    at all.** `_model_row` cannot compute either for a GGUF row during SEARCH
    — there is no safetensors dtype map to size it from, and resolving this
    very lookup per row inside a search reply would be exactly the per-row Hub
    round trip the module docstring forbids. But this lookup already happens,
    lazily, once a card scrolls into view — so the verdict is judged off
    whatever size THIS call resolved, at no extra cost, rather than left null
    forever. Two conditions, both load-bearing: a `capability` must be given
    (the caller's own row says what ladder to judge against — a bare byte
    count is not enough), and a `file`-specific size must have resolved (the
    repo-wide `usedStorage` total is deliberately NOT judged: it counts every
    quantization the author published, not the weights a load would read, so
    judging fit off it would be more likely wrong than showing nothing).
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    model_id = body.get("id")
    if not isinstance(model_id, str):
        return _error("id must be a string", status=400)
    model_id = model_id.strip()
    # `org/name`, and nothing else becomes a request. The Hub's own shape, so a
    # malformed id is a client bug rather than a URL this server goes and fetches.
    parts = model_id.split("/")
    if len(parts) != 2 or not all(parts) or len(model_id) > _MAX_ID_LEN:
        # Echoed back so a caller can see WHICH id was refused, truncated so a
        # megabyte of junk in the body is not a megabyte of error message.
        return _error(f"{model_id[:80]!r} is not a repo id of the form org/name", status=400)
    raw_file = body.get("file")
    file = raw_file.strip() if isinstance(raw_file, str) and raw_file.strip() else None
    if file is not None and len(file) > _MAX_ID_LEN:
        return _error("file is too long", status=400)
    raw_capability = body.get("capability")
    capability = raw_capability if isinstance(raw_capability, str) and raw_capability else None

    key = ("size", hub_endpoint(), model_id, file, bool(_token()))
    payload = _cached(key)
    if payload is None:
        if file:
            size, error = _fetch_file_size(model_id, file)
            if error:
                # Not a 5xx, and not cached: the request was fine, the far side
                # was not, and the next card into view should find out for itself.
                return {"id": model_id, "usedStorage": None, "fileSize": None,
                        "fit": None, "speedEstimate": None, "error": error,
                        **_hf_fix(error)}
            payload = {"usedStorage": None, "fileSize": size}
        else:
            used, error = _fetch_used_storage(model_id)
            if error:
                return {"id": model_id, "usedStorage": None, "fileSize": None,
                        "fit": None, "speedEstimate": None, "error": error,
                        **_hf_fix(error)}
            payload = {"usedStorage": used, "fileSize": None}
        _store(key, payload)

    # Judged FRESH every request, never cached alongside the raw byte count —
    # the same reason `api_hub_search`'s own join runs outside its cache:
    # hardware and the footprint store can change between two requests for the
    # same repo within the TTL, and baking a verdict into the cached payload
    # would let one go stale under the other.
    fit_verdict = None
    speed_estimate = None
    if file and capability and isinstance(payload.get("fileSize"), int):
        size_gb = payload["fileSize"] / fit.GB_BYTES
        footprint_store = footprints.load_store()
        hardware = hw_detect.cached_hardware()
        fit_verdict = fit.verdict(capability, model_id, size_gb, params=None,
                                  footprint_store=footprint_store, hardware=hardware)
        if capability == TEXT_GENERATION:
            speed_estimate = speed.estimate_tok_s(size_gb, params=None, hardware=hardware)

    return {"id": model_id, "usedStorage": payload["usedStorage"],
            "fileSize": payload.get("fileSize"), "fit": fit_verdict,
            "speedEstimate": speed_estimate, "error": None}


@router.get("/api/ai-models/hub/tasks")
def api_hub_tasks():
    """The task filters the page offers: the Hub's tag, our label for it, and
    the sentence explaining what it means.

    **Only the ones something here can run** (D313). The menu used to list
    every tag the Hub recognises — twenty-six of them, of which this app could
    load four — so the filter that looked most like the point of the feature
    was mostly a list of ways to get results with no working button.

    The candidate TAGS are listed in this module because they are Hub
    vocabulary and this is the module that talks to the Hub — a filter is only
    useful if the far side recognises it. Which of them survives is
    `supported_tags`, i.e. the registry's answer. The LABEL and the sentence
    come from the shared glossary, so a filter named "text generation" here
    means exactly what a downloaded model labelled "text generation" means on
    the other tab.

    Deriving the tags by reversing the glossary is the tempting version and it
    is wrong: several labels there ("image generation", "video generation",
    "audio generation") are our READING of a diffusers pipeline or an
    architecture suffix, not tags anyone publishes under, and a filter built
    from one would quietly return nothing.
    """
    rows = []
    for tag in supported_tags():
        rows.append({"tag": tag,
                     "label": ai_tasks.label_for(tag),
                     "help": ai_tasks.help_for(tag)})
    return {"tasks": rows}
