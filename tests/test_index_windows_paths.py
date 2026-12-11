"""The file index with Windows paths, asserted on any host.

The index keys everything on `norm` (index/ignore.py). On Windows that is the
app-wide canonical form, so a `C:/` root has to work as a prefix, a typed
lower-case drive has to find rows filed under the upper-case one, and a root
that is a whole drive must not double its slash. Path strings only: no scan of
a real drive is run here.
"""

import pytest

from fused_render.index import query
from fused_render.index.ignore import norm
from fused_render.paths import sql_prefix


@pytest.mark.parametrize("raw, want", [
    ("c:\\Users\\Me\\proj", "C:/Users/Me/proj"),
    ("C:\\Users\\Me\\proj", "C:/Users/Me/proj"),
    ("C:/Users/Me", "C:/Users/Me"),
    ("d:\\", "D:/"),
    ("\\\\srv\\share\\proj", "//srv/share/proj"),
    ("\\\\?\\C:\\long\\path", "C:/long/path"),
    ("rel\\ative", "rel/ative"),
])
def test_norm_on_windows_is_the_canonical_form(raw, want):
    assert norm(raw, windows=True) == want
    assert norm(want, windows=True) == want


def test_norm_off_windows_is_the_identity():
    for p in ("/home/u/a", "/home/u/we\\ird", "c:\\not\\a\\drive\\here", "//x/y"):
        assert norm(p, windows=False) == p


@pytest.mark.parametrize("root, stored, inside", [
    ("C:/", "C:/Users/me/a.py", True),
    ("C:/", "D:/Users/me/a.py", False),
    ("C:/Users/me", "C:/Users/me/proj/a.py", True),
    ("C:/Users/me", "C:/Users/me-old/a.py", False),
    ("c:\\Users\\me", "C:/Users/me/a.py", True),
    ("//srv/share", "//srv/share/a.py", True),
    ("//srv/share", "//srv/share2/a.py", False),
])
def test_a_windows_root_anchors_its_prefix_query(root, stored, inside):
    # The shape every index read uses: `dir = root OR dir LIKE '<prefix>%'`,
    # with the root restored from its rstripped form the way query.py does it.
    r = query._root_or_bare(norm(root, windows=True).rstrip("/"))
    prefix = r if r.endswith("/") else r + "/"
    assert prefix == sql_prefix(root)
    assert "//" not in prefix[2:], "a drive root must not double its slash"
    assert stored.startswith(prefix) is inside


def test_a_bare_drive_is_restored_to_its_root():
    assert query._root_or_bare("C:") == "C:/"
    assert query._root_or_bare("") == "/"
    assert query._root_or_bare("C:/Users") == "C:/Users"


def test_a_typed_lower_case_drive_walks_from_the_upper_case_root(monkeypatch):
    # `resolve_query` peels a drive path off the front of what was typed and
    # walks from the drive root. The root must be the canonical one, or the
    # base it returns misses every stored row.
    seen = []

    def fake_walk(start, rest, guard=None, token=None):
        seen.append((start, rest))
        return start.rstrip("/") + "/" + rest.rsplit("/", 1)[0], rest.rsplit("/", 1)[-1], True, None

    monkeypatch.setattr(query, "_walk_from", fake_walk)
    out = query.resolve_query("/tmp", "c:\\Users\\me\\rep")
    assert seen == [("C:/", "Users/me/rep")]
    assert out["base"] == "C:/Users/me"
