"""Experts an app owns (experts/owned.py): the entry page's meta line, pack, apply, the ownership guard and the
tombstones; and the skills-kept update of `expertfile` it rides on.

"Another Mac" is simulated on one store: the author's source expert is packed into the app, then deleted without a
tombstone (or un-owned), so the app's packed file is all that is left of it.
"""
from _experts_conftest import *  # noqa: F401,F403
import json
import os
import shutil
import threading
import urllib.error
import urllib.request

import pytest

from fused_render import app_id as app_identity
from fused_render.experts import expertfile, owned, package, store

PAGE = ('<!doctype html>\n<html><head>\n<meta charset="utf-8">\n<meta name="fused-app" />\n<title>Demo</title>\n'
        '</head><body>hi</body></html>\n')


@pytest.fixture(autouse=True)
def _idle(monkeypatch):
    monkeypatch.setattr(store, "live_runs", lambda home: [])


def make_app(tmp_path, name="demo", page=PAGE):
    d = tmp_path / name
    d.mkdir()
    (d / "index.html").write_bytes(page.encode())
    return str(d)


def skill(s, name, body="Do the thing."):
    path = os.path.join(s.home, ".claude", "skills", name, "SKILL.md")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(f"---\nname: {name}\ndescription: {name} things\n---\n{body}\n")


def skills_of(s):
    return sorted(os.listdir(os.path.join(s.home, ".claude", "skills")))


def lineage(d):
    return [s for s in store.all() if expertfile._origin(s.home).get("expert_id") == d]


def authored(tmp_path, *skill_names):
    """An app whose source expert is linked and packed; answers (app dir, app id, declared id, source)."""
    app = make_app(tmp_path)
    src = store.create("Canvas", "Fused canvases")
    for n in skill_names:
        skill(src, n)
    out = owned.link(app, src.id)
    assert owned.pack(app)["written"] == [os.path.join(app, owned.packed_name(src.id))]
    return app, out["app"], src.id, store.get(src.id)


# ------------------------------------------------------------- the meta line ---
def test_link_names_the_expert_once_and_unlink_puts_the_page_back(tmp_path):
    app = make_app(tmp_path)
    s = store.create("Canvas", "Fused canvases")
    out = owned.link(app, s.id)
    aid = app_identity.app_id(os.path.join(app, "index.html"))
    assert out == {"ok": True, "declared": s.id, "app": aid, "app_dir": app, "expert": {"id": s.id, "name": "Canvas"}}
    stamped = open(os.path.join(app, "index.html")).read()
    assert f'<meta name="fused-app-expert" content="{s.id}" />' in stamped
    assert owned.declared(app) == [s.id] and owned.app_id_of(app) == aid
    s = store.get(s.id)
    assert s.app == aid and s.folder == app and owned.local(aid, s.id).id == s.id
    assert owned.link(app, s.id)["declared"] == s.id  # idempotent: no second line
    assert open(os.path.join(app, "index.html")).read() == stamped

    owned.unlink(app, s.id)
    page = open(os.path.join(app, "index.html")).read()
    assert owned.declared(app) == [] and store.get(s.id).app == "" and store.get(s.id).folder == app
    assert page.replace(f'\n<meta name="fused-app-id" content="{aid}" />', "") == PAGE  # only the id stamp stays
    owned.unlink(app, s.id)  # nothing to take out: nothing written
    assert open(os.path.join(app, "index.html")).read() == page


def test_a_crlf_page_keeps_its_line_endings(tmp_path):
    # Stamped already: `app_id.stamp_entry` (not this module) writes a page back with plain line breaks.
    page = PAGE.replace("<title>", '<meta name="fused-app-id" content="demo-0badc0de" />\n<title>')
    app = make_app(tmp_path, page=page.replace("\n", "\r\n"))
    s = store.create("Canvas", "Fused canvases")
    owned.link(app, s.id)
    raw = open(os.path.join(app, "index.html"), "rb").read()
    assert b"\r\n" in raw and b"\n" not in raw.replace(b"\r\n", b"") and owned.declared(app) == [s.id]


