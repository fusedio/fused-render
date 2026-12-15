# Security

fused-render is a **local-first, single-user tool**: a server on your own
machine that gives your browser (and any HTML page you open) direct access to
your filesystem and the ability to run Python on your behalf. That is the
product, not a bug — but it means the security model differs from a typical
web app's, and it's worth stating explicitly rather than leaving it implicit.

This document describes the posture as designed. See `DECISIONS.md` (D-numbers
referenced below) and `ARCHITECTURE.md` for the full rationale behind each
choice.

## Trust model

**v1 has no authentication, no accounts, and no sandboxing (D3).** The one
deliberate concession is binding the server to `127.0.0.1` only, so nothing
off-box can reach it directly. Beyond that:

- **Filesystem scope is your whole computer, not a project directory (D2).**
  There is no serve-root/allowlist concept. `/api/fs/*` endpoints (`read`,
  `write`, `list`, `walk`, `mkdir`, `delete`, `rename`, `copy`) take an
  absolute path and act on it — any path the OS user running the process can
  reach, these endpoints can reach too.
- **Any `.html` file you open runs as a same-origin page against the server's
  own API (D4).** There is no sandboxed iframe or postMessage bridge; a
  template's JS calls the filesystem/run endpoints the same way the shell
  does. A malicious or compromised HTML file behaves exactly like a
  first-party template.
- **`POST /api/run` executes your Python with no sandboxing** — a fresh OS
  subprocess per call (D5), same user and privileges as the server process
  itself, 60s timeout. The timeout and per-call process are for crash
  containment and avoiding stale state, not for security isolation.
