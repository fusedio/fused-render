"""The MCP curation panel's own behaviour (SPEC §44 / MC-3, MC-5, MC-7).

A pin keeps its TYPE. The manifest is TOML and the server hands pins to the
entrypoint as JSON, so a `dry_run: bool = False` pinned "off" has to land as
`dry_run = false`. It landed as the STRING `"False"` — which the server passes
through verbatim and Python reads as truthy, so a pinned-OFF safety flag behaved
as on. The pure functions that decide a pin's value (and the registration
definition) are run for real (`_mcp_pins_probe.mjs`).
"""
import json
import os
import shutil
import subprocess

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATE = os.path.join(ROOT, "fused_render", "templates", "mcp", "template.html")
PROBE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_mcp_pins_probe.mjs")


def run_cases(cases):
    node = shutil.which("node")
    if not node:  # pragma: no cover — node is present on CI runners
        pytest.skip("node is not installed")
    proc = subprocess.run(
        [node, PROBE, TEMPLATE, json.dumps(cases)],
        capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


def param(name="op", annotation="", default="", required=False):
    return {"name": name, "annotation": annotation, "default": default,
            "required": required}


# --------------------------------------------------------------- pin typing


def test_the_kind_comes_from_the_annotation_first():
    kinds = run_cases([
        {"fn": "pinKind", "param": param(annotation="bool", default="'yes'")},
        {"fn": "pinKind", "param": param(annotation="int", default="'3'")},
        {"fn": "pinKind", "param": param(annotation="float")},
        {"fn": "pinKind", "param": param(annotation="str", default="10")},
    ])
    # The annotation is the author's own declaration; a default that disagrees
    # with it is the author's problem, not a reason to guess from the literal.
    assert kinds == ["bool", "number", "number", "str"]


def test_the_kind_falls_back_to_the_default_literal():
    kinds = run_cases([
        {"fn": "pinKind", "param": param(default="False")},
        {"fn": "pinKind", "param": param(default="True")},
        {"fn": "pinKind", "param": param(default="10")},
        {"fn": "pinKind", "param": param(default="-1.5")},
        {"fn": "pinKind", "param": param(default="'list'")},
        {"fn": "pinKind", "param": param(default="None")},
        {"fn": "pinKind", "param": param()},
        # A non-literal default (a call) is not something to type-guess from.
        {"fn": "pinKind", "param": param(default="dict()")},
    ])
    assert kinds == ["bool", "bool", "number", "number", "str", "str", "str", "str"]


def test_a_boolean_default_seeds_a_boolean_not_the_string_False():
    # THE BUG, at its source: ticking the pin box on `dry_run: bool = False` used
    # to seed the AST's source text, so the manifest got `dry_run = "False"` and
    # the entrypoint received a truthy string.
    seeded = run_cases([
        {"fn": "seedPin", "param": param("dry_run", "bool", "False")},
        {"fn": "seedPin", "param": param("force", "bool", "True")},
    ])
    assert seeded == [False, True]
    assert [type(v) for v in seeded] == [bool, bool]


def test_numbers_seed_as_numbers_and_strings_lose_only_their_quotes():
    seeded = run_cases([
        {"fn": "seedPin", "param": param("count", "int", "10")},
        {"fn": "seedPin", "param": param("ratio", "float", "1.5")},
        {"fn": "seedPin", "param": param("op", "str", "'send'")},
        {"fn": "seedPin", "param": param("op", "", '"send"')},
        # `None` and an absent default are an empty box for the user to fill —
        # never the literal text "None", which would be written as a pin.
        {"fn": "seedPin", "param": param("to", "", "None")},
        {"fn": "seedPin", "param": param("to")},
    ])
    assert seeded == [10, 1.5, "send", "send", "", ""]


def test_an_edited_box_keeps_its_kind():
    coerced = run_cases([
        {"fn": "coercePin", "kind": "bool", "value": "true"},
        {"fn": "coercePin", "kind": "bool", "value": "False"},
        {"fn": "coercePin", "kind": "number", "value": "42"},
        {"fn": "coercePin", "kind": "number", "value": " 1.5 "},
        {"fn": "coercePin", "kind": "str", "value": "send"},
        # A model's JSON answer arrives already typed and must stay so...
        {"fn": "coercePin", "kind": "bool", "value": False},
        {"fn": "coercePin", "kind": "number", "value": 3},
        # ...unless the parameter is a string, where a typed value is text.
        {"fn": "coercePin", "kind": "str", "value": True},
    ])
    assert coerced == [True, False, 42, 1.5, "send", False, 3, "true"]


def test_a_number_box_holding_nonsense_stays_a_string():
    # NaN cannot cross JSON, so it would reach the manifest as a null and be
    # written as nothing. A string reaches `manifest.py`'s type check instead,
    # which refuses it with a message naming the parameter.
    assert run_cases([
        {"fn": "coercePin", "kind": "number", "value": "twelve"},
        {"fn": "coercePin", "kind": "number", "value": ""},
    ]) == ["twelve", ""]


# ------------------------------------------------------------ registration
#
# The {command, args} shape written into the user's GLOBAL ~/.claude.json on
# Register. Pinned here, run for real (not just grepped).


def test_registration_command_is_the_bare_resolved_fused_path_posix():
    [definition] = run_cases([{
        "fn": "registrationDefinition",
        "fused": "/Users/anna/.fused-render/branches/main/fused-bin/fused",
        "path": "/Users/anna/my app",
    }])
    assert definition == {
        "command": "/Users/anna/.fused-render/branches/main/fused-bin/fused",
        "args": ["app", "serve", "/Users/anna/my app"],
    }