def test_link_refuses_what_is_not_its_to_take(tmp_path):
    a, b = make_app(tmp_path, "a"), make_app(tmp_path, "b")
    (tmp_path / "plain").mkdir()
    s = store.create("Canvas", "Fused canvases")
    with pytest.raises(owned.Refused):
        owned.link(str(tmp_path / "plain"), s.id)
    with pytest.raises(owned.Refused):
        owned.link(a, "nope")
    owned.link(a, s.id)
    with pytest.raises(owned.Refused, match="another app"):
        owned.link(b, s.id)
    assert owned.declared(b) == [] and store.get(s.id).app == owned.app_id_of(a)
    with pytest.raises(owned.Refused):
        owned.unlink(a, "../index")  # an id is joined into a file name


# --------------------------------------------------------------------- pack ---
def test_pack_writes_once_names_the_declared_lineage_and_never_memory(tmp_path):
    app, aid, d, src = authored(tmp_path, "draw")
    with open(os.path.join(src.home, "memory.md"), "w") as f:
        f.write("private\n")
    path = os.path.join(app, owned.packed_name(d))
    before = open(path, "rb").read()
    out = owned.pack(app)
    assert out == {"written": [], "included": [{"id": d, "name": "Canvas", "skills": 1}], "refused": []}
    assert open(path, "rb").read() == before  # same content: the file (and its exported_at) is left alone
    idx = expertfile._index(path)
    assert idx["origin"]["expert_id"] == d and idx["memory"] is False
    assert expertfile.container.find(idx, "memory.md") is None
    store.update(d, name="Canvasser")  # a rename alone is a change
    assert owned.pack(app)["written"] == [path]


def test_pack_refuses_a_secret_and_leaves_the_file_alone(tmp_path):
    app, aid, d, src = authored(tmp_path, "draw")
    path = os.path.join(app, owned.packed_name(d))
    before = open(path, "rb").read()
    skill(src, "keys", "token = ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")
    out = owned.pack(app)
    assert out["written"] == [] and out["included"] == [] and [r["id"] for r in out["refused"]] == [d]
    assert open(path, "rb").read() == before


def test_pack_leaves_a_file_this_mac_has_no_expert_for(tmp_path):
    app, aid, d, src = authored(tmp_path)
    store.delete(d, tombstone=False)
    path = os.path.join(app, owned.packed_name(d))
    before = open(path, "rb").read()
    out = owned.pack(app)
    assert out["written"] == [] and out["included"] == [{"id": d, "name": "Canvas", "skills": 0}]
    assert open(path, "rb").read() == before


def test_an_installed_copy_never_packs(tmp_path):
    """Item 1: a recipient's Export must not rewrite the author's file from their installed copy."""
    app, aid, d, src = authored(tmp_path, "draw")
    store.delete(d, tombstone=False)  # "another Mac"
    path = os.path.join(app, owned.packed_name(d))
    before = open(path, "rb").read()
    mine = store.get(owned.apply(app)[0]["id"])
    sha = expertfile._origin(mine.home)["applied_sha"]
    skill(mine, "draw", "The recipient's own edit.")
    store.update(mine.id, about="Mine now")
    out = owned.pack(app)
    assert out == {"written": [], "included": [{"id": d, "name": "Canvas", "skills": 1}], "refused": []}
    assert open(path, "rb").read() == before and expertfile._origin(mine.home)["applied_sha"] == sha
    assert owned.apply(app) == [{"declared": d, "state": "ready", "id": mine.id}]  # nothing reads as an update


