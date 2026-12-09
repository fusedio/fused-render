"""Registry resolution for the read-only glb viewer template.

The glb template is pure client-side HTML/JS (vendored Three.js) with no Python
backend, so the only server-side behavior to assert is that .glb/.gltf route to
it.
"""
from fused_render.server import templates as _server_templates


def test_glb_template_resolves_for_glb_and_gltf():
    entries, err = _server_templates._templates_for("/tmp/model.glb", False)
    assert err is None
    assert [e["mode"] for e in entries][0] == "glb"
    entries, err = _server_templates._templates_for("/tmp/model.gltf", False)
    # .gltf is text, so it also opens in `code`; `claude` trails both keys because
    # every registered key carries the chat (tests/test_templates.py).
    assert [e["mode"] for e in entries] == ["glb", "usd", "code", "claude"]
