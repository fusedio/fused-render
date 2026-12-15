# fused-render in a Codespace

Runs the dev server on a GitHub Codespace (or any devcontainer host) so it
uses that machine's CPU and memory instead of your laptop's.

## Create it

GitHub → the repo → **Code → Codespaces → Create codespace** on your branch.
First build takes a few minutes (`post-create.sh`: Python 3.12 venv, npm
install, shell build, bun).

## The server starts by itself

`postStartCommand` runs `.devcontainer/start-server.sh` on every start, which
launches `scripts/dev.sh --no-browser --port 8777` in the background. Watch it
with `tail -f /tmp/fused-render-dev.log` and wait for
`==> ready: http://127.0.0.1:8777/`. Restart by running the script again; stop
with `scripts/dev.sh --cleanup`.

## Let Claude test the same server

Claude Code and Playwright (headless Chromium) are preinstalled. In a codespace
terminal run `claude remote-control` (sign in once). A Claude session can then
attach to this codespace and drive http://127.0.0.1:8777 itself while you use
the same server through the forward below.

## Open it in your browser — via localhost

The server only accepts WebSockets whose Host is `127.0.0.1`/`localhost`, so
the codespace's `https://…-8777.app.github.dev` URL loads pages but breaks the
terminal, chat and live updates. Forward the port to your own machine instead,
either way:

- **gh CLI** (no editor needed), on your laptop:

  ```bash
  gh codespace ports forward 8777:8777
  ```

  then open http://127.0.0.1:8777/
- **VS Code desktop** connected to the codespace forwards 8777 to
  `localhost:8777` on your machine automatically.

## Tests

```bash
.venv/bin/python -m pytest tests/ -q
```

```bash
cd frontend && npm test
```

Don't run pytest while `dev.sh` is starting: it removes
`fused_render/static/shell-dist/index.html` until the watcher's first build
lands, and the server tests fail with `React shell not built` meanwhile. Once
the log says `==> ready:`, a rebuild leaves the old bundle in place.

## Cost

Personal accounts get 120 core-hours and 15 GB of storage free per month
(about 60 h on the default 2-core machine). Stop the codespace when you are
done; a stopped one still counts toward storage.
