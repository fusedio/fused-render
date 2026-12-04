"""The shell's half of "Fix with AI" (review #804 round 2): the redesign from
push (a `_fused_ask` query param on the claude iframe's src, kept "one-shot"
by a cache) to pull (plain host-side state, taken and cleared by the claude
template's own boot).

Round 1's shape had a structural hole findings 1/2/3 named concretely: ANY
remount of the claude iframe for a reason that has nothing to do with a new
ask (toggling the sidebar away and back, closing and reopening the folder
pane, a panel/tab reattaching) rebuilt the identical cached src and replayed
the stale ask into a brand-new conversation. No cache design closes that,
because a `src` is an address, and "follow this part of the address only the
first time" is not something a URL can express.

Round 2's fix removes the ask from the src entirely. `frontend/src/apps/
explorer/lib/claude-ask.ts`'s `takeClaudeAsk` (and its own bun tests) pin the
pure "read clears it" primitive; this file pins that the host (Preview.tsx)
actually wires it in, that no surface leaves the old push mechanism
(`_fused_ask`) anywhere, and that the one remaining lifecycle gap a pure take
cannot close by itself — a SECOND ask arriving while the page is ALREADY on
claude, where nothing about the mode or the file changes to force a remount —
is closed by an explicit instance bump folded into the remount key.

D1310 retired the iframe chat page, and with it the PULL at that page's boot
(`window._fusedClaudeAskTake`, runtime.js `pullClaudeAsk`). The host-side state
and the shared take primitive survive: the host now takes the pending ask
itself, once per `claudeAskInstance`, and hands it to the native chat it mounts
(`setAskDelivery`). There is no iframe to remount, so the remount-key cases are
now the once-per-instance delivery cases.

The folder listing's own side pane is gone (2026-12-04), and its copy of this
plumbing with it: Listing.tsx was the second host, for the pane's Claude
companion. The one host left is Preview.tsx (a file's page, and a folder's Git
view); the listing is pinned below to carry none of it.
"""
import os

import pytest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_EXPLORER = os.path.join(_ROOT, "frontend", "src", "apps", "explorer")


def _read(*parts: str) -> str:
    with open(os.path.join(_EXPLORER, *parts), encoding="utf-8") as f:
        return f.read()


@pytest.fixture(scope="module")
def preview() -> str:
    return _read("Preview.tsx")


@pytest.fixture(scope="module")
def listing() -> str:
    return _read("Listing.tsx")


# ------------------------------------------------------------- no more push

def test_the_push_mechanism_is_gone_from_every_surface(preview, listing):
    """No `_fused_ask` query param, and no caching module resurrected in its
    place, on either surface."""
    for label, src in [("Preview.tsx", preview), ("Listing.tsx", listing)]:
        # The literal QUOTED param form, not the bare word: these files' own
        # comments record the round-1 shape in prose (the repo's convention),
        # and a bare-substring check would fail on that history.
        assert '"_fused_ask"' not in src, label
        assert "resolveClaudeAskSeed" not in src, label
        assert "claude-ask-seed" not in src, label


def test_the_seed_module_and_its_cache_type_are_deleted():
    seed_module = os.path.join(_EXPLORER, "lib", "claude-ask-seed.ts")
    seed_test = os.path.join(_EXPLORER, "lib", "claude-ask-seed.test.ts")
    assert not os.path.exists(seed_module)
    assert not os.path.exists(seed_test)


# ------------------------------------------------------------------ the pull

def test_the_host_installs_and_uses_the_shared_take_primitive(preview):
    """It calls into `takeClaudeAsk` (lib/claude-ask.ts) rather than
    hand-rolling its own read-and-clear. The take happens in the HOST now; the
    window hook the iframe page pulled through is gone with that page."""
    assert '"@apps/explorer/lib/claude-ask"' in preview
    assert "const text = takeClaudeAsk(claudeSeedRef);" in preview
    assert "_fusedClaudeAskTake" not in preview


def test_the_host_uses_the_shared_readiness_check(preview):
    """review #804 round 3 finding 3/4: the host may not hand-roll its own
    "is claude ready" question — `claudeEntryReady` (lib/claude-ask.ts) is the
    one place that answers it, so a pending gate reads as "not ready" (never
    stores a seed nothing is about to pull)."""
    assert "claudeEntryReady" in preview


