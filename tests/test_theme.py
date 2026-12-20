"""Appearance — System / Light / Dark (SPEC §30, D134).

The theme is entirely browser-side: there is no endpoint and no server-side
store (deliberately — D134). What this suite guards are the source-level
invariants the feature is built on, each of which is easy to break silently and
impossible to notice from a unit test of something else.

Source-level is NOT the whole story, though, and assuming it was is what let
this feature ship broken. Every assertion below reads a *repo* file, but the
server serves built-in templates from a staged copy under
`~/.fused-render/.core-templates` (fused_render/core_templates.py). A retheme'd
template can therefore be perfect in the repo and never reach a browser. The
delivery half of the contract — that `/render` actually sends a theme-aware
template — is pinned in tests/test_core_templates.py; keep the two together.

What this suite pins:

* `shell.css` carries a light palette that redefines *every* token the dark
  `:root` defines, and no colour literal survives outside those two blocks
  (the tokenization is what makes light mode possible at all);
* pushing the theme into a view document is **opt-in** — user-authored `.html`
  views must receive no theme signal (run through node probes below);
* every tier-1 template carries the identical dual-palette structure, and
  the exempt / self-toggling / deferred templates carry none of it.

The four template lists below are exhaustive over `fused_render/templates/`,
and a test asserts that — so a newly added template cannot quietly skip the
classification.

Shared helpers live in `_theme_sources`, as shared test helpers.
"""
import os
import re

import pytest

from _theme_sources import (
    DEFERRED_TEMPLATES,
    REPO_ROOT,
    EXEMPT_TEMPLATES,
    OPT_IN_ATTR,
    SELF_TOGGLING_TEMPLATES,
    SHARED_PALETTE_SELECTORS,
    TIER_ONE_TEMPLATES,
    TOKENIZED_SHARED_ASSETS,
    UNMIGRATED_SHARED_ASSETS,
    _selector_block,
    all_shared_asset_names,
    all_template_names,
    palette_blocks,
    read_repo_file,
    read_shared_asset,
    read_template,
    scoped_palette_blocks,
    style_color_literals,
    undefined_token_refs,
)


# ---------------------------------------------------------------- classification


def test_template_lists_partition_the_builtin_template_set():
    classified = (
        list(TIER_ONE_TEMPLATES)
        + list(EXEMPT_TEMPLATES)
        + list(SELF_TOGGLING_TEMPLATES)
        + list(DEFERRED_TEMPLATES)
    )
    assert len(classified) == len(set(classified)), "a template is in two lists"
    assert set(classified) == set(all_template_names()), (
        "every built-in template must be classified: tier-1 (light palette "
        "authored), exempt (light by design), self-toggling (own theme button, "
        "not migrated) or deferred (keeps today's look)"
    )


# ---------------------------------------------------------------- shell.css
# shell.css is an @import barrel over frontend/src/styles/*.css (import order =
# cascade order). The palettes live in styles/tokens.css; the no-literals
# invariant applies to every section file.


def _shell_style_sources():
    """(relative_path, source) for every section file, in barrel import order."""
    barrel = read_repo_file("frontend/src/shell.css")
    names = re.findall(r'@import\s+"\./styles/([^"]+)";', barrel)
    assert names, "shell.css must be an @import barrel over styles/"
    return [
        (f"frontend/src/styles/{n}", read_repo_file(f"frontend/src/styles/{n}"))
        for n in names
    ]


def test_shell_barrel_imports_every_styles_file():
    imported = {path.rsplit("/", 1)[1] for path, _ in _shell_style_sources()}
    styles_dir = os.path.join(REPO_ROOT, "frontend", "src", "styles")
    on_disk = {n for n in os.listdir(styles_dir) if n.endswith(".css")}
    assert imported == on_disk, (
        f"barrel vs styles/ mismatch — not imported: {sorted(on_disk - imported)}, "
        f"imported but missing: {sorted(imported - on_disk)}"
    )


