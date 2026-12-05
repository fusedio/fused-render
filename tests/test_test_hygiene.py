import ast
import pathlib

TESTS = pathlib.Path(__file__).resolve().parent
SLEEP_BASELINE = 415


def _is_fixed_sleep(node):
    if not (isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant)):
        return False
    arg, func = node.args[0].value, node.func
    named = (isinstance(func, ast.Name) and func.id == "sleep") or (
        isinstance(func, ast.Attribute) and func.attr == "sleep"
        and isinstance(func.value, ast.Name) and func.value.id == "time")
    return named and isinstance(arg, (int, float)) and arg > 0


def _trees():
    for path in sorted(TESTS.rglob("*.py")):
        yield path, ast.parse(path.read_text(encoding="utf-8"))


def test_fixed_sleeps_in_tests_only_go_down():
    count = sum(_is_fixed_sleep(n) for _, tree in _trees() for n in ast.walk(tree))
    assert count <= SLEEP_BASELINE, (
        f"{count - SLEEP_BASELINE} new fixed time.sleep(<constant>) under tests/: "
        "wait on the exact state the test asserts, signalled by the code that produces it")
    assert count == SLEEP_BASELINE, f"lower SLEEP_BASELINE to {count}"


def test_no_test_is_marked_flaky():
    marked = [f"{p.name}:{n.lineno}" for p, tree in _trees() for n in ast.walk(tree)
              if isinstance(n, ast.Attribute) and n.attr == "flaky"]
    assert not marked, f"fix the race instead of rerunning: {marked}"
