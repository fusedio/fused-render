"""Copy site data into a browser profile (shell/browser_sitedata_copy.py):
reading a Chrome profile's history and autofill, and writing them into an
engine store's SQLite files. Real SQLite throughout; no Chrome, no engine."""
import os
import sqlite3

import pytest

from fused_render.shell import browser_sitedata_copy as sd


def _history_db(path, urls, visits):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE urls(id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR, "
                "visit_count INTEGER DEFAULT 0 NOT NULL, typed_count INTEGER DEFAULT 0 NOT NULL, "
                "last_visit_time INTEGER NOT NULL, hidden INTEGER DEFAULT 0 NOT NULL)")
    con.execute("CREATE TABLE visits(id INTEGER PRIMARY KEY AUTOINCREMENT, url INTEGER NOT NULL, "
                "visit_time INTEGER NOT NULL, from_visit INTEGER, transition INTEGER DEFAULT 0 NOT NULL, "
                "visit_duration INTEGER DEFAULT 0 NOT NULL, opener_visit INTEGER)")
    for u in urls:
        con.execute("INSERT INTO urls (id,url,title,visit_count,typed_count,last_visit_time,hidden) "
                    "VALUES (:id,:url,:title,:vc,:tc,:lvt,:h)", {"title": "", "vc": 1, "tc": 0, "h": 0, **u})
    for v in visits:
        con.execute("INSERT INTO visits (url,visit_time,transition,from_visit,opener_visit) "
                    "VALUES (:url,:vt,:tr,:fv,:ov)", {"tr": 0, "fv": None, "ov": None, **v})
    con.commit()
    con.close()


def _webdata_db(path, autofill):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE autofill (name VARCHAR, value VARCHAR, value_lower VARCHAR, "
                "date_created INTEGER DEFAULT 0, date_last_used INTEGER DEFAULT 0, count INTEGER DEFAULT 1, "
                "PRIMARY KEY (name, value))")
    for a in autofill:
        con.execute("INSERT INTO autofill (name,value,value_lower,date_created,date_last_used,count) "
                    "VALUES (:name,:value,:vl,:dc,:dlu,:c)",
                    {"vl": a["value"].lower(), "dc": 0, "dlu": 0, "c": 1, **a})
    con.commit()
    con.close()


# ---- reading ---------------------------------------------------------------------


def test_read_history_joins_visits_to_urls(tmp_path):
    prof = tmp_path / "Profile 1"
    _history_db(str(prof / "History"),
                urls=[{"id": 1, "url": "https://a.com/", "title": "A", "vc": 2, "tc": 1, "lvt": 1700},
                      {"id": 2, "url": "https://b.com/", "lvt": 1800}],
                visits=[{"url": 1, "vt": 1650}, {"url": 1, "vt": 1700}, {"url": 2, "vt": 1800}])
    out = sd.read_history(str(prof))
    assert len(out) == 3
    a = [r for r in out if r["url"] == "https://a.com/"]
    assert len(a) == 2 and a[0]["title"] == "A" and a[0]["visit_count"] == 2
    assert out[-1]["visit_time"] == 1800  # ordered by visit_time


def test_read_history_absent_or_empty(tmp_path):
    assert sd.read_history(str(tmp_path / "nope")) == []
    prof = tmp_path / "p"
    _history_db(str(prof / "History"), urls=[], visits=[])
    assert sd.read_history(str(prof)) == []


def test_read_autofill(tmp_path):
    prof = tmp_path / "Profile 1"
    _webdata_db(str(prof / "Web Data"), autofill=[{"name": "email", "value": "me@x.com"},
                                                  {"name": "q", "value": "hello"}])
    out = sd.read_autofill(str(prof))
    assert {(r["name"], r["value"]) for r in out} == {("email", "me@x.com"), ("q", "hello")}


def test_read_copy_removes_its_temp(tmp_path, monkeypatch):
    prof = tmp_path / "Profile 1"
    _history_db(str(prof / "History"), urls=[{"id": 1, "url": "https://a.com/", "lvt": 1}], visits=[{"url": 1, "vt": 1}])
    td = tmp_path / "t"
    td.mkdir()
    monkeypatch.setattr(sd.tempfile, "tempdir", str(td))
    sd.read_history(str(prof))
    assert os.listdir(td) == []


# ---- writing ---------------------------------------------------------------------