def test_shell_css_light_palette_redefines_every_dark_token():
    dark, light = palette_blocks(read_repo_file("frontend/src/styles/tokens.css"))
    assert dark, "styles/tokens.css must declare a dark :root palette"
    assert light, 'styles/tokens.css must declare a :root[data-theme="light"] palette'
    assert dark.pop("color-scheme", None) == "dark"
    assert light.pop("color-scheme", None) == "light"
    missing = sorted(set(dark) - set(light))
    assert not missing, f"tokens with no light value: {missing}"
    extra = sorted(set(light) - set(dark))
    assert not extra, f"light-only tokens (no dark default): {extra}"


def test_shell_css_has_no_colour_literals_outside_the_palettes():
    for path, source in _shell_style_sources():
        literals = style_color_literals(source)
        assert not literals, (
            f"every colour in {path} must come from a palette token, or light "
            f"mode cannot repaint it — found: {sorted(set(literals))}"
        )


# ---------------------------------------------------------------- tier 1


@pytest.mark.parametrize("name", TIER_ONE_TEMPLATES)
def test_tier_one_template_opts_in(name):
    html = read_template(name)
    open_tag = re.search(r"<html\b[^>]*>", html, re.I)
    assert open_tag, f"{name}: no <html> tag"
    assert OPT_IN_ATTR in open_tag.group(0), (
        f"{name}: the opt-in must sit on <html> — runtime.js runs from the top "
        "of <head>, before a <meta> further down has been parsed"
    )


@pytest.mark.parametrize("name", TIER_ONE_TEMPLATES)
def test_tier_one_template_declares_both_palettes(name):
    dark, light = palette_blocks(read_template(name))
    assert dark.pop("color-scheme", None) == "dark", f"{name}: dark :root"
    assert light.pop("color-scheme", None) == "light", f"{name}: light :root"
    assert dark, f"{name}: the dark :root must define palette tokens"
    assert set(dark) == set(light), (
        f"{name}: dark/light token sets differ — "
        f"dark-only {sorted(set(dark) - set(light))}, "
        f"light-only {sorted(set(light) - set(dark))}"
    )


@pytest.mark.parametrize("name", TIER_ONE_TEMPLATES)
def test_tier_one_template_has_no_colour_literals_outside_its_palettes(name):
    literals = style_color_literals(read_template(name))
    assert not literals, (
        f"{name}: colours outside the palette blocks cannot follow the theme — "
        f"found {sorted(set(literals))}"
    )


@pytest.mark.parametrize("name", TIER_ONE_TEMPLATES)
def test_tier_one_template_defines_every_token_it_reads(name):
    """A `var()` naming a token nothing defines is SILENTLY INERT, which is why a
    reviewer reading the rule cannot catch it and why this guard belongs beside the
    literals one.

    `claude` read `color: var(--muted, var(--fg))` on the annotate switch and — new
    on the template-kind-split branch — on the left-view picker beside it. Nothing
    in that file or the injected shell theme defines `--muted`, so both resolved to
    `--fg`: the two controls rendered at full foreground and their documented
    `:hover { color: var(--fg) }` was a no-op. A two-state style with one state,
    duplicated onto a second control precisely because the first looked fine.
    Without a fallback the failure is different and just as quiet — `background:
    var(--surface-2)` with no such token is invalid-at-computed-value-time and the
    property falls back to its initial value.

    Scoped to the tier-one set (real palettes, per `test_template_lists_partition…`)
    for the same reason the literals test is: those are the templates that have a
    token vocabulary to be wrong about.
    """
    missing = undefined_token_refs(read_template(name))
    assert not missing, (
        f"{name}: reads {missing} through var() but defines none of them — an "
        "undefined token is inert, not an error, so the rule that reads it does "
        "nothing and nothing says so"
    )


# ------------------------------------------------------- shared template assets
# The layer this suite used to miss entirely. `templates/shared/*.js` injects CSS
# into the HOST template's document, so its colours are bound by the same rule as
# the template's own <style> — but nothing scanned those files, and
# folder-picker.js shipped a hardcoded dark palette (plus `var()` names from only
# one of the two vocabularies templates use) that ignored the toggle.


