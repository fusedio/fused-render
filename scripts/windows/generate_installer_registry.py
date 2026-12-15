"""Write the Inno Setup [Registry] fragment for the Windows installer.

    python scripts/windows/generate_installer_registry.py <output.iss>

Everything goes under HKCU\\Software\\Classes (per-user, no admin) and carries
an uninsdelete* flag, so uninstall removes exactly what install added.

The extension set and each extension's icon variant come from the shared
association table (scripts/file_associations.json, derived from
fused_render/file_associations.py and drift-guarded by
tests/test_file_associations.py), not an inline copy, so the Windows installer
and the Linux AppImage register the identical set. Stdlib-only on purpose: the
build runs it with `uv run --no-project`.

Associations are "Open with" candidates only (OpenWithProgids +
Applications\\<exe>\\SupportedTypes): the installer never takes over the user's
default handler for an extension, the Windows mirror of the macOS "Alternate"
rank and the Linux standard-MIME tiering.
"""
from __future__ import annotations

import sys
from pathlib import Path

_SCRIPTS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SCRIPTS))
from file_associations import associations  # noqa: E402

# The identity the Windows build shipped under before removal (D1359) and
# ships under again (D1514): the same exe name, ProgID prefix and context-menu
# key, so an install from before the removal upgrades in place and its
# registry entries are overwritten rather than orphaned. Must match
# scripts/windows/installer.iss and scripts/build_windows_installer.ps1.
EXE_NAME = "FusedRenderPy.exe"
PROGID_PREFIX = "FusedRenderPy.Desktop"
CONTEXT_MENU_KEY = "FusedRenderPyDesktop"
SCHEME = "fused-render"
APP_ICON = "fused-render"
FALLBACK_ICON = "file"

_ICON_SOURCE_DIR = _SCRIPTS.parent / "fused_render" / "assets" / "file_icons"


def available_icons(icon_dir: Path = _ICON_SOURCE_DIR) -> set[str]:
    """Icon variants that exist as .ico files (scripts/windows/gen_file_icons.py
    produces them). The build copies exactly this directory into the payload."""
    try:
        return {path.stem for path in icon_dir.glob("*.ico")}
    except OSError:
        return set()


def icon_for(variant: str, icons: set[str]) -> str:
    """The .ico stem a ProgID points at: the variant's own icon when it was
    generated, else the generic file icon, else the app icon. Never a name
    that is not in the payload — Explorer draws a blank page for a missing
    DefaultIcon."""
    if variant in icons:
        return variant
    if FALLBACK_ICON in icons:
        return FALLBACK_ICON
    return APP_ICON


def registry_lines(icons: set[str] | None = None) -> list[str]:
    if icons is None:
        icons = available_icons()
    command = f'""{{app}}\\payload\\{EXE_NAME}"" ""%1""'
    app_icon = f"{{app}}\\payload\\assets\\icons\\{APP_ICON}.ico"
    applications = f"Software\\Classes\\Applications\\{EXE_NAME}"
    context = f"Software\\Classes\\*\\shell\\{CONTEXT_MENU_KEY}"
    scheme = f"Software\\Classes\\{SCHEME}"
    value = "Flags: uninsdeletevalue uninsdeletekeyifempty"
    lines = [
        f'Root: HKCU; Subkey: "{applications}"; ValueType: string; ValueName: "FriendlyAppName"; ValueData: "Fused Render"; Flags: uninsdeletekey',
        f'Root: HKCU; Subkey: "{applications}\\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app_icon},0"; {value}',
        f'Root: HKCU; Subkey: "{applications}\\shell\\open\\command"; ValueType: string; ValueName: ""; ValueData: "{command}"; {value}',
        f'Root: HKCU; Subkey: "{context}"; ValueType: string; ValueName: ""; ValueData: "Open with FusedRender"; Flags: uninsdeletekey',
        f'Root: HKCU; Subkey: "{context}"; ValueType: string; ValueName: "Icon"; ValueData: "{app_icon}"; {value}',
        f'Root: HKCU; Subkey: "{context}\\command"; ValueType: string; ValueName: ""; ValueData: "{command}"; {value}',
        # fused-render:// URL Protocol class (SPEC §26, D110): the empty-string
        # "URL Protocol" value is what marks the key as a scheme handler; the
        # shell\open\command reuses the same EXE + "%1" convention as the file
        # handlers, so a deep link is delivered as a single arg the supervisor
        # routes (fused_render/deeplink.py).
        f'Root: HKCU; Subkey: "{scheme}"; ValueType: string; ValueName: ""; ValueData: "URL:FusedRender Protocol"; Flags: uninsdeletekey',
        f'Root: HKCU; Subkey: "{scheme}"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""; {value}',
        f'Root: HKCU; Subkey: "{scheme}\\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app_icon},0"; {value}',
        f'Root: HKCU; Subkey: "{scheme}\\shell\\open\\command"; ValueType: string; ValueName: ""; ValueData: "{command}"; {value}',
    ]
    for assoc in associations():
        prog_id = f"{PROGID_PREFIX}.{assoc.token}"
        icon = icon_for(assoc.icon, icons)
        prog = f"Software\\Classes\\{prog_id}"
        lines.extend(
            [
                f'Root: HKCU; Subkey: "{prog}"; ValueType: string; ValueName: ""; ValueData: "{assoc.type_name}"; Flags: uninsdeletekey',
                f'Root: HKCU; Subkey: "{prog}\\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{{app}}\\payload\\assets\\icons\\{icon}.ico,0"; {value}',
                f'Root: HKCU; Subkey: "{prog}\\shell\\open\\command"; ValueType: string; ValueName: ""; ValueData: "{command}"; {value}',
                f'Root: HKCU; Subkey: "Software\\Classes\\{assoc.extension}\\OpenWithProgids"; ValueType: string; ValueName: "{prog_id}"; ValueData: ""; {value}',
                f'Root: HKCU; Subkey: "{applications}\\SupportedTypes"; ValueType: string; ValueName: "{assoc.extension}"; ValueData: ""; {value}',
            ]
        )
    return lines


def main() -> None:
    output = Path(sys.argv[1])
    output.write_text("\n".join(registry_lines()) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
