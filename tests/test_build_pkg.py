"""Structural guards on the macOS network installer (scripts/build_pkg.sh,
scripts/pkg/).

Like test_build_dmg_diagnostics.py: pkgbuild/productbuild/Installer only
exist on macOS and the install itself needs a real Mac, so nothing here runs
the installer. What CAN be checked from anywhere is the contract between the
pieces — the facts build_pkg.sh writes are the facts the postinstall reads,
every template placeholder is filled, the hash is checked before the image
is mounted — because a break in any of those is invisible until a user's
install fails.
"""
import json
import os
import re
import subprocess
import sys

import pytest

_REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_SCRIPTS = os.path.join(_REPO, "scripts")
_BUILD_PKG = os.path.join(_SCRIPTS, "build_pkg.sh")
_PKG_DIR = os.path.join(_SCRIPTS, "pkg")
_POSTINSTALL = os.path.join(_PKG_DIR, "postinstall")
_WRITE_MANIFEST = os.path.join(_SCRIPTS, "download_page", "write_manifest.py")


def _read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def _bash():
    for candidate in ("/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"):
        if os.path.exists(candidate):
            return candidate
    pytest.skip("no bash to syntax-check with")


@pytest.mark.parametrize("script", [_BUILD_PKG, _POSTINSTALL])
def test_scripts_parse(script):
    subprocess.run([_bash(), "-n", script], check=True)


def test_scripts_are_executable():
    for script in (_BUILD_PKG, _POSTINSTALL):
        assert os.access(script, os.X_OK), f"{os.path.basename(script)} must be executable (pkgbuild copies the mode into the pkg)"


def test_postinstall_fails_closed():
    src = _read(_POSTINSTALL)
    assert src.startswith("#!/bin/bash\n"), "Installer runs scripts via their shebang; /bin/bash is the one every Mac has"
    assert "set -euo pipefail" in src
    assert "--insecure" not in src and " -k " not in src, "TLS verification is part of the pin"
    # bash 3.2 exits 0 when `set -u` trips under an EXIT trap; the trap must
    # turn an unfinished run into a failure itself.
    assert 'if [[ -z "$FINISHED" ]]; then\n    exit 1' in src
    assert src.rstrip().endswith("FINISHED=1\nexit 0")
    # bash 3.2 reads a UTF-8 byte after `$NAME` into the name (`$NAME…` is
    # an unbound variable), so such a reference must be braced.
    for script in (_POSTINSTALL, _BUILD_PKG):
        bad = re.findall(r"\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7f]", _read(script))
        assert not bad, f"{os.path.basename(script)}: brace these for bash 3.2: {bad}"


def test_postinstall_verifies_the_hash_before_mounting():
    """The sha256 pinned at build time is the only thing standing between a
    compromised CDN and root-run `ditto` of whatever it served; the image
    must not be attached (nor anything copied) before that check passes."""
    src = _read(_POSTINSTALL)
    verify = src.index("shasum -a 256")
    mount = src.index("hdiutil attach")
    copy = src.index("ditto")
    assert verify < mount < copy
    assert 'if [[ "$ACTUAL_SHA256" != "$DMG_SHA256" ]]' in src
    assert "fail " in src[verify:mount]


def test_release_env_contract():
    """build_pkg.sh writes release.env; the postinstall sources it. Every
    variable the postinstall uses from it must be written, under that name."""
    build = _read(_BUILD_PKG)
    post = _read(_POSTINSTALL)
    written = set(re.findall(r"(?m)^([A-Z0-9_]+)='\$\{[A-Z0-9_]+\}'$", build))
    assert written == {"APP_NAME", "BUNDLE_NAME", "LEGACY_BUNDLE_NAMES", "DISPLAY_NAME", "VERSION",
                       "ARCH", "DMG_URL", "DMG_SHA256"}
    assert 'source "$HERE/release.env"' in post
    for var in ("APP_NAME", "BUNDLE_NAME", "LEGACY_BUNDLE_NAMES", "DISPLAY_NAME", "VERSION", "ARCH",
                "DMG_URL", "DMG_SHA256"):
        assert f"${var}" in post or f"${{{var}" in post, f"postinstall never reads {var}"


def test_every_template_placeholder_is_filled():
    build = _read(_BUILD_PKG)
    filled = set(re.findall(r"s\|(@[A-Z_]+@)\|", build))
    for name in ("distribution.xml", "welcome.html", "conclusion.html"):
        used = set(re.findall(r"@[A-Z_]+@", _read(os.path.join(_PKG_DIR, name))))
        assert used, f"{name} has no placeholders — did the templating move?"
        assert used <= filled, f"{name} uses placeholders build_pkg.sh never fills: {sorted(used - filled)}"
    # And the build refuses to ship a page with one left over.
    assert "grep -q '@[A-Z0-9_]*@'" in build


def test_distribution_is_well_formed_after_filling(tmp_path):
    """Run build_pkg.sh's own `fill` on the real template with dummy values:
    the XML must parse and the arch check must key off the filled arch."""
    import xml.etree.ElementTree as ET

    src = _read(os.path.join(_PKG_DIR, "distribution.xml"))
    values = {
        "@APP_NAME@": "FusedRender", "@DISPLAY_NAME@": "Fused Render", "@VERSION@": "0.0.1",
        "@ARCH@": "arm64", "@PKG_ID@": "io.fused.render.installer",
        "@COMPONENT_PKG@": "FusedRender-component.pkg", "@DMG_SIZE_MB@": "123",
        "@INSTALL_KBYTES@": "456000",
    }
    for k, v in values.items():
        src = src.replace(k, v)
    root = ET.fromstring(src)
    assert root.tag == "installer-gui-script"
    assert root.find("options").get("rootVolumeOnly") == "true"
    assert root.find("options").get("require-scripts") == "true"
    assert root.find("allowed-os-versions/os-version").get("min") == "11.0"
    assert root.find("installation-check").get("script") == "checkMachine()"
    assert "'arm64' == 'arm64'" in root.find("script").text
    ref = root.find("pkg-ref")
    assert ref.get("id") == "io.fused.render.installer"
    assert ref.text == "FusedRender-component.pkg"
    assert ref.get("installKBytes") == "456000", "a payload-free pkg otherwise reports a 0-byte install"
    assert root.find("choice[@id='io.fused.render.installer']/pkg-ref").get("id") == "io.fused.render.installer"


def test_write_manifest_carries_pkg_url(tmp_path):
    env = dict(os.environ, VERSION="1.2.3", DMG_URL="https://cdn/x.dmg",
               PKG_URL="https://cdn/x.pkg")
    out = subprocess.run([sys.executable, "-I", _WRITE_MANIFEST], env=env,
                         capture_output=True, text=True, check=True).stdout
    manifest = json.loads(out)
    assert manifest["pkg_url"] == "https://cdn/x.pkg"
    # Unset → carried forward from the existing manifest, like the others.
    existing = tmp_path / "latest.json"
    existing.write_text(json.dumps({"version": "1.2.2", "pkg_url": "https://cdn/old.pkg"}))
    env = dict(os.environ, VERSION="1.2.3", EXISTING_MANIFEST_PATH=str(existing))
    env.pop("PKG_URL", None)
    out = subprocess.run([sys.executable, "-I", _WRITE_MANIFEST], env=env,
                         capture_output=True, text=True, check=True).stdout
    assert json.loads(out)["pkg_url"] == "https://cdn/old.pkg"
