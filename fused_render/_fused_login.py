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
~/.fused/credentials — the store canvases.py watches for completion — and
FUSED_ENV=<key> signs in against that deployment table's own `[auth]`.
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
# The stdout line that carries why a sign-in ended without signing in (a port
# held, the tenant refusing the callback, a denied consent, a token exchange
# that failed): the server keeps it and the page says it instead of a bare
# "not completed". Plain words; never a token or the PKCE verifier.
ERROR_LINE_PREFIX = "FUSED_LOGIN_ERROR "


def _fail(message: str) -> int:
    print(f"{ERROR_LINE_PREFIX}{' '.join(message.split())}", flush=True)
    print(message, file=sys.stderr)
    return 1


def _tenant_refuses(authorize_url: str) -> bool:
    """Does the sign-in service refuse this authorize URL's `redirect_uri`?

    A tenant registers the localhost ports it may send the browser back to;
    one that does not list ours answers the authorize request itself with an
    error page (Auth0: 403 "Callback URL mismatch") — in the browser, after
    which nothing ever comes back and the sign-in waits out its deadline.
    Asked here first, without following redirects: a redirect is the tenant
    going on to its login page. Any failure to ask (no network yet, a proxy)
    is "don't know", never a refusal."""
    import requests

    try:
        res = requests.get(authorize_url, allow_redirects=False, timeout=6)
    except Exception:  # noqa: BLE001 - best effort, the browser is the real test
        return False
    if 300 <= res.status_code < 400:
        return False
    return res.status_code in (400, 401, 403) and "callback url mismatch" in res.text.lower()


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

    def authorize_for(port: int) -> str:
        params = {
            "audience": options.auth.audience,
            "scope": " ".join(options.auth.scopes),
            "response_type": "code",
            "client_id": options.auth.client_id,
            "redirect_uri": f"http://localhost:{port}",
            "code_challenge_method": "S256",
            "code_challenge": code_challenge,
        }
        return f"{options.auth.authorize_url}?{urlencode(params)}"

    # The first free port the tenant also accepts. A company's tenant may
    # register fewer ports than the walk (2026-12-14: one accepted 3000–3002
    # and refused 3003), so a busy 3000 used to send the browser to an error
    # page while the page here waited five minutes.
    ports = loopback_port.fused_login_ports(env_name)
    free = [p for p in ports if not loopback_port.port_held(p)]
    if not free:
        return _fail(loopback_port.held_message(ports, "Fused sign-in"))
    port = None
    for candidate in free:
        if not _tenant_refuses(authorize_for(candidate)):
            port = candidate
            break
    if port is None:
        held = [p for p in ports if p not in free]
        return _fail(
            f"The sign-in service does not accept port {', '.join(map(str, free))} for its return to this "
            f"computer" + (f", and {', '.join(map(str, held))} {'is' if len(held) == 1 else 'are'} in use by "
                           f"another program — stop it (often a local dev server) and try again."
                           if held else ". Ask your Fused admin to allow http://localhost:3000.")
        )
    redirect_uri = f"http://localhost:{port}"
    authorize_url = authorize_for(port)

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
        return _fail(loopback_port.held_message([port], "Fused sign-in"))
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
        return _fail(f"The sign-in was refused: {denied}")
    if code is None:
        return _fail("Sign-in timed out after 5 minutes — try again.")

    token_data = {
        "client_id": options.auth.client_id,
        "grant_type": "authorization_code",
        "audience": options.auth.audience,
        "code": code,
        "redirect_uri": redirect_uri,
        "code_verifier": code_verifier,
    }
    try:
        resp = requests.post(
            options.auth.oauth_token_url, json=token_data, timeout=options.request_timeout
        )
        resp.raise_for_status()
        token = resp.json()
    except requests.exceptions.SSLError as e:
        # A company proxy that inspects HTTPS presents its own certificate,
        # which Python's bundle does not trust (the browser uses the system's).
        return _fail(
            f"Signed in, but this computer could not finish it securely with "
            f"{urlparse(options.auth.oauth_token_url).hostname}: {e.__class__.__name__}. "
            f"A company network proxy may be inspecting HTTPS."
        )
    except Exception as e:  # noqa: BLE001 - said to the page, then the child ends
        return _fail(
            f"Signed in, but the token exchange with "
            f"{urlparse(options.auth.oauth_token_url).hostname} failed: {e}"
        )
    token["expires_at"] = (
        datetime.now(timezone.utc) + timedelta(seconds=token["expires_in"] - 1)
    ).isoformat()
    token["auth_scheme"] = "Bearer"
    _auth.save_token_to_disk(token)
    print("Signed in; credentials saved.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