def test_pack_from_a_second_folder_of_the_app_writes_nothing(tmp_path):
    """Item 1: a hand copy (or a Try or Community copy) of the author's own app is not the expert's home."""
    app, aid, d, src = authored(tmp_path, "draw")
    copy = make_app(tmp_path, "copy", open(os.path.join(app, "index.html")).read())
    assert owned.app_id_of(copy) == aid and owned.declared(copy) == [d]
    assert owned.pack(copy) == {"written": [], "included": [], "refused": []}
    assert not os.path.exists(os.path.join(copy, owned.packed_name(d)))
    assert [(r["state"], r["source"]) for r in owned.resolve(copy)] == [("ready", False)]
    assert [(r["state"], r["source"]) for r in owned.resolve(app)] == [("ready", True)]
    with pytest.raises(owned.Refused, match="another copy of this app"):
        owned.link(copy, d)
    owned.unlink(copy, d)  # from a copy: the line leaves the copy, the expert stays its home's
    assert owned.declared(copy) == [] and owned.declared(app) == [d] and store.get(d).app == aid
    assert owned.is_home(store.get(d), app)
    copy2 = make_app(tmp_path, "copy2", open(os.path.join(app, "index.html")).read())
    # The home gone (the app moved): the copy names the expert, so it adopts it and packs from then on.
    shutil.rmtree(app)
    assert owned.pack(copy2)["written"] == [os.path.join(copy2, owned.packed_name(d))]
    assert owned.is_home(store.get(d), copy2)


def test_a_link_records_the_home_and_keeps_a_folder_it_has(tmp_path):
    app = make_app(tmp_path)
    s = store.create("Canvas", "Fused canvases", str(tmp_path))
    owned.link(app, s.id)
    s = store.get(s.id)
    assert s.folder == str(tmp_path) and owned.home_of(s) == os.path.realpath(app)
    assert expertfile._origin(s.home)["app_dir"] == os.path.realpath(app)


def test_a_refusal_says_when_an_earlier_version_still_travels(tmp_path):
    app, aid, d, src = authored(tmp_path, "draw")
    skill(src, "keys", "token = ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")
    row = owned.pack(app)["refused"][0]
    assert row["stale"] is True and row["why"].endswith(". An earlier version of it still travels with the app")
    os.unlink(os.path.join(app, owned.packed_name(d)))
    row = owned.pack(app)["refused"][0]
    assert row["stale"] is False and "earlier version" not in row["why"]


def test_at_most_max_applied_experts_with_a_file_are_applied(tmp_path, monkeypatch):
    """Item 4: filtered to ids with a packed file first, then capped; the rest are an error, never pending."""
    assert owned.applied_ids(["a", "b", "c", "e"], lambda x: x != "a") == ["b", "c", "e"]
    monkeypatch.setattr(owned, "MAX_APPLIED", 1)
    assert owned.applied_ids(["a", "b", "c"], lambda x: x != "a") == ["b"]
    app = make_app(tmp_path)
    one, two = store.create("One", "First"), store.create("Two", "Second")
    owned.link(app, one.id)
    with pytest.raises(owned.Refused, match="at most 1"):
        owned.link(app, two.id)
    monkeypatch.setattr(owned, "MAX_APPLIED", 2)
    owned.link(app, two.id)
    owned.pack(app)
    for s in (one, two):
        store.delete(s.id, tombstone=False)
    monkeypatch.setattr(owned, "MAX_APPLIED", 1)
    rows = owned.apply(app)
    assert rows[0]["installed"] and rows[1] == {"declared": two.id, "state": "missing",
                                                 "error": "the app names more than 1 experts"}
    res = owned.resolve(app)
    assert [r["state"] for r in res] == ["ready", "missing"] and "more than 1" in res[1]["error"]


