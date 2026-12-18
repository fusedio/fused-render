"""The Win32 calls behind `fused_render.paths`. Windows only: every function
touches `ctypes.windll` inside its body, so importing this module is safe on
any OS and calling it elsewhere raises.

Kept to the calls themselves. The logic around them (which roots to offer, the
fallback when a probe fails) is pure and lives in `paths.py`, where it is
tested on Linux with these functions injected.
"""
from __future__ import annotations

DRIVE_REMOVABLE, DRIVE_FIXED, DRIVE_REMOTE, DRIVE_CDROM, DRIVE_RAMDISK = 2, 3, 4, 5, 6
_KINDS = {DRIVE_REMOVABLE: "removable", DRIVE_FIXED: "fixed", DRIVE_REMOTE: "network",
          DRIVE_CDROM: "cdrom", DRIVE_RAMDISK: "ramdisk"}


def _kernel32():
    import ctypes

    return ctypes.windll.kernel32  # type: ignore[attr-defined]


def logical_drives() -> int:
    """`GetLogicalDrives`: bit 0 is A:, bit 2 is C:. 0 on failure."""
    return int(_kernel32().GetLogicalDrives())


def drive_kind(root: str) -> str:
    """`fixed` / `removable` / `network` / `cdrom` / `ramdisk`, or `""` when
    Windows cannot say. `root` is a drive root in any spelling (`C:/`)."""
    native = root.replace("/", "\\")
    if not native.endswith("\\"):
        native += "\\"
    return _KINDS.get(int(_kernel32().GetDriveTypeW(native)), "")
