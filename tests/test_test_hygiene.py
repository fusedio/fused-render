import ast
import pathlib

TESTS = pathlib.Path(__file__).resolve().parent
SLEEP_BASELINE = 207


def _is_fixed_sleep(node):
    if not (isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant)):
        return False
    arg, func = node.args[0].value, node.func
    named = (isinstance(func, ast.Name) and func.id == "sleep") or (
        isinstance(func, ast.Attribute) and func.attr == "sleep"
        and isinstance(func.value, ast.Name) and func.value.id == "time")
    return named and isinstance(arg, (int, float)) and arg > 0


def _fixed_sleeps(tree):
    polling = {id(n) for loop in ast.walk(tree) if isinstance(loop, (ast.While, ast.For, ast.AsyncFor))
               for n in ast.walk(loop)}
    return sum(_is_fixed_sleep(n) and id(n) not in polling for n in ast.walk(tree))


def _trees(word):
    for path in sorted(TESTS.rglob("*.py")):
        if word in (text := path.read_text(encoding="utf-8")):
            yield path, ast.parse(text)


def test_fixed_sleeps_in_tests_only_go_down():
    count = sum(_fixed_sleeps(tree) for _, tree in _trees("sleep"))
    assert count <= SLEEP_BASELINE, (
        f"{count - SLEEP_BASELINE} new time.sleep(<constant>) outside a polling loop under tests/: "
        "wait on the exact state the test asserts, signalled by the code that produces it")
    assert count == SLEEP_BASELINE, f"lower SLEEP_BASELINE to {count}"


def test_no_test_is_marked_flaky():
    marked = [f"{p.name}:{n.lineno}" for p, tree in _trees("flaky") for n in ast.walk(tree)
              if isinstance(n, ast.Attribute) and n.attr == "flaky"]
    assert not marked, f"fix the race instead of rerunning: {marked}"