# -------------------------------------------------------------------- apply ---
def test_apply_installs_once_on_the_default_agent_then_skips_then_updates_keeping_local_skills(tmp_path, monkeypatch):
    app, aid, d, src = authored(tmp_path, "draw", "old")
    store.update(d, model="opus")
    owned.pack(app)
    v1 = open(os.path.join(app, owned.packed_name(d)), "rb").read()
    skill(store.get(d), "draw", "Draw it better.")
    shutil.rmtree(os.path.join(src.home, ".claude", "skills", "old"))
    owned.pack(app)
    v2 = open(os.path.join(app, owned.packed_name(d)), "rb").read()
    store.delete(d, tombstone=False)  # "another Mac": only the app's file is left
    path = os.path.join(app, owned.packed_name(d))
    with open(path, "wb") as f:
        f.write(v1)

    rows = owned.apply(app)
    assert [r["state"] for r in rows] == ["ready"] and rows[0]["installed"]
    new = store.get(rows[0]["id"])
    assert new.id != d and new.app == aid and new.folder == ""  # apply never sets the folder
    assert new.model == store.default_model(new.backend)  # the user's default agent, not the package's "opus"
    assert owned.local(aid, d).id == new.id and skills_of(new) == ["draw", "old"]
    assert owned.apply(app) == [{"declared": d, "state": "ready", "id": new.id}]  # same sha: nothing

    skill(new, "mine")  # written here: neither an edit of the package nor something an update replaces
    idx = expertfile._index(path)
    m = expertfile._manifest(path, idx)
    subject = expertfile._text(expertfile._member(path, idx, expertfile.SUBJECT, 1 << 20)).strip()
    assert expertfile._disk_digest(new) == expertfile._package_digest(idx, m, subject, expertfile._layout(idx))
    with open(path, "wb") as f:
        f.write(v2)
    monkeypatch.setattr(expertfile, "_busy", lambda s: True)
    assert owned.apply(app) == [{"declared": d, "state": "pending", "id": new.id}]  # never forced
    monkeypatch.setattr(expertfile, "_busy", lambda s: False)
    assert owned.apply(app) == [{"declared": d, "state": "ready", "id": new.id, "updated": True}]
    new = store.get(new.id)
    assert skills_of(new) == ["draw", "mine"]  # the package's "old" went, "mine" stayed
    assert "Draw it better." in open(os.path.join(new.home, ".claude", "skills", "draw", "SKILL.md")).read()
    assert len(lineage(d)) == 1 and owned.apply(app)[0] == {"declared": d, "state": "ready", "id": new.id}


def _two_folders(tmp_path):
    """The app (v1 packed) and a hand copy of it (same app id and declared id, v2 packed); the source is gone."""
    app, aid, d, src = authored(tmp_path, "draw")
    v1 = open(os.path.join(app, owned.packed_name(d)), "rb").read()
    skill(store.get(d), "draw", "Version two.")
    owned.pack(app)
    v2 = open(os.path.join(app, owned.packed_name(d)), "rb").read()
    store.delete(d, tombstone=False)
    with open(os.path.join(app, owned.packed_name(d)), "wb") as f:
        f.write(v1)
    copy = make_app(tmp_path, "copy", open(os.path.join(app, "index.html")).read())
    with open(os.path.join(copy, owned.packed_name(d)), "wb") as f:
        f.write(v2)
    return app, copy, aid, d


def draw_text(s):
    return open(os.path.join(s.home, ".claude", "skills", "draw", "SKILL.md")).read()


def test_one_folder_is_the_home_of_an_installed_expert(tmp_path):
    """Item 2: another folder with the same app id and declared id never updates it."""
    app, copy, aid, d = _two_folders(tmp_path)
    mine = store.get(owned.apply(app)[0]["id"])
    assert expertfile._origin(mine.home)["app_dir"] == os.path.realpath(app)
    assert owned.is_home(mine, app) and not owned.is_home(mine, copy) and owned.home_of(mine) == os.path.realpath(app)
    assert owned.apply(copy) == [{"declared": d, "state": "ready", "id": mine.id}]
    assert "Version two." not in draw_text(store.get(mine.id))
    assert expertfile._origin(mine.home)["app_dir"] == os.path.realpath(app)
    assert owned.apply(app) == [{"declared": d, "state": "ready", "id": mine.id}]  # no flip back and forth
    assert len(lineage(d)) == 1