- **No output sanitization anywhere in the render path.** The `markdown`
  template renders parsed Markdown as raw `innerHTML` by design ("local trust
  model", D3) — the file is treated as your own. The same is true of every
  other template: there's no sanitizer layer to disable, because rendering
  arbitrary local content with full HTML/JS power is the intended behavior.

**Phone access and away access are the opt-in exceptions to "loopback
only".** Phone access (`lan.py`, off by default) opens a second, https-only
listener that serves a fixed allowlist of routes to devices paired by QR code,
pinned to one self-signed certificate. Away access (docs/REMOTE_ACCESS.md, a
second switch, off by default) lets those already-paired devices reach the
same listener from anywhere over the user's own Tailscale network, still
pinned to that certificate. Pairing still requires the same network; each
phone can be limited to the Wi-Fi or revoked at any time.

In short: **treat fused-render like a code editor or a local Jupyter
kernel, not like a multi-tenant web service.** Anything with local code
execution on your machine already has equivalent reach; fused-render doesn't
try to add a boundary on top of that, and says so rather than implying one
that isn't there.

## What *is* guarded, and why it's narrow

Two targeted mitigations hold against an adversary. Neither is authentication
and neither changes the trust model above:

- **Cross-origin POST guard (D36).** The two mutating/executing endpoints,
  `POST /api/run` and `POST /api/fs/write`, require a custom `X-Fused: 1`
  header. Read endpoints are already safe cross-origin (a foreign page can't
  read the response), but a POST can be fired *blind* by any website open in
  the same browser. Requiring a custom header forces a CORS preflight, which
  fails cross-origin since the server sends no CORS headers — so only the
  app's own same-origin JS gets through. This blocks blind foreign POSTs;
  it does nothing against a page that can otherwise run inside the trust
  boundary above.
- **Tile-daemon access token (D122).** The built-in map templates (`geotiff/`,
  `netcdf/`, `map/`, `zarr_aoi/`) each spin up a localhost tile daemon on a
  random port that answers with `Access-Control-Allow-Origin: *` so the
  template's cross-port iframe can read tiles. The loopback bind is *not* the
  boundary here: a malicious page open in the same browser can fetch
  `http://127.0.0.1:<port>/...` cross-origin, and open CORS would let it read
  the reply. So each daemon mints a random token at startup and requires it
  (`?t=<token>`) on every endpoint except `/ping`; the template gets the token
  from the daemon handshake and threads it into every request. A foreign page
  can't produce a valid request even if it guesses the port. The token lives
  in the daemon's state file, so it is only as private as the local
  filesystem — which is consistent with the trust model above (local read is
  already out of scope; this guards the *browser* boundary).
- **`/api/fs/raw` never serves a document on the app's origin.** The route
  reads any absolute path with a content-type guessed from its name, and it is
  a plain GET, so a foreign page can *navigate* the browser to it (navigation
  is not subject to CORS) and get a local `.html` executing as a first-party
  page — inside the trust boundary, able to send `X-Fused` to `/api/run`. D4's
  concession is about an `.html` file *you* open; this is one the attacker
  picks. So every response from that route carries `X-Content-Type-Options:
  nosniff`, and the scriptable types (`text/html`, `application/xhtml+xml`,
  `image/svg+xml`) are downgraded to `text/plain` when — and only when —
  `Sec-Fetch-Dest`/`Sec-Fetch-Mode` say the request is a document or frame
  load. Subresource fetches are untouched, so a template reading the endpoint
  as data, or an `<img>` pointing at an SVG icon, behaves exactly as before.

## Network / supply chain

Vendored JS (marked, CodeMirror, the geotiff/netcdf/zarr decoders) is
committed and built locally (`scripts/vendor-*/build.sh`) — no CDN, no
network fetch at runtime, by design (D3). A few features are deliberate,
narrow exceptions that fetch something on first use:

- `usd/convert_worker.py` downloads a pinned `usd-core` wheel from PyPI on
  the first `.usd`/`.usdz` conversion (D119).
- `fused_render/chromium` downloads the pinned Chromium (CEF) engine from our
  own GitHub release the first time the experimental `chromium_windows_enabled`
  preference is turned on (D1408): HTTPS only (redirects that leave HTTPS are
  refused), verified against the size and SHA-256 in `chromium/manifest.json`
  before anything is unpacked, and unpacked with a zip-slip guard.
- `docs/install_worker.py` and `latex/install_worker.py` download the
  `typst` and `tectonic` binaries from GitHub Releases on first use.
- `zarr_aoi/tile_server.py` builds a dedicated venv via `uv` (from PyPI) on
  first use of that daemon.

Treat these the same as any other tool that fetches pinned third-party
binaries on demand: review the source before relying on it in a sensitive
environment.

## Local SQL engine for framed canvas pages

A canvas node's framed workbench page can run SQL on the local DuckDB engine
whenever the engine is installed; there is no switch (D1499). It does so only
through the node template, which accepts messages from that frame alone,
validates them, and calls the loopback routes itself; the page has no route
access of its own. The engine is confined to its own files directory and to
`https://` reads (SPEC §55.4): no other local path is readable or writable.
What stays open: outbound `https://` reads to any host (and wherever such a
host redirects, including an `http://` address, §55.4), files the page
registers (kept for the engine's life, visible to every session), and the CPU,
memory and disk the queries use. The frame is also handed the saved canvas the
sync last read (it can hold parameters and tokens; the stored copy is readable
by the user only), which it could fetch itself with the token it already holds.
The framed page can also ask the host to run UDFs of its own canvas (never of
another canvas or environment) and gets a result handle back; the runtime's
own confirmation dialogs still appear, and the frame cannot answer them. It
can pick the result's format and a tile for those runs, and can read back the
bytes of results it was handed a handle for in its current document (by that
handle only, through the host; the results route allows no other origin).

## Native browser tabs

Browser tabs (docs/BROWSER_TABS.md, behind the opt-in `browser_tabs_enabled`
flag, macOS on Apple Silicon only) show **arbitrary web pages** in the app's own
Chromium engine, signed in to whatever the user signs in to, and let experts
and tasks act on them. That is the first time content the user did not write
runs inside the app process's engine, and the first time agents with a shell
and the user's files read pages a third party controls. What guards it:

- **No door from a page to the app (D1696).** A tab's page gets none of the
  shell's script-message shims and its messages are dropped; requests to a
  loopback host on the app's port, `file:` and the app's deep-link scheme are
  refused by the engine (navigations, subresources, fetch, workers, redirects)
  and by the API and agent tools, which open only `http`, `https` and
  `about:blank` and never this server's own pages. The engine's block matches
  literal loopback forms only; a public name that resolves to 127.0.0.1
  (`localtest.me`, DNS rebinding) is refused by the **server** (D1698): while
  the flag is on and the tab engine is usable, every HTTP request to the
  loopback server whose `Host` is not `127.0.0.1:<port>`, `localhost:<port>`
  or `[::1]:<port>` gets a 403 and every such WebSocket handshake is closed
  (`server/loopback_guard.py`; requests through the LAN listener keep its own
  Host allow-list; with the flag off, forwarded names keep working). The API
  and agent tools also refuse this server's port, and only this port, under
  any loopback or unspecified spelling or for a name resolving to one. Mutating
  routes still need `X-Fused: 1` (D36). Every permission prompt is denied,
  downloads go to the profile's own folder, a popup opens only with a user
  gesture and is the user's tab, never an agent's (D1701), and no remote
  debugging port is ever opened: agents use CDP in-process (D1693).
- **Profiles are separate request contexts (D1691).** Never the shell's global
  context, which holds the app's own state; each profile's cookies sit in its
  own folder (`0700`), sealed with the bots' Keychain key when its last tab
  closes and at quit if the user turned **Encrypt at rest** on; the plaintext
  is deleted only after the archive has been read back (D1692, D1702).
- **Agents need a grant (D1694, D1695).** No expert or task may use a profile
  until the user allows it in Preferences. A risky action raises an approval
  card every time and is refused when nobody can answer (D1699): the element
  is re-read from the page right before acting, and a click on a commit word
  ("Confirm", "Allow", "Send", …), a form's submit control or an unlabelled
  element, a typed text with Enter, or an Enter/Space on a control asks
  (search fields aside); after
  the answer the same element must still be there on the same page, and each
  allow is spent once. The rule is not airtight: other words and languages
  ("Continue"), forms that submit on change, links with side effects and the
  instant between the re-read and the input get through. Password, one-time
  code and card fields' values never reach an agent (screenshots aside, D1700);
  agents cannot upload local files into a page; page text reaches them marked
  as untrusted. The user can take a tab over at any moment, which stops an
  agent's action at its next step. These grants and
  cards bind **experts** and **tasks whose shell needs approval**. They do not
  bind a task session that already has an unrestricted shell: such a session
  can read its run's browser secret from disk or call the local API directly,
  so for it the browser tools add convenience, not a boundary.

Still open (D1697): the engine runs without the macOS sandbox (`no_sandbox`);
it uses Chromium's mock keychain, so an unsealed profile's cookies are readable
by anything that can read the folder; the shell and every profile share one
browser process; the machine's LAN addresses are reachable from a tab, and so
are the app's OTHER loopback listeners (the tab block and the Host guard cover
the main server's port only; the canvas embed proxy, for one, serves a
top-level navigation, `Sec-Fetch-Site: none`, with the deployment's token);
page text is still untrusted input to an agent that has a shell (prompt
injection); and the engine must be kept current with Chromium's security
releases. None of the native code has been run on a Mac yet.

## Hosted deploy via the `fused` CLI

Publishing a page to a hosted URL is a manual, terminal-only workflow: export
a bundle with `POST /api/export`, then run the external `fused` CLI directly
(`fused share create`) against it. fused-render used to broker this in-app —
a Preferences "Fused account" sign-in tab (`/view/_prefs?tab=account` —
D111/D112, D125) that shelled out to `fused cloud login`, and a preview-header
"Deploy" button that drove `fused share` — but both surfaces (and
`fused_render/account.py`/`fused_render/deploy.py`) are removed; fused-render
no longer shells out to the `fused` CLI or reads/writes any of its
credentials itself. The JWT and any data-plane keys still live entirely in
the CLI's own credential file and OS keyring, managed only by the user
running the CLI directly. Deployed pages are still served as **public
capability links** — anyone with the URL can view them — which remains a
deliberate v1 trade-off (D78), not an oversight.

## Secrets at rest

**Hugging Face**: this app stores no Hub token. The **Log in to Hugging Face**
button in Preferences drives `huggingface_hub`'s own browser login (OAuth device
code) and *`huggingface_hub`* persists the result — the same files a
`hf auth login` in a terminal writes, `~/.cache/huggingface/token` and
`~/.cache/huggingface/stored_tokens`, owner-only (`0600`, with the directory at
`0700`) as of `huggingface_hub` 1.28's `utils/_auth.py`. They are not encrypted;
neither is any other CLI's token file. Three consequences worth knowing: the
token is **never sent to the browser** — the Preferences page is told only
whether you are signed in and under what account name — it is **not written into
model-download processes** (they call hf and find it themselves), and **Log out
removes the active login from that shared store**, so it signs the machine out
of Hugging Face rather than only out of this app. Grant the login read access if
you only intend to download models.

## Reporting a vulnerability

If you find a security issue, please open a
[private security advisory](https://github.com/fusedio/fused-render/security/advisories/new)
on this repository rather than a public issue. Given the trust model above,
most impactful reports will concern the things actually meant to hold — the
`X-Fused` cross-origin POST guard (D36), the tile-daemon access token (D122),
and the `127.0.0.1` bind itself — rather than the local filesystem/code-execution
access that is the intended design.