def test_the_host_installs_the_cross_navigation_pull(preview):
    """A "Fix with Claude" staged from OUTSIDE the target surface entirely —
    a repo-updates row in the activity card, mounted nowhere near Preview
    (SPEC §36) — cannot call `window._fusedClaudeAsk`: that export only
    exists once a surface for the target path is already mounted. So it
    stages `{path, prompt}` in a separate store (lib/pending-claude-ask.ts)
    and navigates; the host picks it up on its own."""
    assert '"@platform/lib/pending-claude-ask"' in preview
    assert "takePendingClaudeAsk" in preview
    assert "takePendingClaudeAsk(fsPath)" in preview
    assert "claudeAskActionRef.current(prompt)" in preview


def test_the_folder_listing_carries_no_ask_plumbing(listing):
    """The listing was the second host while it drew a side pane with a Claude
    companion. The pane is gone (2026-12-04): the listing installs no
    `window._fusedClaudeAsk`, takes no seed and pulls no staged ask — in a
    workspace tab an ask is the window's panel's, and a folder's Git view is
    Preview's own body with its own hook."""
    for gone in ("_fusedClaudeAsk", "takeClaudeAsk", "claudeEntryReady", "takePendingClaudeAsk",
                 "claudeAskActionRef", "claudeSeedRef", "claudeAskInstance", "askDelivery"):
        assert gone not in listing, gone


def test_previews_cross_navigation_pull_stands_down_for_the_folder_peek(preview):
    """"Fix with Claude" navigates to a directory — the repo root — which
    mounts `_listing` mode in THIS file's own main body. Without standing
    down there the same way the window._fusedClaudeAsk installer already
    does (both installed by this same file, both racing the child
    <Listing>'s own independent pull), this file's pull could win the race
    and consume the staged ask itself instead of leaving the folder-target
    case to the installer the Lockstep contract actually intends."""
    fn = preview[preview.index("// The other side of a \"Fix with Claude\" staged"):]
    # `askVersion` (finding 17b) joined the dependency array alongside the
    # three this test originally pinned — a re-stage while this surface
    # never left `fsPath` changes none of the other three, and without it
    # the effect would never re-run. See pending-claude-ask.ts's own header.
    fn = fn[:fn.index("}, [fsPath, claudeAskReady, suppressForListing, askVersion]);") + 1]
    assert "if (suppressForListing) return;" in fn


def test_the_shared_take_primitive_reads_and_clears_in_one_step():
    src = _read("lib", "claude-ask.ts")
    fn = src[src.index("export function takeClaudeAsk("):]
    fn = fn[:fn.index("\n}")]
    assert "pending.current = null;" in fn
    assert "return value;" in fn
    # The clear happens unconditionally, not gated on the value being
    # non-null — a take of an already-empty pending must still leave it empty
    # (trivially true here, but the shape — no `if` around the clear — is
    # what makes it trivially true rather than incidentally true).
    assert "if" not in fn


# ------------------------------------------------ forcing a remount to pull

def test_the_host_delivers_an_ask_to_the_chat_once_per_instance(preview):
    """A second ask while the chat is ALREADY open changes neither the mode nor
    the path, so nothing remounts; `claudeAskInstance` is what moves, and the
    delivery is keyed on it so one ask reaches the chat exactly once — a
    re-render must not hand the same text over again."""
    assert "if (pulledFor.current === claudeAskInstance) return;" in preview
    assert "pulledFor.current = claudeAskInstance;" in preview
    assert "if (text) setAskDelivery({ text, seq: claudeAskInstance });" in preview


def test_preview_bumps_the_claude_instance_on_every_incoming_ask(preview):
    action = preview[preview.index("claudeAskActionRef.current = (text: string) => {"):]
    action = action[:action.index("\n    };")]
    assert "setClaudeAskInstance((n) => n + 1);" in action