@pytest.mark.parametrize("gone", ["deleted", "undeclared"])
def test_a_folder_adopts_the_expert_when_its_home_is_gone(tmp_path, gone):
    app, copy, aid, d = _two_folders(tmp_path)
    mine = store.get(owned.apply(app)[0]["id"])
    if gone == "deleted":
        shutil.rmtree(app)
    else:
        assert owned._remove(os.path.join(app, "index.html"), d)
    assert owned.apply(copy) == [{"declared": d, "state": "ready", "id": mine.id, "updated": True}]
    assert "Version two." in draw_text(store.get(mine.id))
    assert expertfile._origin(mine.home)["app_dir"] == os.path.realpath(copy)


def test_an_expert_with_no_home_recorded_adopts_the_first_caller(tmp_path):
    app, copy, aid, d = _two_folders(tmp_path)
    mine = store.get(owned.apply(app)[0]["id"])
    origin = expertfile._origin(mine.home)
    origin.pop("app_dir")
    with open(expertfile._origin_path(mine.home), "w") as f:
        json.dump(origin, f)
    assert owned.home_of(mine) is None
    assert owned.apply(copy)[0].get("updated") is True
    assert expertfile._origin(mine.home)["app_dir"] == os.path.realpath(copy)
    assert owned.apply(app) == [{"declared": d, "state": "ready", "id": mine.id}]  # the copy is its home now


def test_the_older_key_is_read_and_rewritten_as_the_one_key(tmp_path):
    app, copy, aid, d = _two_folders(tmp_path)
    mine = store.get(owned.apply(app)[0]["id"])
    origin = expertfile._origin(mine.home)
    origin["applied_from"] = origin.pop("app_dir")
    with open(expertfile._origin_path(mine.home), "w") as f:
        json.dump(origin, f)
    assert owned.is_home(mine, app) and owned.apply(copy) == [{"declared": d, "state": "ready", "id": mine.id}]
    owned.apply(app)
    origin = expertfile._origin(mine.home)
    assert origin["app_dir"] == os.path.realpath(app) and "applied_from" not in origin


def test_is_home_compares_folders_not_spellings(tmp_path):
    app, aid, d, src = authored(tmp_path)
    assert owned.is_home(src, app) and owned.is_home(src, os.path.realpath(app))
    assert owned.is_home(src, app + os.sep + ".")
    link = tmp_path / "alias"
    os.symlink(app, link)
    assert owned.is_home(src, str(link)) and not owned.is_home(src, str(tmp_path))


def test_the_source_mac_is_never_applied_onto(tmp_path):
    app, aid, d, src = authored(tmp_path, "draw")
    skill(src, "draw", "Edited here, not packed yet.")
    assert owned.apply(app) == [{"declared": d, "state": "ready", "id": d}]
    assert "Edited here" in open(os.path.join(src.home, ".claude", "skills", "draw", "SKILL.md")).read()
    assert lineage(d) == []


def test_an_expert_the_app_does_not_own_is_never_claimed(tmp_path):
    """M1: the user's own expert with the declared id, and another of its lineage, are left alone."""
    app, aid, d, src = authored(tmp_path, "draw")
    store.update(d, app="")  # the source, no longer the app's
    theirs = expertfile.install(os.path.join(app, owned.packed_name(d)), memory=False)  # the user's own copy
    rows = owned.apply(app)
    assert rows[0]["state"] == "ready" and rows[0]["installed"] and rows[0]["id"] not in (d, theirs["id"])
    assert store.get(d).app == "" and store.get(theirs["id"]).app == ""
    assert owned.local(aid, d).id == rows[0]["id"]


def test_a_packed_file_of_another_lineage_is_refused(tmp_path):
    app, aid, d, src = authored(tmp_path)
    other = store.create("Other", "Something else")
    package.write_to(other.id, os.path.join(app, owned.packed_name(d)), origin_id=other.id)
    store.delete(d, tombstone=False)
    rows = owned.apply(app)
    assert rows[0]["state"] == "missing" and "not the expert the app names" in rows[0]["error"]
    assert [s.id for s in store.all()] == [other.id]