def test_import_history_adds_visits_and_merges_urls(tmp_path):
    store = tmp_path / "store"
    _history_db(str(store / "History"),
                urls=[{"id": 1, "url": "https://a.com/", "vc": 1, "tc": 0, "lvt": 1000}],
                visits=[{"url": 1, "vt": 1000}])
    rows = [
        {"url": "https://a.com/", "title": "A", "visit_count": 5, "typed_count": 2, "last_visit_time": 2000,
         "hidden": 0, "visit_time": 1500, "transition": 0},  # existing url -> merge, new visit
        {"url": "https://new.com/", "title": "New", "visit_count": 1, "typed_count": 0, "last_visit_time": 2100,
         "hidden": 0, "visit_time": 2100, "transition": 0},  # new url + visit
    ]
    added = sd.import_history(str(store), rows)
    assert added == 2
    con = sqlite3.connect(str(store / "History"))
    a = con.execute("SELECT visit_count, typed_count, last_visit_time FROM urls WHERE url='https://a.com/'").fetchone()
    assert a == (5, 2, 2000)  # took the higher counts / later time
    assert con.execute("SELECT COUNT(*) FROM visits").fetchone()[0] == 3
    assert con.execute("SELECT COUNT(*) FROM urls").fetchone()[0] == 2
    # Imported visits carry no dangling from_visit/opener_visit.
    assert con.execute("SELECT COUNT(*) FROM visits WHERE from_visit IS NOT NULL").fetchone()[0] == 0
    con.close()


def test_import_history_is_idempotent_on_same_visit(tmp_path):
    store = tmp_path / "store"
    _history_db(str(store / "History"), urls=[], visits=[])
    rows = [{"url": "https://a.com/", "visit_time": 1500, "transition": 0, "visit_count": 1, "last_visit_time": 1500}]
    assert sd.import_history(str(store), rows) == 1
    assert sd.import_history(str(store), rows) == 0  # same (url, visit_time): not duplicated
    con = sqlite3.connect(str(store / "History"))
    assert con.execute("SELECT COUNT(*) FROM visits").fetchone()[0] == 1
    con.close()


def test_import_history_without_a_store_is_refused(tmp_path):
    with pytest.raises(sd.Refused):
        sd.import_history(str(tmp_path / "empty"), [{"url": "https://a.com/", "visit_time": 1}])


def test_import_autofill_inserts_and_sums_counts(tmp_path):
    store = tmp_path / "store"
    _webdata_db(str(store / "Web Data"), autofill=[{"name": "email", "value": "me@x.com"}])  # count 1
    rows = [
        {"name": "email", "value": "me@x.com", "value_lower": "me@x.com", "date_created": 10,
         "date_last_used": 99, "count": 3},  # existing -> count 1+3, dates widen
        {"name": "q", "value": "hello", "value_lower": "hello", "date_created": 5, "date_last_used": 5, "count": 1},
    ]
    assert sd.import_autofill(str(store), rows) == 2
    con = sqlite3.connect(str(store / "Web Data"))
    e = con.execute("SELECT count, date_last_used FROM autofill WHERE name='email'").fetchone()
    assert e == (4, 99)
    assert con.execute("SELECT COUNT(*) FROM autofill").fetchone()[0] == 2
    con.close()


def test_import_autofill_skips_blank(tmp_path):
    store = tmp_path / "store"
    _webdata_db(str(store / "Web Data"), autofill=[])
    assert sd.import_autofill(str(store), [{"name": "", "value": "x"}, {"name": "a", "value": ""}]) == 0


# ---- the whole copy --------------------------------------------------------------


@pytest.fixture()
def ready(tmp_path, monkeypatch):
    """A chrome source, a target store, the engine happy, the store releasable."""
    from fused_render.bots import bot
    from fused_render.shell import browser_profiles as bp
    from fused_render.shell import browser_signin_copy as signin

    chrome = tmp_path / "Chrome"
    (chrome / "Profile 1").mkdir(parents=True, exist_ok=True)
    (chrome / "Profile 1" / "Preferences").write_text("{}")
    _history_db(str(chrome / "Profile 1" / "History"),
                urls=[{"id": 1, "url": "https://a.com/", "lvt": 10}], visits=[{"url": 1, "vt": 10}])
    _webdata_db(str(chrome / "Profile 1" / "Web Data"), autofill=[{"name": "email", "value": "me@x.com"}])
    store = tmp_path / "store"
    _history_db(str(store / "History"), urls=[], visits=[])
    _webdata_db(str(store / "Web Data"), autofill=[])
    monkeypatch.setattr(sd.sys, "platform", "darwin")
    monkeypatch.setattr(bot, "chrome_dir", lambda: str(chrome))
    monkeypatch.setattr(signin, "engine_problem", lambda: None)
    monkeypatch.setattr(signin, "profiles_problem", lambda: None)
    monkeypatch.setattr(bp, "get", lambda pid: {"id": "p1"} if pid == "p1" else None)
    monkeypatch.setattr(bp, "store_dir", lambda pid, *a: str(store))
    monkeypatch.setattr(bp, "_STORE_RELEASE", lambda path: True, raising=False)
    return store