def test_preview_abandons_a_still_pending_ask_on_file_navigation(preview):
    """review #804 round 2 finding 3's root cause: an ask that arrives while
    claude's own gate is still pending (or denies claude outright) never gets
    pulled by anything — nothing ever mounts to pull it — and `fsPath` carries
    no key of its own into the claude iframe, so without an explicit clear the
    ref would sit there until an
    UNRELATED later file's claude sidebar opened and pulled someone else's
    error. round 3 additionally makes the STORE itself conditional on
    `claudeAskReady` (never store for a target that is not ready), so this
    clear is now a backstop for the narrower race — a navigation landing
    between confirming readiness and the switch completing — rather than the
    only guard."""
    assert (
        "useEffect(() => {\n    claudeSeedRef.current = null;\n  }, [fsPath]);"
    ) in preview


def test_preview_never_stores_a_seed_it_has_not_confirmed_can_be_shown(preview):
    """review #804 round 3 finding 3, closed at the source: the action stored
    in `claudeAskActionRef` returns `false` (and stores nothing) when
    `claudeAskReady` is false — the honest "not ready, right now" answer
    `claudeEntryReady` (lib/claude-ask.ts) computes from this render's OWN
    gate state, checked before any store or switch happens."""
    action = preview[preview.index("claudeAskActionRef.current = (text: string) => {"):]
    action = action[:action.index("\n    };")]
    assert "if (!claudeAskReady) return false;" in action
    assert action.index("if (!claudeAskReady) return false;") < action.index("claudeSeedRef.current = text;")


def test_a_delivered_ask_remounts_the_chat_and_nothing_else(preview):
    """A second ask while the chat is already open must start a FRESH chat
    with it, so the chat's mount key carries the delivery's `seq`. Only the
    chat's key does: the other modes keep keying on the mode alone, so an ask
    never remounts a git or mcp pane beside it."""
    assert ("m === CHAT_MODE ? `claude:${askDelivery ? askDelivery.seq : 0}` : m;"
            in preview)
    assert "key={claudeMountKey(m)}" in preview          # the content pane
    assert "claudeFrameKey" not in preview


# --------------------------------------------------------- round 3 findings

def test_preview_falls_back_to_the_content_mode_switch_with_no_sidebar(preview):
    """review #804 round 3 finding 1: a repo folder opened at `?_mode=git`
    renders the git template as Preview's MAIN BODY — no side column exists,
    and the pre-fix hook installed nothing at all there, a real regression
    against main (where `adviseOnError` worked standalone). The ask goes to
    the ordinary content-mode switch (`setMode`)."""
    assert "import { takeClaudeAsk, claudeEntryReady }" in preview
    action = preview[preview.index("claudeAskActionRef.current = (text: string) => {"):]
    action = action[:action.index("\n    };")]
    assert 'void setMode("claude");' in action
    assert "setSide(" not in action
    assert "const claudeAskReady = claudeEntryReady(" in preview


def test_preview_suppresses_its_own_hook_while_hosting_the_folder_peek(preview):
    """A directory browsed at `_mode=_listing` mounts Preview's OWN embedded
    `<Listing>` in the SAME window. Preview does not claim
    `window._fusedClaudeAsk` while that Listing owns the screen (the guard
    dates from the listing's own pane and its copy of this hook, both gone
    since 2026-12-04; Preview.tsx still stands down there)."""
    assert 'const suppressForListing = entry.mode === "_listing";' in preview
    install = preview[preview.index("useEffect(() => {\n    if (suppressForListing) return;"):]
    install = install[:install.index("}, [suppressForListing]);")]
    assert "window._fusedClaudeAsk = (text: unknown) => {" in install


def test_the_action_ref_is_updated_every_render_not_gated_on_a_dep_array(preview):
    """review #804 round 3 finding 6: the ORIGINAL hook reinstalled only when
    `splitCapable` changed, so its closure over `setSide`'s captured
    `split.defaultSide` could go stale without that dependency changing — it
    resolves asynchronously from the companion gates. The fix delegates
    through a ref updated on EVERY render (no dependency array at all on that
    specific effect), so the action always reads this render's own state."""
    src = preview
    site = src[src.index("claudeAskActionRef.current = (text: string) => {"):]
    # Walk back to the nearest `useEffect(() => {` that owns this
    # assignment, and confirm ITS OWN closing `}, [...]);`/`});` has no
    # dependency array — i.e. it runs after every render.
    effect_start = src.rindex("useEffect(() => {", 0, src.index(site[:40]))
    after = src[effect_start:]
    close = after.index("\n  });")
    assert close < after.index("\n  }, [")