def test_shared_asset_lists_partition_the_shared_script_set():
    classified = list(TOKENIZED_SHARED_ASSETS) + list(UNMIGRATED_SHARED_ASSETS)
    assert sorted(classified) == all_shared_asset_names(), (
        "every templates/shared script must be classified tokenized or "
        f"unmigrated — classified {sorted(classified)}, on disk "
        f"{all_shared_asset_names()}"
    )
    assert len(set(classified)) == len(classified), "a script is in both lists"


@pytest.mark.parametrize("name", TOKENIZED_SHARED_ASSETS)
def test_tokenized_shared_asset_has_no_colour_literals_outside_its_palettes(name):
    literals = style_color_literals(
        read_shared_asset(name), palette_selectors=SHARED_PALETTE_SELECTORS
    )
    assert not literals, (
        f"shared/{name}: this CSS lands in a themed template document, so a "
        f"literal outside a palette block cannot follow the theme — found "
        f"{sorted(set(literals))}"
    )


def test_the_folder_picker_declares_both_palettes_scoped_to_itself():
    # Scoped, not `:root`: a shared script that wrote `:root` rules would
    # redefine its HOST template's palette. Same dual-block contract otherwise.
    dark, light = scoped_palette_blocks(
        read_shared_asset("folder-picker.js"), *SHARED_PALETTE_SELECTORS
    )
    assert dark, "folder-picker.js must define its own dark palette tokens"
    assert set(dark) == set(light), (
        "folder-picker.js dark/light token sets differ — "
        f"dark-only {sorted(set(dark) - set(light))}, "
        f"light-only {sorted(set(light) - set(dark))}"
    )


def test_the_folder_picker_paints_only_through_its_own_tokens():
    # Every colour a rule uses must be one of the picker's OWN --fp-* tokens.
    # Reaching straight for a host token (`var(--surface)`) is the bug this
    # replaces: half the templates spell that `--bg-alt`, so the reference
    # resolved in three views and fell through to a dark literal in nineteen.
    # The mapping to host names belongs in the palette blocks and nowhere else.
    src = read_shared_asset("folder-picker.js")
    for selector in SHARED_PALETTE_SELECTORS:
        src = _selector_block(selector).sub("", src)
    referenced = set(re.findall(r"var\((--[\w-]+)", src))
    assert referenced, "no tokens referenced at all — is the CSS still there?"
    assert all(name.startswith("--fp-") for name in referenced), (
        "folder-picker.js must paint through its own --fp-* tokens; found "
        f"{sorted(n for n in referenced if not n.startswith('--fp-'))}"
    )


# ---------------------------------------------------------------- untouched


@pytest.mark.parametrize(
    "name", list(EXEMPT_TEMPLATES) + list(SELF_TOGGLING_TEMPLATES) + list(DEFERRED_TEMPLATES)
)
def test_non_tier_one_templates_do_not_opt_in(name):
    # Light-by-design views ignore the setting entirely; excel/log_studio/
    # tableau keep their own in-view toggle; the deferred groups keep today's
    # appearance until a later pass.
    #
    # Checked on the <html> TAG, mirroring test_tier_one_template_opts_in — the
    # opt-in is only an opt-in there (AP-8: runtime.js runs from the top of
    # <head>). A bare substring search over the file also matched the attribute
    # NAMED in a comment, which is how log_studio's own explanation of why it
    # does not opt in read as opting in.
    html = read_template(name)
    open_tag = re.search(r"<html\b[^>]*>", html, re.I)
    assert open_tag, f"{name}: no <html> tag"
    assert OPT_IN_ATTR not in open_tag.group(0)


# ---------------------------------------------------------------- colour presets


def _preset_ids():
    src = read_repo_file("frontend/src/platform/lib/theme.ts")
    body = re.search(r"THEME_PRESETS[^=]*=\s*\[([\s\S]*?)\];", src).group(1)
    return re.findall(r"id:\s*\"([\w-]+)\"", body)


def _bundled_palette_modes():
    """{preset id: mode} of the palettes bundled in the frontend."""
    src = read_repo_file("frontend/src/platform/lib/bundledPalettes.ts")
    body = src[src.index("export const BUNDLED_PALETTES"):]
    return dict(re.findall(r"^  (\w+): \{\s*mode: \"(light|dark)\"", body, re.M))


