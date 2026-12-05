import ast
import pathlib
import sys

import pytest

SHARED = pathlib.Path(__file__).resolve().parent.parent / "fused_render" / "templates" / "shared"
MODULES = sorted(SHARED.glob("*.py"))
SIBLINGS = {p.stem for p in MODULES}


def _imports(tree):
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            yield node, [a.name.split(".")[0] for a in node.names]
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            yield node, [node.module.split(".")[0]]


def _guarded(tree):
    return {id(n) for t in ast.walk(tree) if isinstance(t, ast.Try)
            for stmt in t.body for n in ast.walk(stmt)}


@pytest.mark.parametrize("path", MODULES, ids=lambda p: p.name)
def test_shared_module_imports(path):
    tree = ast.parse(path.read_text(encoding="utf-8"))
    guarded = _guarded(tree)
    for node, names in _imports(tree):
        for name in names:
            where = f"{path.name}:{node.lineno} imports {name}"
            assert name not in SIBLINGS, where + "; load a sibling by file path"
            assert (name in sys.stdlib_module_names or name == "__future__"
                    or id(node) in guarded), where + "; only the stdlib, or a guarded optional import"


