"""`fused workbench login`, but with a humane callback timeout.

The CLI's own login (fused.workbench._auth.authenticate) opens the browser
and then waits at most 30 seconds for Auth0's redirect back to its
localhost callback server — shorter than a real human sign-in, so the child
dies mid-flow and the redirect lands on a dead port. This driver replays the
same PKCE flow with the same helpers (code challenge, token exchange,
credentials file format all come from the fused package); the callback server's
timeout differs, and so does the port pick (loopback_port.py), which refuses a
port another program holds instead of listening beside it.

Spawned by canvases.py as ``[sys.executable, <this file>]`` when the fused
package is importable in the server's interpreter (the internal-CLI case);
an external FUSED_RENDER_FUSED_BIN override keeps the CLI's own login.

FUSED_ENV is honored the same way the CLI does it (fused._env), like the other
shims: a prod/unstable sign-in goes to fused's hosted tenant and writes
~/.fused/credentials — the store canvases.py watches for completion — even
when ~/.fused/settings.toml names a custom deployment's `[auth]`; only a run
with FUSED_ENV unset (the custom env) signs in against that one.
"""
import os
import secrets
import sys
import time
import webbrowser
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlencode, urlparse

# Matches canvases.LOGIN_CHILD_TIMEOUT: the server kills this child at the
# same deadline, so a longer wait here would never be observed.
CALLBACK_TIMEOUT_S = 300

# The stdout line that carries the authorize URL to the server (canvases.py
# reads it and hands it to the page as `login_url`). `webbrowser.open` below is
# best effort: under WSL, over ssh or in a container it opens nothing and says
# so to nobody, and the page — which IS in a browser that works — is then the
# only place a person can be given the address. The URL holds the PKCE
# challenge, never the verifier.
URL_LINE_PREFIX = "FUSED_LOGIN_URL "


def main() -> int:
    import fused

    env_name = os.environ.get("FUSED_ENV")
    if env_name:
        fused._env(env_name)

    from fused_render._fused_options import raise_request_timeout

    raise_request_timeout()

    try:
        from fused.workbench import _auth  # fused >= 2.9 layout
    except ImportError:  # pragma: no cover - older package layout
        from fused import _auth  # type: ignore[no-redef]

    import requests

    options = _auth.OPTIONS

    code_verifier = secrets.token_urlsafe(48)
    code_challenge = _auth.get_code_challenge(code_verifier)

    # Not the package's `_find_available_port`: it asks by binding, which says
    # "free" for a port another program is listening on (loopback_port.py), and
    # walks to 3001+ for a tenant that registers 3000 only. canvases.py asks the
    # same question before it spawns this child; this is the backstop for a port
    # taken in between.
    from fused_render import loopback_port

    port, held = loopback_port.fused_login_port(env_name)
    if port is None:
        print(held, file=sys.stderr)
        return 1
    redirect_uri = f"http://localhost:{port}"

    params = {
        "audience": options.auth.audience,
        "scope": " ".join(options.auth.scopes),
        "response_type": "code",
        "client_id": options.auth.client_id,
        "redirect_uri": redirect_uri,
        "code_challenge_method": "S256",
        "code_challenge": code_challenge,
    }
    authorize_url = f"{options.auth.authorize_url}?{urlencode(params)}"

    code: str | None = None
    denied: str | None = None

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - http.server API
            nonlocal code, denied
            qs = parse_qs(urlparse(self.path).query)
            if "error" in qs:
                # Auth0 redirects a refused sign-in (Decline on the consent
                # screen, an account the tenant rejects) back here with
                # `error=...` and NO code. That is the flow's final word, not
                # a stray probe: treating it like one left this child — and
                # the page polling it — waiting out the whole deadline.
                denied = qs.get("error_description", qs["error"])[0]
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.end_headers()
                self.wfile.write(
                    b"Not signed in. You can close this tab and try again from fused-render."
                )
                return
            if "code" not in qs:
                # Favicon probes etc. — answer and keep waiting.
                self.send_response(404)
                self.end_headers()
                return
            code = qs["code"][0]
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(
                b"Signed in. You can close this tab and return to fused-render."
            )

        def log_message(self, format, *args):  # noqa: A002
            return

    try:
        server = HTTPServer(("localhost", port), Handler)
    except OSError:
        print(loopback_port.held_message([port], "Fused sign-in"), file=sys.stderr)
        return 1
    # Short per-request timeout inside a long overall deadline: handle_request
    # returns after each served request OR each quiet 5s window, so the loop
    # survives non-callback hits (favicon probes) and still ends on time.
    server.timeout = 5
    deadline = time.time() + CALLBACK_TIMEOUT_S

    print(f"Waiting for browser sign-in on {redirect_uri} ...", flush=True)
    print(f"{URL_LINE_PREFIX}{authorize_url}", flush=True)
    # Under WSL the stock open ends in `explorer.exe <url>`, which shows the Documents folder for an address
    # with a query like this one (_wsl.py); this routes it to the Windows default browser instead.
    from fused_render import _wsl

    _wsl.use_windows_browser()
    try:
        webbrowser.open(authorize_url)
    except Exception:  # noqa: BLE001 - no browser here; the page offers the link
        pass
    while code is None and denied is None and time.time() < deadline:
        server.handle_request()
    server.server_close()

    if denied is not None:
        print(f"Authentication refused — {denied}", file=sys.stderr)
        return 1
    if code is None:
        print("Authentication timed out — sign-in was not completed.", file=sys.stderr)
        return 1

    token_data = {
        "client_id": options.auth.client_id,
        "grant_type": "authorization_code",
        "audience": options.auth.audience,
        "code": code,
        "redirect_uri": redirect_uri,
        "code_verifier": code_verifier,
    }
    resp = requests.post(
        options.auth.oauth_token_url, json=token_data, timeout=options.request_timeout
    )
    resp.raise_for_status()
    token = resp.json()
    token["expires_at"] = (
        datetime.now(timezone.utc) + timedelta(seconds=token["expires_in"] - 1)
    ).isoformat()
    token["auth_scheme"] = "Bearer"
    _auth.save_token_to_disk(token)
    print("Signed in; credentials saved.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
