"""Windows backend for the desktop supervisor (see supervisor/_backend.py).

Stdlib only: every Win32 call goes through ctypes in `_api.py`, so the
single-instance election, the Job Object and the autostart toggle need no
third-party wheel and run in the plain `[dev]` Windows CI job. The tray
(pystray) and the file pickers (pywin32) come from the `windows-desktop` extra
and are imported lazily, inside the functions that need them.

No window host: Windows opens the app in the default browser.
"""