def test_two_applies_at_once_install_once(tmp_path):
    app, aid, d, src = authored(tmp_path)
    store.delete(d, tombstone=False)
    start = threading.Barrier(2)
    got = []

    def go():
        start.wait()
        got.append(owned.apply(app)[0])

    threads = [threading.Thread(target=go) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(lineage(d)) == 1 and sorted(bool(r.get("installed")) for r in got) == [False, True]


# --------------------------------------------------------------- tombstones ---
def test_a_deleted_expert_stays_deleted_until_restored(tmp_path):
    app, aid, d, src = authored(tmp_path)
    store.delete(d, tombstone=False)  # "another Mac"
    installed = owned.apply(app)[0]["id"]
    store.delete(installed)  # the app's installed copy: tombstoned under its lineage
    assert owned.tombstoned(d) and os.path.isfile(os.path.join(app, owned.packed_name(d)))  # the app keeps its file
    assert owned.apply(app) == [{"declared": d, "state": "removed"}] and lineage(d) == []
    assert [r["state"] for r in owned.resolve(app)] == ["removed"]
    with pytest.raises(owned.Refused):
        owned.restore(app, "someone-else")
    row = owned.restore(app, d)
    assert row["state"] == "ready" and row["name"] == "Canvas" and not owned.tombstoned(d)
    store.delete(lineage(d)[0].id)
    assert owned.tombstoned(d) and owned.apply(app)[0]["state"] == "removed"


def test_deleting_the_source_takes_it_out_of_its_app(tmp_path):
    """Item 5: the author deletes the expert; the app stops carrying it, and the tombstone stays."""
    app, aid, d, src = authored(tmp_path)
    store.delete(d)
    assert owned.declared(app) == [] and not os.path.exists(os.path.join(app, owned.packed_name(d)))
    assert owned.tombstoned(d) and owned.resolve(app) == [] and owned.pack(app)["included"] == []
    assert owned.app_id_of(app) == aid  # only the expert's own line went


def test_deleting_a_source_whose_folder_points_elsewhere_still_unships_from_its_home(tmp_path):
    app, aid, d, src = authored(tmp_path)
    store.update(d, folder=str(tmp_path))  # `folder` is not the app: the recorded home is what counts
    copy = make_app(tmp_path, "copy", open(os.path.join(app, "index.html")).read())
    shutil.copy(os.path.join(app, owned.packed_name(d)), copy)
    store.delete(d)
    assert owned.declared(app) == [] and not os.path.exists(os.path.join(app, owned.packed_name(d)))
    # A hand copy of the app is not the expert's home: it keeps what it has.
    assert owned.declared(copy) == [d] and os.path.isfile(os.path.join(copy, owned.packed_name(d)))


def test_a_busy_id_never_stalls_the_delete_and_the_app_reads_removed(tmp_path, monkeypatch):
    """The packed file goes whatever happens to the meta line; a line left names a removed expert with no file."""
    app, aid, d, src = authored(tmp_path)
    monkeypatch.setattr(owned, "UNSHIP_WAIT_S", 0)
    lock = owned._lock(d)
    lock.acquire()
    try:
        store.delete(d)
    finally:
        lock.release()
    assert owned.declared(app) == [d] and not os.path.exists(os.path.join(app, owned.packed_name(d)))
    assert [(r["state"], r["packed"]) for r in owned.resolve(app)] == [("removed", False)]


def test_restore_after_a_source_delete_installs_no_copy(tmp_path, monkeypatch):
    """Item 4: a packed file left in the app (the meta line stayed, the file came back) never installs a copy over
    the author's own lineage on the Mac the source lived on, even after Restore."""
    app, aid, d, src = authored(tmp_path)
    packed = open(os.path.join(app, owned.packed_name(d)), "rb").read()
    monkeypatch.setattr(owned, "UNSHIP_WAIT_S", 0)
    with owned._lock(d):
        store.delete(d)
    with open(os.path.join(app, owned.packed_name(d)), "wb") as f:
        f.write(packed)  # a `git checkout` put it back
    assert owned.apply(app) == [{"declared": d, "state": "removed"}]
    row = owned.restore(app, d)
    assert (row["state"], row["packed"], row["error"]) == ("missing", True, owned.SOURCE_DELETED)
    assert not owned.tombstoned(d) and lineage(d) == [] and store.all() == []
    assert owned.apply(app)[0]["state"] == "missing" and store.all() == []


def test_a_tombstone_counts_only_for_its_app(tmp_path):
    app, aid, d, src = authored(tmp_path)
    store.delete(d, tombstone=False)
    store.delete(owned.apply(app)[0]["id"])  # the app's expert, deleted: tombstoned for this app
    other = make_app(tmp_path, "copy")
    shutil.copy(os.path.join(app, owned.packed_name(d)), other)
    with open(os.path.join(other, "index.html"), "w") as f:
        f.write(PAGE.replace("<title>", f'<meta name="fused-app-id" content="copy-0badc0de" />\n'
                                        f'<meta name="fused-app-expert" content="{d}" />\n<title>'))
    rows = owned.apply(other)
    assert rows[0]["state"] == "ready" and rows[0]["installed"]
    store.delete(rows[0]["id"])  # the copy's expert too: the original's tombstone stands beside the copy's
    assert owned.apply(app)[0]["state"] == "removed" and owned.apply(other)[0]["state"] == "removed"
    owned.forget_app("copy-0badc0de", remove=False)
    assert owned.apply(app)[0]["state"] == "removed" and owned.tombstoned(d)


def test_forget_app_keeps_or_removes_without_a_tombstone(tmp_path):
    app, aid, d, src = authored(tmp_path)
    store.delete(d, tombstone=False)
    owned.apply(app)
    kept = owned.forget_app(aid, remove=False)
    assert [r["removed"] for r in kept] == [False] and store.get(kept[0]["id"]).app == ""
    assert owned.owned_by(aid) == []
    store.delete(kept[0]["id"])  # no longer the app's: no tombstone
    assert not owned.tombstoned(d)
    owned.apply(app)
    gone = owned.forget_app(aid, remove=True)
    assert [r["removed"] for r in gone] == [True] and not owned.tombstoned(d) and lineage(d) == []


def test_resolve_states(tmp_path, monkeypatch):
    app, aid, d, src = authored(tmp_path)
    assert [(r["state"], r["expert"]["id"], r["expert"]["owner"], r["source"], r["packed"], r["error"])
            for r in owned.resolve(app)] == [("ready", d, {"app_id": aid}, True, True, None)]
    store.delete(d, tombstone=False)
    assert [(r["state"], r["name"], r["source"], r["packed"], r["error"]) for r in owned.resolve(app)] == [
        ("pending", "Canvas", False, True, None)]
    os.unlink(os.path.join(app, owned.packed_name(d)))
    assert [(r["state"], r["packed"], r["error"]) for r in owned.resolve(app)] == [("missing", False, None)]
    monkeypatch.setenv("FUSED_RENDER_EXPERTS", "0")
    assert [r["state"] for r in owned.resolve(app)] == ["off"] and owned.apply(app) == [
        {"declared": d, "state": "off"}]


def test_a_failed_apply_is_missing_with_its_error_never_pending_forever(tmp_path, monkeypatch):
    """Item 3: `pending` only while apply has not failed on the file; a later success clears the error."""
    app, aid, d, src = authored(tmp_path)
    store.delete(d, tombstone=False)

    def broken(*a, **k):
        raise OSError("the disk is full")
    real = expertfile.install
    monkeypatch.setattr(expertfile, "install", broken)
    assert owned.apply(app)[0]["state"] == "missing"
    row = owned.resolve(app)[0]
    assert (row["state"], row["packed"]) == ("missing", True)
    assert row["error"] == "The app's expert could not be installed: the disk is full."
    monkeypatch.setattr(expertfile, "install", real)
    installed = owned.apply(app)[0]["id"]
    assert owned.resolve(app)[0]["state"] == "ready"
    store.delete(installed, tombstone=False)
    assert [(r["state"], r["error"]) for r in owned.resolve(app)] == [("pending", None)]  # the success cleared it


def test_an_install_taken_back_is_not_retried_for_the_same_file(tmp_path, monkeypatch):
    """Item 12: a failure that repeats makes one home (then trashed), not one per open, until the file changes or
    the user restores."""
    app, aid, d, src = authored(tmp_path)
    store.delete(d, tombstone=False)
    made = []
    real_set = expertfile._origin_set

    def broken(home, **fields):
        if "applied_sha" in fields:
            made.append(home)
            raise OSError("the disk is full")
        return real_set(home, **fields)
    monkeypatch.setattr(expertfile, "_origin_set", broken)
    for _ in range(3):
        rows = owned.apply(app)
        assert rows == [{"declared": d, "state": "missing", "error": "the disk is full"}]
    assert len(made) == 1 and store.all() == []
    assert owned.resolve(app)[0]["error"] == "The app's expert could not be installed: the disk is full."
    monkeypatch.setattr(expertfile, "_origin_set", real_set)
    assert owned.apply(app)[0]["state"] == "missing" and store.all() == []  # still the same file
    assert owned.restore(app, d)["state"] == "ready" and len(made) == 1


def test_a_packed_file_of_another_expert_reads_missing_with_a_sentence(tmp_path):
    app, aid, d, src = authored(tmp_path)
    other = store.create("Other", "Something else")
    package.write_to(other.id, os.path.join(app, owned.packed_name(d)), origin_id=other.id)
    store.delete(d, tombstone=False)
    row = owned.resolve(app)[0]
    assert (row["state"], row["packed"], row["name"]) == ("missing", False, None)
    assert row["error"] == "The app's packed expert file is a different expert than the one its page names."


def test_restore_and_unlink_clear_a_recorded_error(tmp_path, monkeypatch):
    app, aid, d, src = authored(tmp_path)
    store.delete(d, tombstone=False)
    owned._error_set(app, d, "The app's expert could not be installed: earlier.")
    assert owned.resolve(app)[0]["state"] == "missing"
    assert owned.restore(app, d)["state"] == "ready"
    owned._error_set(app, d, "stale")
    owned.unlink(app, d)
    assert owned._error_of(app, d) is None


# ------------------------------------------------------------------- routes ---
def req(client, method, path, body=None, headers=None):
    h = {"Content-Type": "application/json", "X-Fused": "1", **(headers or {})}
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(client.base + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def test_the_page_door_reads_and_restores_its_own_app_only(client, tmp_path):
    from urllib.parse import quote

    app = make_app(tmp_path)
    page = {"X-Fused-Page": quote(os.path.join(app, "index.html"))}
    st, out = req(client, "POST", "/api/experts/owned/create", {"app": app, "name": "Canvas", "about": "Canvases"})
    assert st == 200 and out["experts"][0]["state"] == "ready", out
    d = out["declared"]
    st, out = req(client, "GET", "/api/experts/owned", headers=page)
    assert st == 200 and [r["declared"] for r in out["experts"]] == [d]
    other = make_app(tmp_path, "other")
    st, out = req(client, "GET", "/api/experts/owned?app=" + quote(other), headers=page)
    assert [r["declared"] for r in out["experts"]] == [d]  # the header wins over ?app=
    assert req(client, "POST", "/api/experts/owned/unlink", {"app": app, "expert": d}, page)[0] == 403
    assert req(client, "POST", "/api/experts/owned/pack", {"app": app}, page)[0] == 403
    st, out = req(client, "POST", "/api/experts/owned/restore", {"app": other, "expert": d}, page)
    assert st == 200 and out["expert"]["state"] == "ready"
    st, rows = req(client, "GET", "/api/experts")
    assert [(r["app"], r["app_name"]) for r in rows] == [(owned.app_id_of(app), "demo")]
    st, out = req(client, "POST", "/api/experts/owned/create", {"app": other, "name": "Canvas", "about": "x"})
    assert st == 409 and len(store.all()) == 1  # a taken name creates nothing
