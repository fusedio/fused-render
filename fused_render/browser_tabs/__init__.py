"""Native browser tabs: real Chromium (CEF) views beside files and canvases,
each in a named profile (its own cookie jar), drivable by the user and by the
experts and tasks granted to that profile (D1687). The gaps accepted for now
(no sandbox, the mock keychain, one browser process) are D1697.

`profiles` is the profile registry, grants and seal state machine; `host` is
the seam to the engine (absent outside the desktop app); `tabs` the tab
registry; `routes_*` the HTTP API under `/api/browser-tabs`, all of it behind
the `browser_tabs_enabled` preference (D1688).
"""
