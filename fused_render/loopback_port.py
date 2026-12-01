"""Is a loopback port already held by another program?

A browser sign-in that returns to `http://localhost:<port>` needs that exact
port: the vendor only redirects to the ports registered with it. Binding the
port is not a test of that. On Windows SO_REUSEADDR (which `HTTPServer` sets)
lets a second socket bind a port another program is listening on, and on any
system a program listening on `::1` leaves `127.0.0.1` free to bind — in both
cases the bind succeeds and the browser's `localhost` still reaches the other
program, so the sign-in never comes back and nothing says why.

So "held" is asked the way the browser will ask it: does anything accept a
connection on that port, on either loopback address.

Stdlib only: the `_fused_login.py` child imports it.
"""
from __future__ import annotations

import socket

_LOOPBACKS = ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1"))

# A closed loopback port refuses at once on macOS and Linux; Windows retries
# for about two seconds before it reports the refusal, so the wait is capped
# and running out of it counts as "nobody answered".
_PROBE_TIMEOUT_S = 0.3


def port_held(port: int) -> bool:
    """Whether something accepts connections on `localhost:<port>`."""
    for family, host in _LOOPBACKS:
        try:
            sock = socket.socket(family, socket.SOCK_STREAM)
        except OSError:
            continue  # no IPv6 on this machine
        try:
            sock.settimeout(_PROBE_TIMEOUT_S)
            if sock.connect_ex((host, port)) == 0:
                return True
        except OSError:
            pass
        finally:
            sock.close()
    return False


def first_free(ports) -> int | None:
    """The first of `ports` nothing is listening on, or None."""
    for port in ports:
        if not port_held(port):
            return port
    return None


def _spell(ports) -> str:
    ports = list(ports)
    if len(ports) == 1:
        return f"Port {ports[0]} is"
    if ports == list(range(ports[0], ports[-1] + 1)):
        return f"Ports {ports[0]}–{ports[-1]} are"
    return "Ports " + ", ".join(str(p) for p in ports) + " are"


def held_message(ports, what: str) -> str:
    """The one wording for "the port this sign-in needs is taken"."""
    ports = list(ports)
    one = len(ports) == 1
    return (
        f"{_spell(ports)} in use by {'another program' if one else 'other programs'} on this computer. {what} needs "
        f"{'it' if one else 'one of them'} for the browser to return to — stop the program "
        f"using {'it' if one else 'one'} (often a local dev server) and try again."
    )


# -- the Fused sign-in --------------------------------------------------------

# fused's own login walks 3000–3003 (`_auth._find_available_port`), but the
# hosted Auth0 tenant registers only localhost:3000 as a callback: a sign-in
# that walked to 3001 ends on Auth0's "Callback URL mismatch" page. A custom
# deployment's or a dev environment's tenant is its own, so those keep the walk.
FUSED_LOGIN_PORTS = (3000, 3001, 3002, 3003)
_HOSTED_ENVS = frozenset({"prod", "unstable", "stg", "staging"})


def fused_login_ports(env: str | None) -> tuple[int, ...]:
    """The callback ports a Fused sign-in for `env` may use (`FUSED_ENV`'s
    value; None or "custom" = the settings file's own deployment)."""
    return FUSED_LOGIN_PORTS[:1] if env in _HOSTED_ENVS else FUSED_LOGIN_PORTS


def fused_login_port(env: str | None) -> tuple[int | None, str | None]:
    """`(port, None)` for the sign-in to listen on, or `(None, why)`."""
    ports = fused_login_ports(env)
    port = first_free(ports)
    if port is None:
        return None, held_message(ports, "Fused sign-in")
    return port, None