def _tokens_css_preset_ids():
    """The presets whose palette lives in tokens.css; the rest are generated."""
    bundled = _bundled_palette_modes()
    return [i for i in _preset_ids() if i != "default" and i not in bundled]


# D1342 reverses D1335's "the runtime never learns about presets": an opted-in
# view now receives the shell's live palette as a fixed `--fused-*` token set,
# copied from the shell's computed style (no palette table in runtime.js).


def _runtime_view_tokens():
    src = read_repo_file("fused_render/static/runtime.js")
    body = re.search(r"var VIEW_TOKENS\s*=\s*\[([\s\S]*?)\];", src)
    assert body, "runtime.js must publish its view-token mapping as VIEW_TOKENS"
    return re.findall(
        r'\[\s*"(--fused-[\w-]+)"\s*,\s*"(--[\w-]+)"\s*\]', body.group(1)
    )


def test_every_mapped_shell_token_is_defined_in_both_palettes():
    dark, light = palette_blocks(read_repo_file("frontend/src/styles/tokens.css"))
    for _view, shell in _runtime_view_tokens():
        assert shell in dark, f"{shell} missing from the dark :root in tokens.css"
        assert shell in light, f"{shell} missing from the light block in tokens.css"


@pytest.fixture(scope="module")
def tokens_probe():
    import json
    import shutil
    import subprocess

    if not shutil.which("node"):
        pytest.skip("node is needed to execute runtime.js's theme block")
    here = os.path.dirname(os.path.abspath(__file__))
    runtime = os.path.join(REPO_ROOT, "fused_render", "static", "runtime.js")
    out = subprocess.run(
        ["node", os.path.join(here, "_theme_tokens_probe.mjs"), runtime],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_opted_in_view_receives_the_shells_tokens_and_preset(tokens_probe):
    r = tokens_probe["optedIn"]
    assert r["tokens"]["--fused-bg"] == "#000011"
    assert r["tokens"]["--fused-accent"] == "#ff00ff"
    assert r["name"] == "midnight"
    assert r["theme"] == "dark"
    assert r["count"] == 13


def test_opted_in_view_follows_a_live_preset_change(tokens_probe):
    live = tokens_probe["live"]
    assert live["tokens"]["--fused-bg"] == "#ffffff"
    assert live["tokens"]["--fused-accent"] == "", "an empty shell value drops the token"
    assert live["name"] == "contrast"
    assert tokens_probe["cleared"]["name"] is None


def test_non_opted_in_view_gets_color_scheme_only(tokens_probe):
    r = tokens_probe["notOptedIn"]
    assert r["scheme"] == "dark"
    assert r["theme"] is None and r["name"] is None
    assert all(v == "" for v in r["tokens"].values())


def test_standalone_view_gets_no_tokens(tokens_probe):
    r = tokens_probe["standalone"]
    assert all(v == "" for v in r["tokens"].values())
    assert r["theme"] in ("light", "dark")


def test_nested_view_copies_the_framing_views_tokens_and_follows_the_shell(tokens_probe):
    assert tokens_probe["nested"]["tokens"]["--fused-bg"] == "#000011"
    assert tokens_probe["nested"]["name"] == "midnight"
    live = tokens_probe["nestedLive"]
    assert live["tokens"]["--fused-bg"] == "#abcdef"
    assert live["theme"] == "light"


def test_every_tokens_css_preset_has_a_dark_and_a_light_block():
    assert _preset_ids()[0] == "default"
    css = read_repo_file("frontend/src/styles/tokens.css")
    for pid in _tokens_css_preset_ids():
        dark = re.search(
            r':root\[data-theme-name="%s"\]\s*\{([^{}]*)\}' % re.escape(pid), css
        )
        light = re.search(
            r':root\[data-theme-name="%s"\]\[data-theme="light"\]\s*\{([^{}]*)\}'
            % re.escape(pid),
            css,
        )
        assert dark, f"preset {pid!r} has no dark block in tokens.css"
        assert light, f"preset {pid!r} has no light block in tokens.css"
        assert set(re.findall(r"--[\w-]+", dark.group(1))) == set(
            re.findall(r"--[\w-]+", light.group(1))
        ), f"preset {pid!r}: dark and light override different tokens"


def test_bootstrap_preset_ids_match_theme_ts_in_index_and_lan():
    expected = _tokens_css_preset_ids()
    for path in ("frontend/index.html", "frontend/lan.html"):
        html = read_repo_file(path)
        head = html[: html.index("</head>")]
        guard = re.search(
            r'if \(([^)]*)\)\s*\{\s*document\.documentElement\.setAttribute\("data-theme-name", preset\)',
            head,
        )
        assert guard, f"{path}: no preset guard in the bootstrap"
        assert re.findall(r'"([\w-]+)"', guard.group(1)) == expected, path
        for pid in expected:
            assert f'html[data-theme-name="{pid}"]' in head, (path, pid)
            assert f'html[data-theme-name="{pid}"][data-theme="light"]' in head, (path, pid)


def test_bundled_palettes_are_listed_and_painted_before_first_paint():
    """Nord and Gruvbox are generated from bundled palettes (lib/bundledPalettes.ts),
    so they have no tokens.css block. They are THEME_PRESETS entries, and the
    pre-paint bootstrap in index.html stamps their attributes, their mode and
    their first-paint background (`--bg` of the palette)."""
    modes = _bundled_palette_modes()
    assert set(modes) == {"nord", "gruvbox"}
    assert set(modes) <= set(_preset_ids())
    palettes = read_repo_file("frontend/src/platform/lib/bundledPalettes.ts")
    html = read_repo_file("frontend/index.html")
    head = html[: html.index("</head>")]
    assert 'preset === "nord" || preset === "gruvbox"' in head
    assert 'setAttribute("data-theme-palette", "")' in head
    for pid, mode in modes.items():
        assert f'bundledMode = "{mode}"' in head
        bg = re.search(
            rf"^  {pid}: \{{[\s\S]*?background: \"(#[0-9a-f]{{6}})\"", palettes[palettes.index("BUNDLED_PALETTES"):], re.M
        ).group(1)
        assert f'html[data-theme-name="{pid}"] {{ background: {bg}; }}' in head, pid


def test_omarchy_bootstrap_spellings_match_theme_ts():
    """The Omarchy preset is generated at runtime (lib/omarchyTheme.ts), so it has
    no tokens.css block and is not in THEME_PRESETS; what must agree across the
    TS store and the pre-paint bootstrap is the storage keys, the preset id and
    the injected <style>'s id."""
    store = read_repo_file("frontend/src/platform/lib/omarchyStore.ts")
    theme = read_repo_file("frontend/src/platform/lib/theme.ts")
    cache_key = re.search(r'OMARCHY_CACHE_KEY = "([^"]+)"', store).group(1)
    style_id = re.search(r'OMARCHY_STYLE_ID = "([^"]+)"', store).group(1)
    preset_id = re.search(r'OMARCHY_PRESET = \{ id: "([\w-]+)"', theme).group(1)
    assert (cache_key, style_id, preset_id) == (
        "fused-render:omarchy-theme", "fused-omarchy-theme", "omarchy",
    )
    html = read_repo_file("frontend/index.html")
    head = html[: html.index("</head>")]
    assert f'localStorage.getItem("{cache_key}")' in head
    assert f'.id = "{style_id}"' in head
    assert f'preset === "{preset_id}"' in head
    assert f'setAttribute("data-theme-name", "{preset_id}")' in head
    assert f'html[data-theme-name="{preset_id}"]' in head, "first-paint background"
    # the cache the bootstrap reads must carry what it reads
    for field in ("mode", "css"):
        assert re.search(rf"\b{field}\b\s*[:,]", store), field


def test_view_runtime_follows_the_omarchy_mode():
    """Opted-in views must paint the mode the Omarchy preset dictates, not the
    saved appearance preference, so runtime.js reads the same keys the shell
    writes."""
    store = read_repo_file("frontend/src/platform/lib/omarchyStore.ts")
    theme = read_repo_file("frontend/src/platform/lib/theme.ts")
    runtime = read_repo_file("fused_render/static/runtime.js")
    cache_key = re.search(r'OMARCHY_CACHE_KEY = "([^"]+)"', store).group(1)
    preset_key = re.search(r'PRESET_KEY = "([^"]+)"', theme).group(1)
    assert f'var OMARCHY_CACHE_KEY = "{cache_key}";' in runtime
    assert f'var PRESET_KEY = "{preset_key}";' in runtime
    assert 'preset !== "omarchy"' in runtime
    # ...and the bundled palettes' modes, which the runtime cannot import
    modes = _bundled_palette_modes()
    assert re.search(r"var BUNDLED_PRESET_MODES = (\{[^}]*\});", runtime)
    declared = dict(
        re.findall(r'(\w+): "(light|dark)"', re.search(r"var BUNDLED_PRESET_MODES = (\{[^}]*\});", runtime).group(1))
    )
    assert declared == modes


def test_unsaved_appearance_starts_dark_everywhere():
    """First launch (nothing saved, or storage blocked) paints Dark; only an
    explicit System choice follows the OS. lib/theme.ts, both pre-paint
    bootstraps and the view runtime must agree, or a view would paint a
    different base than its shell."""
    ts = read_repo_file("frontend/src/platform/lib/theme.ts")
    assert 'export const DEFAULT_THEME_PREF: ThemePref = "dark";' in ts
    for path in ("frontend/index.html", "frontend/lan.html"):
        head = read_repo_file(path)
        head = head[: head.index("</head>")]
        assert re.search(
            r'\} else if \(pref !== "system"\) \{[^}]*theme = "dark"',
            head,
        ), f"{path}: unsaved pref must resolve to dark before the OS query"
    runtime = read_repo_file("fused_render/static/runtime.js")
    assert 'if (pref !== "system" && window.parent === window) return "dark";' in runtime
    index = read_repo_file("frontend/index.html")
    assert 'pref === "light" || pref === "system" ? pref : "dark"' in index, (
        "native titlebar must be told dark when nothing is saved"
    )


# --- Default view scrollbars (runtime.js) -----------------------------------


@pytest.fixture(scope="module")
def scrollbar_probe():
    import json
    import shutil
    import subprocess

    if not shutil.which("node"):
        pytest.skip("node is needed to execute runtime.js's scrollbar block")
    here = os.path.dirname(os.path.abspath(__file__))
    runtime = os.path.join(REPO_ROOT, "fused_render", "static", "runtime.js")
    out = subprocess.run(
        ["node", os.path.join(here, "_scrollbar_probe.mjs"), runtime],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_view_scrollbar_sheet_lands_ahead_of_the_views_own_css(scrollbar_probe):
    r = scrollbar_probe["bodyCanvas"]
    assert r["first"], "the sheet must precede every author stylesheet so theirs wins by order"
    assert "::-webkit-scrollbar-thumb" in r["css"]


def test_view_scrollbar_rules_never_outrank_author_rules(scrollbar_probe):
    import re

    css = scrollbar_probe["bodyCanvas"]["css"]
    for selector in re.findall(r"([^{}]+)\{", css):
        for part in selector.split(","):
            bare = re.sub(r":where\([^)]*\)", "", part.strip())
            assert re.fullmatch(r"(::-webkit-scrollbar(-[a-z]+)?)?", bare), (
                f"{part!r} carries specificity beyond `*`-level; an author's "
                "`::-webkit-scrollbar*` rule would no longer win by order"
            )


def test_viewport_track_takes_the_canvas_colour(scrollbar_probe):
    assert scrollbar_probe["bodyCanvas"]["canvas"] == "rgb(13, 17, 23)"
    assert scrollbar_probe["rootCanvas"]["canvas"] == "rgb(255, 255, 255)", "<html>'s bg wins over <body>'s"
    assert scrollbar_probe["cleared"]["canvas"] == "", "no canvas means a transparent track"


def test_view_can_keep_native_scrollbars(scrollbar_probe):
    assert scrollbar_probe["native"]["sheet"] is False