def test_copy_imports_requested_items(ready):
    out = sd.copy("p1", "chrome", "Profile 1", ["history", "autofill"])
    assert out == {"history": 1, "autofill": 1}
    con = sqlite3.connect(str(ready / "History"))
    assert con.execute("SELECT COUNT(*) FROM visits").fetchone()[0] == 1
    con.close()


def test_copy_rejects_empty_or_bad_items(ready):
    with pytest.raises(sd.Refused):
        sd.copy("p1", "chrome", "Profile 1", [])
    with pytest.raises(sd.Refused):
        sd.copy("p1", "chrome", "Profile 1", ["passwords"])  # not in ITEMS


def test_copy_refuses_when_store_not_released(ready, monkeypatch):
    from fused_render.shell import browser_profiles as bp
    monkeypatch.setattr(bp, "_STORE_RELEASE", lambda path: False, raising=False)
    with pytest.raises(sd.Refused, match="tabs"):
        sd.copy("p1", "chrome", "Profile 1", ["history"])


def test_copy_unknown_profile_and_source(ready):
    with pytest.raises(sd.Refused) as e:
        sd.copy("nope", "chrome", "Profile 1", ["history"])
    assert e.value.status == 404
    with pytest.raises(sd.Refused) as e2:
        sd.copy("p1", "chrome", "../etc", ["history"])
    assert e2.value.status == 404


def test_read_history_skips_non_web_schemes(tmp_path):
    prof = tmp_path / "Profile 1"
    _history_db(str(prof / "History"),
                urls=[{"id": 1, "url": "https://ok.com/", "lvt": 1}, {"id": 2, "url": "javascript:alert(1)", "lvt": 2},
                      {"id": 3, "url": "file:///etc/passwd", "lvt": 3}, {"id": 4, "url": "http://ok2.com/", "lvt": 4}],
                visits=[{"url": 1, "vt": 1}, {"url": 2, "vt": 2}, {"url": 3, "vt": 3}, {"url": 4, "vt": 4}])
    urls = {r["url"] for r in sd.read_history(str(prof))}
    assert urls == {"https://ok.com/", "http://ok2.com/"}


def test_sitedata_stale_temp_dirs_swept(tmp_path, monkeypatch):
    monkeypatch.setattr(sd.tempfile, "tempdir", str(tmp_path))
    old = tmp_path / "fr-sitedata-old"
    old.mkdir()
    (old / "db").write_bytes(b"history-plaintext")
    import os as _os
    _os.utime(old, (1, 1))
    fresh = tmp_path / "fr-sitedata-new"
    fresh.mkdir()
    keep = tmp_path / "other"
    keep.mkdir()
    _os.utime(keep, (1, 1))
    assert sd.sweep_stale_temp(10_000) == 1
    assert sorted(p.name for p in tmp_path.iterdir()) == ["fr-sitedata-new", "other"]


def test_read_copy_cleans_temp_on_failure(tmp_path, monkeypatch):
    # A copy/connect failure must not leave plaintext behind.
    prof = tmp_path / "Profile 1"
    _history_db(str(prof / "History"), urls=[{"id": 1, "url": "https://a.com/", "lvt": 1}], visits=[{"url": 1, "vt": 1}])
    td = tmp_path / "t"
    td.mkdir()
    monkeypatch.setattr(sd.tempfile, "tempdir", str(td))
    monkeypatch.setattr(sd.sqlite3, "connect", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    import pytest as _pytest
    with _pytest.raises(RuntimeError):
        sd.read_history(str(prof))
    assert list(td.iterdir()) == []  # no fr-sitedata-* dir left
