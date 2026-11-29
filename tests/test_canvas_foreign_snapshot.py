"""The snapshot guard (D1517): a snapshot that is not this canvas's is
refused before anything is written. `canvas_snapshot.foreign_snapshot` is the
whole decision; the manager and the route only carry its answer."""
import pytest
import rtoml

from fused_render import canvas_snapshot
from fused_render.canvas_snapshot import compact_state, foreign_snapshot, rename_prev
from test_canvas_sync_frames import _hello, m  # noqa: F401 — `m` is a fixture
from test_canvases import (  # noqa: F401 — fixtures are used by name
    ENV,
    GUARD,
    _reset_module_state,
    fake_agent,
    harness,
)


def _body(names, ids=None, base=None, name=None, udfs=None):
    """A workbench body: `names` as nodes, `ids` the server ids of the ones
    the server has saved (a pasted or new node has none)."""
    ids = ids or {}
    body = {
        "dashboard_body": {"studioState": {"nodes": [
            {"id": f"n-{n}", "type": "simple-udf", "position": {"x": 0, "y": 400 * i},
             "width": 300, "height": 200, "data": {"udfName": n}}
            for i, n in enumerate(names)], "edges": []}},
        "udfs": [{"slug": n, "file": f"{n}.py", **({"id": ids[n]} if n in ids else {})}
                 for n in (names if udfs is None else udfs)],
        "body_channel": True,
    }
    if base is not None:
        body["base_nodes"] = list(base)
    if name is not None:
        body["name"] = name
    return body


def _view(names, ids):
    """What the host believes a frame holds: its nodes and their ids."""
    return {"nodes": {n: {"udfName": n} for n in names},
            "ids": {n: ids[n] for n in names if n in ids}, "edges": []}


MINE = {"a": "id-a", "b": "id-b", "c": "id-c", "d": "id-d"}
THEIRS = {"x": "id-x", "y": "id-y", "z": "id-z"}


def _ask(body, prev=None, disk=MINE, ids=MINE, canvas="alpha", **kw):
    return foreign_snapshot(compact_state(body), prev, disk, canvas=canvas,
                            name=body.get("name"), ids=ids, **kw)


# -- the name ---------------------------------------------------------------

def test_a_body_naming_another_canvas_is_refused():
    why = _ask(_body(list(MINE), MINE, name="beta"), _view(MINE, MINE))
    assert why and "'beta'" in why


@pytest.mark.parametrize("name", ["alpha", "Alpha", "", None])
def test_its_own_name_or_none_at_all_is_not_asked(name):
    # None and "": an older workbench, or a frame that has no name to give.
    assert _ask(_body(list(MINE), MINE, name=name), _view(MINE, MINE)) is None


def test_after_a_canvas_rename_the_body_carries_the_new_name():
    # The host renames server and clone, then frames the new name: the
    # frame's body and the manager it reaches agree again.
    assert _ask(_body(list(MINE), MINE, name="renamed"), None, canvas="renamed") is None
    assert _ask(_body(list(MINE), MINE, name="alpha"), None, canvas="renamed")


# -- the swap ---------------------------------------------------------------

def test_another_canvas_node_list_over_this_one_is_refused():
    """2026-11-29: the frame on `alpha` posted another canvas's nodes."""
    why = _ask(_body(list(THEIRS), THEIRS), _view(MINE, MINE))
    assert why and "4 of this canvas's 4" in why and "bring 3" in why


def test_the_same_swap_on_a_generations_first_snapshot_is_refused():
    # No view yet: what the frame knew is its own `base_nodes`, still alpha's.
    assert _ask(_body(list(THEIRS), THEIRS, base=list(MINE)), None)


def test_the_swap_is_seen_through_ids_only_the_view_holds():
    # The external CLI's manifest carries no ids; the frame's own did.
    assert _ask(_body(list(THEIRS), THEIRS), _view(MINE, MINE), ids={})


def test_half_the_nodes_swapped_is_refused_and_one_is_not():
    half = _body(["a", "b", "x", "y"], {**MINE, **THEIRS})
    assert _ask(half, _view(MINE, MINE))
    one = _body(["a", "b", "c", "x"], {**MINE, **THEIRS})
    assert _ask(one, _view(MINE, MINE)) is None


@pytest.mark.parametrize("left", [[], ["a"], ["a", "b"]])
def test_the_user_deleting_most_or_all_nodes_passes(left):
    assert _ask(_body(left, MINE), _view(MINE, MINE)) is None
    assert _ask(_body(left, MINE, base=list(MINE)), None) is None


