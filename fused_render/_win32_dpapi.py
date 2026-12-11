"""Windows DPAPI: encrypt bytes so only this Windows user can read them back.

`CryptProtectData` wraps the data with a key derived from the user's logon
secret; another account on the machine, or the same files copied to another
machine, cannot unwrap it. No prompt, no size cap worth naming (unlike
Credential Manager's ~2.5 KB blobs), nothing to install.

Windows only. Importing this module is safe anywhere (ctypes is touched inside
the functions); calling it elsewhere raises `OSError`.
"""
from __future__ import annotations

#: CRYPTPROTECT_UI_FORBIDDEN: fail instead of ever showing a dialog (a server has no one to show it to).
_UI_FORBIDDEN = 0x1


def _call(name: str, data: bytes, entropy: bytes) -> bytes:
    import ctypes
    from ctypes import wintypes

    if not hasattr(ctypes, "WinDLL"):
        raise OSError("DPAPI exists only on Windows")

    class DATA_BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    fn = getattr(crypt32, name)
    P = ctypes.POINTER
    # (in, description, entropy, reserved, prompt, flags, out); description is an out pointer on Unprotect.
    fn.argtypes = [P(DATA_BLOB), ctypes.c_void_p, P(DATA_BLOB), ctypes.c_void_p, ctypes.c_void_p,
                   wintypes.DWORD, P(DATA_BLOB)]
    fn.restype = wintypes.BOOL
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p

    def blob(raw: bytes):
        buf = ctypes.create_string_buffer(raw, len(raw))
        return DATA_BLOB(len(raw), ctypes.cast(buf, P(ctypes.c_char))), buf  # keep `buf` alive

    src, _keep_src = blob(bytes(data))
    ent, _keep_ent = blob(bytes(entropy))
    out = DATA_BLOB()
    ok = fn(ctypes.byref(src), None, ctypes.byref(ent) if entropy else None, None, None,
            _UI_FORBIDDEN, ctypes.byref(out))
    if not ok:
        raise OSError(ctypes.get_last_error(), f"{name} failed")
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        kernel32.LocalFree(ctypes.cast(out.pbData, ctypes.c_void_p))


def protect(data: bytes, entropy: bytes = b"") -> bytes:
    """`data` sealed for the current Windows user. `entropy` is an extra,
    non-secret value that must be given again to `unprotect` (it keeps one
    feature's blobs from being opened as another's)."""
    return _call("CryptProtectData", data, entropy)


def unprotect(blob: bytes, entropy: bytes = b"") -> bytes:
    """The bytes `protect` sealed. Raises `OSError` for a blob made by another
    user or machine, a wrong `entropy`, or damaged data."""
    return _call("CryptUnprotectData", blob, entropy)