def test_the_undo_of_a_large_paste_passes():
    pasted = [f"p{i}" for i in range(8)]
    disk = [*MINE, *pasted]
    # Not pushed yet (no ids), and pushed since (ids): both are plain deletes.
    assert _ask(_body(list(MINE), MINE), _view(disk, MINE), disk=disk) is None
    ids = {**MINE, **{p: f"id-{p}" for p in pasted}}
    assert _ask(_body(list(MINE), MINE), _view(disk, ids), disk=disk, ids=ids) is None


def test_a_paste_from_another_canvas_passes_even_over_a_cleared_canvas():
    # Pasted UDFs are new here: no server id, so they are nobody else's.
    assert _ask(_body([*MINE, "x", "y", "z"], MINE), _view(MINE, MINE)) is None
    assert _ask(_body(["x", "y", "z"], {}), _view(MINE, MINE)) is None


def test_a_udf_rename_passes_with_its_hint_and_without():
    renamed = {"a2" if n == "a" else n: i for n, i in MINE.items()}
    body = _body(list(renamed), renamed)
    # With the hint: disk and the view already carry the new name.
    hinted = rename_prev(_view(MINE, MINE), "a", "a2", "a2.py")
    assert _ask(body, hinted, disk=renamed, ids=renamed) is None
    # Without: the old name vanished, but its id is still in the snapshot.
    assert _ask(body, _view(MINE, MINE)) is None
    two = {"a": "id-a", "b": "id-b"}
    both = {"a2": "id-a", "b2": "id-b"}
    assert _ask(_body(list(both), both), _view(two, two), disk=two, ids=two) is None


def test_a_node_only_the_server_has_is_not_a_swap():
    # The frame hydrated from a server ahead of this clone, and the user
    # deleted one node: one unknown id arrives, half the canvas does not go.
    body = _body(["a", "b", "c", "s"], {**MINE, "s": "id-s"}, base=[*MINE, "s"])
    assert _ask(body, None) is None


def test_nodes_omitted_while_their_udfs_are_still_listed_are_not_deletes():
    # A stale closure on the frame: `apply_snapshot` defers these.
    body = _body(list(THEIRS), {**MINE, **THEIRS}, udfs=[*MINE, *THEIRS])
    assert _ask(body, _view(MINE, MINE)) is None


# -- the base ---------------------------------------------------------------

def test_a_first_snapshot_hydrated_from_another_canvas_is_refused():
    why = _ask(_body(list(THEIRS), THEIRS, base=list(THEIRS)), None)
    assert why and "hydrated another canvas" in why


def test_a_base_is_only_asked_of_a_generations_first_snapshot():
    # With a view the base is not what deletions are measured against.
    body = _body([*MINE, "x"], MINE, base=list(THEIRS))
    assert _ask(body, _view(MINE, MINE)) is None


def test_an_empty_canvas_first_snapshot_passes():
    assert _ask(_body(["n1"], {}, base=[]), None, disk=[], ids={}) is None
    assert _ask(_body([], {}, base=[]), None, disk=[], ids={}) is None
    # …and a frame that hydrated nodes this clone has no rows for yet.
    assert _ask(_body(list(THEIRS), THEIRS, base=list(THEIRS)), None, disk=[], ids={}) is None


def test_an_older_workbench_with_no_name_and_no_base_passes():
    # Nothing known before, so nothing is deleted: there is nothing to guard.
    assert _ask(_body(list(MINE), MINE), None) is None
    assert _ask(_body(["a", "b", "new"], MINE), None) is None


# -- through the manager and the route ----------------------------------------

def _rows(harness):
    doc = rtoml.loads((harness.clones / "alpha" / "canvas.toml").read_text())
    return [r["udfName"] for r in doc["canvas"]["nodes"]]


def _files(harness):
    return {p.name: p.read_bytes() for p in (harness.clones / "alpha").iterdir() if p.is_file()}


def _post(harness, gen, seq, body):
    return harness.client.post(
        "/api/canvases/snapshot",
        json={"env": ENV, "name": "alpha", "gen": gen, "seq": seq, "body": body, "frame": "A"},
        headers=GUARD)


def _log(m, action):
    return [e for e in list(m._log._events) if e["action"] == action]


def test_a_refused_snapshot_writes_nothing_and_the_next_edit_still_lands(m, harness):
    mine = {"a": "id-a", "b": "id-b"}
    cut = _hello(m, "A")
    first = _post(harness, 1, 1, {**_body(["a", "b"], mine, name="alpha"), "rev": cut["rev"]})
    assert first.status_code == 200 and first.json()["ok"], first.text
    before, rev, view = _files(harness), m.disk_rev, m._frame("A").embed_view

    res = _post(harness, 1, 2, _body(list(THEIRS), THEIRS))
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "foreign" and "not a snapshot of this canvas" in res.json()["error"]
    assert _files(harness) == before and m.disk_rev == rev
    assert m._frame("A").embed_view is view
    (line,) = _log(m, "foreign snapshot refused")
    assert line["ok"] is False and "2 of this canvas's 2" in line["detail"]
    assert "nothing written" in line["detail"]

    # A body that names another canvas: refused on the name alone.
    res = _post(harness, 1, 3, _body(["a", "b"], mine, name="beta"))
    assert res.status_code == 400 and res.json()["code"] == "foreign", res.text
    assert _files(harness) == before
    assert len(_log(m, "foreign snapshot refused")) == 2

    # The same pair again is asked again, not answered from memory as applied.
    assert _post(harness, 1, 2, _body(list(THEIRS), THEIRS)).status_code == 400

    # The canvas's own next edit applies as before: a new node, then the
    # user deleting everything but that one.
    ok = _post(harness, 1, 4, _body(["a", "b", "c"], mine, name="alpha"))
    assert ok.status_code == 200 and ok.json()["changed"], ok.text
    assert _rows(harness) == ["a", "b", "c"]
    ok = _post(harness, 1, 5, _body(["c"], mine, name="alpha"))
    assert ok.status_code == 200 and sorted(ok.json()["deleted"]) == ["a", "b"], ok.text
    assert _rows(harness) == ["c"]


def test_a_refused_first_post_of_a_new_generation_leaves_the_clone_as_it_was(m, harness):
    """Entering a new generation drops the rows of nodes the frame still owed
    a file for. A foreign snapshot that starts one is refused BEFORE that:
    the row, the frame's generation and what it owes all stay."""
    mine = {"a": "id-a", "b": "id-b"}
    cut = _hello(m, "A")
    first = _post(harness, 1, 1, {**_body(["a", "b", "n"], mine, name="alpha"), "rev": cut["rev"]})
    assert first.status_code == 200 and first.json()["ok"], first.text
    fr = m._frame("A")
    assert fr.fileless == {"n"} and "n" in _rows(harness)
    before, rev, view = _files(harness), m.disk_rev, fr.embed_view

    # A frame that re-hydrated on another canvas: its base shares nothing here.
    res = _post(harness, 2, 1, _body(list(THEIRS), THEIRS, base=list(THEIRS)))
    assert res.status_code == 400 and res.json()["code"] == "foreign", res.text
    assert _files(harness) == before and m.disk_rev == rev
    assert fr.embed_gen == 1 and fr.fileless == {"n"} and fr.embed_view is view

    # The frame's own next post of that generation is entered as before.
    ok = _post(harness, 2, 2, _body(["a", "b"], mine, name="alpha"))
    assert ok.status_code == 200 and ok.json()["ok"], ok.text
    assert fr.embed_gen == 2 and _rows(harness) == ["a", "b"]


def test_a_base_that_overlaps_only_the_rows_a_new_generation_drops_is_refused_first(m, harness):
    """The rows entering a new generation drops are not counted as the
    clone's when the first post is asked: a foreign base that shares only
    such a name is refused before the drop, not after it."""
    mine = {"a": "id-a", "b": "id-b"}
    cut = _hello(m, "A")
    first = _post(harness, 1, 1, {**_body(["a", "b", "n"], mine, name="alpha"), "rev": cut["rev"]})
    assert first.status_code == 200 and first.json()["ok"], first.text
    fr = m._frame("A")
    assert fr.fileless == {"n"}
    before, rev = _files(harness), m.disk_rev

    theirs = [*THEIRS, "n"]
    res = _post(harness, 2, 1, _body(theirs, THEIRS, base=theirs))
    assert res.status_code == 400 and res.json()["code"] == "foreign", res.text
    assert _files(harness) == before and m.disk_rev == rev
    assert fr.embed_gen == 1 and fr.fileless == {"n"}
