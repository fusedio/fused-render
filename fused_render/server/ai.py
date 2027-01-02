import asyncio
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import uuid
from urllib.parse import unquote

from fastapi import APIRouter, Body, Header, Request
from fastapi.responses import (
    FileResponse,
    HTMLResponse,
    JSONResponse,
    RedirectResponse,
    Response,
    StreamingResponse,
)

from fused_render import _wsl, claude_health, jobs
from fused_render.claude_agent import ai_tools_server
from fused_render.ai.runners import formats
from fused_render.server import ai_metrics
from fused_render.server.common import (
    AI_AGENT_PROVIDERS, AI_PROVIDERS, APPLE_MODELS, _require_fused, ai_result,
    ai_usage_tokens, apple_model_for, provider_of_model)
from fused_render.supervisor.paths import STRIPPED_ENV_VARS

router = APIRouter()



# --- /api/ai — inference through the Claude Code CLI --------------------------
#
# fused.ai.text({prompt, ...opts}) lands here. The shell invokes the `claude` binary the
# user already has (Claude Code — its login is the credential) rather than
# pages fetching a model directly: the page stays origin-clean (no API key or
# endpoint baked into authored HTML), and the server is one place to grow
# config/limits later. Wire shape is the house {ok, result,
# error:{type,message}} contract /api/run set; {"stream": true} switches the
# response to NDJSON chunks (see _ai_relay).
#
# The CLI is driven as a bare completion engine: --tools= disables every
# built-in tool, --setting-sources= skips user/project settings and
# CLAUDE.md, --system-prompt-file REPLACES the shipped agent prompt, and
# --no-session-persistence keeps everything off disk.
#
# LATENCY (D168/D169): the CLI is a Node program whose startup alone costs
# ~1.5-2.5s — it dominated every call at haiku sizes. ONE persistent process
# is therefore kept alive in --input-format stream-json mode and RECONFIGURED
# per request over its stdin protocol (all probed on 2.1.220):
#   /clear (a plain user message)        -> wipes conversation context, ~0.7s
#   set_model control_request            -> swaps model AND system_prompt, ~0ms
#   set_max_thinking_tokens ctrl_request -> 0 clamps thinking on ANY model,
#                                           null resets to session default
#   apply_flag_settings control_request  -> sets effortLevel, ~10ms
# Every call therefore sees an empty context (the /clear is what preserves
# D159's isolation property), and only the first call after a crash or server
# start pays a spawn. Requests are SERIALIZED through the one process (a
# local single-user app; calls are seconds) rather than pooled.

# `effort` medium/high/xhigh passes through to Claude Code's own effort
# semantics (the same code path as the interactive /effort command) — only
# effort-capable models (sonnet/opus class) honor effortLevel. Absent or
# "low" means NO THINKING, enforced with the thinking-budget clamp, which
# works on every model including haiku (the default, which otherwise thinks
# by default in stream-json mode). See _AiSession.configure.
_AI_EFFORTS = ("low", "medium", "high", "xhigh")
#: `--mcp-config` for a plain completion: no servers at all (see `_ai_cmd`).
_NO_MCP_CONFIG = '{"mcpServers":{}}'
_AI_DEFAULT_MODEL = "claude-haiku-5-5"
# Callers may name a model by its short name ("opus"), the vocabulary every
# model picker in the app speaks. This relay hands it to the CLI, which is
# happier with a full id, so the short→id mapping lives here, at the one call
# site that needs it.
#
# Ids are unsuffixed aliases, not dated snapshots: a dated id pins a model
# version the user did not choose, and "opus" in the picker meaning last
# quarter's opus is a worse surprise than the alias moving. `_AI_DEFAULT_MODEL`
# is the same alias as the mapping's "haiku" row on purpose: it is the cheap,
# fast model this relay uses for its small utility completions (naming a new
# app, titling a chat) when nobody has expressed a preference — and when a
# caller asks for "haiku" by its short name, it means THIS haiku, not whatever
# the CLI's own alias table resolves to that week.
#
# Keys must cover VALID_DEFAULT_MODELS minus its "" (unset) member; the values
# are argv, so they live inside `_AI_MODEL_RE`'s charset boundary. Both are
# asserted in tests/test_server_ai.py.
_AI_SHORT_MODEL_IDS = {
    "fable": "claude-fable-5",
    "opus": "claude-opus-5",
    "sonnet": "claude-sonnet-5",
    "haiku": "claude-haiku-5-5",
}
# The tiers a call can name (SPEC RH-11, D631) — `common.AI_PROVIDERS`, shared
# with the four capability routes; the module-local alias keeps this file's
# naming. A hosted gateway is the third entry when it arrives, and the wire
# already carries the key it needs.
_AI_PROVIDERS = AI_PROVIDERS
_AI_DEFAULT_SYSTEM_PROMPT = "You are a helpful assistant."
_AI_TIMEOUT_S = 600.0
# How often the remote-Claude activity row re-states itself while a call is in
# flight — a DISPLAY heartbeat and nothing more, the same thing
# `supervisor._QUEUE_TICK_S` is and for the same reason.
#
# The row is opened once and has nothing to report until the answer lands, but
# `jobs.STALE_AFTER_S` (30s) turns any running row with no update in that long
# into *"No longer reporting — the process running it stopped reporting"*:
# dimmed, its ✕ withdrawn, a Dismiss offered instead. A Claude turn routinely
# runs longer than 30s — `_AI_TIMEOUT_S` above allows ten minutes of it, and a
# second call parked on `_AI_SESSION.lock` has not started at all — so without
# this every slow call announced, truthfully as far as the registry could tell,
# that nobody was reporting it, and then succeeded anyway. This is the rule
# `runners/worker_base._heartbeat` states as a CONTRACT: progress whose natural
# granularity is coarser than the stale window has to say "still here".
#
# Well under 30s so a busy loop or a slow machine still leaves margin, and no
# faster than it needs to be: nothing reads these ticks but the clock.
_REMOTE_TICK_S = 10.0
# The row's detail line. Says only that this is remote — the model rides its
# own field (`jobs.py` `Job.model`, a dimmed suffix JobRow draws after the
# title), so the one thing this line is for is the fact a local row's detail
# never states. Named rather than inlined because three sites now write it:
# the opening report, and both sides of the queued swap in `run_once`.
_REMOTE_ROW_DETAIL = "Claude — remote"
# …and what it says while the call is parked behind `_AI_SESSION.lock` — work
# that has not started, which "Claude — remote" alone would show as work in
# progress. `supervisor._QUEUED_DETAIL`'s twin.
_REMOTE_QUEUED_DETAIL = "Queued — another Claude call is in flight"
# A reconfiguration step (/clear, set_model, effort) is local work; one that
# takes longer than this means a wedged process — kill and respawn.
_AI_CTRL_TIMEOUT_S = 10.0
# The explicit override's name, owned by claude_health so the error text below,
# the resolver, and the health endpoint cannot come to disagree about what the
# user is being told to set.
_AI_BIN_ENV = claude_health.BIN_ENV
# Model ids/aliases are a closed charset.
# A cloud alias ("opus") or a Hugging Face repo id ("mlx-community/Qwen3-8B-4bit").
# The slash is the SEAM (SPEC §40): a model id with an org in it names a repo on
# disk, which means local inference, and one without it is a Claude alias. That
# is not a heuristic — a Hub id always has the form `org/name`, and no Claude
# alias ever contains a slash — and it is what lets `fused.ai.text({prompt,
# model})` reach a local model with no `provider` spelled out. Since D631
# the shape rule is the DEFAULT, not the only route: an explicit `provider`
# pins the tier and this function is not consulted.
#
# **The seam gained a second shape (D411) and this is the one place it has to
# be spelled out, because it is genuinely not a slash-shaped id.**
# `llamacpp-text`'s curated ids (`formats.GGUF_RECIPES`) are the GGUF's own
# FILENAME, never a repo id — `"Qwen3.5-4B-Q4_K_M.gguf"` has no `/` at all —
# because a GGUF repo commonly ships two dozen quantizations of one model and
# the filename is what tells them apart (see `llama_text.py`'s own docstring).
# `"/" in model` alone therefore sent every curated llamacpp id down the
# CLAUDE path, as an unrecognised alias, which nothing caught because nothing
# had called `fused.ai()` with one — a bug from the moment `llamacpp-text`
# shipped (D411), not something Piece 1/2 introduced, found while auditing
# this file for what the branch invalidated. No Claude alias has ever ended
# in `.gguf` either, so the fix is the same kind of fact as the slash: an
# uncurated repo id Piece 1 resolves (always `org/name`) already has the
# slash and needs nothing new.
_AI_MODEL_RE = re.compile(r"[A-Za-z0-9._/-]+")


def _is_local_model(model: str) -> bool:
    return "/" in model or model.lower().endswith(formats.GGUF_EXTENSION)


def _local_default_model() -> str | None:
    """What `provider: "local"` with no `model` runs: the catalog's default
    text model for the runner serving this machine (`catalog.default_for`,
    position 0 — the smallest, deliberately), or None when no text runner
    resolves here. Lazy import, as `_images_unsupported_by_runner` does, so
    this module keeps its import-time independence from the runtime router."""
    from fused_render.ai import catalog, registry
    return catalog.default_for(registry.TEXT_GENERATION)


def _local_unavailable_reason() -> str | None:
    from fused_render.ai import registry
    return registry.unavailable_reason(registry.TEXT_GENERATION)


def _ai_error(type_: str, message: str, status: int = 502,
              fix: str | None = None) -> JSONResponse:
    err = {"type": type_, "message": message}
    if fix:
        # fixes.py: the cause is known here (CLI missing, signed out), so the
        # page's error draws the button to the screen that fixes it.
        err["fix"] = fix
    return JSONResponse({"ok": False, "error": err}, status_code=status)


def _claude_fix(error: str) -> str | None:
    """`agent-login:claude` when a Claude-tier failure is the CLI signed out —
    agent.py `_account_fix`, the same markers the chat's sign-in sentence keys
    on. None otherwise (a limit, a crash: no screen fixes those)."""
    try:
        from fused_render.claude_agent.agent import _account_fix

        return _account_fix(error or "", "claude") or None
    except Exception:  # noqa: BLE001 — a button, never a reason to fail the reply
        return None


def _fix_field(fix: str | None) -> dict:
    return {"fix": fix} if fix else {}


def _ai_failed(model: str, type_: str, message: str, status: int = 502,
               fix: str | None = None):
    """An error response that is also COUNTED (AI-12): a call that reached for a
    model and got nothing back.

    Only for failures past the validation gate, and only for calls that asked a
    model for text and got none. A malformed body is refused with `_ai_error`
    and counted nowhere — nothing was asked of a model — and neither is a 409
    from a model that is still loading, which did the thing AI-5 designed it to
    do. Both would make the one number that means "the AI is not working" mean
    something else as well.
    """
    ai_metrics.record_failure(model, type_)
    return _ai_error(type_, message, status=status, fix=fix)


def _claude_seconds(data: dict) -> float | None:
    """How long the CLI says the turn took, in seconds.

    `duration_api_ms` when the result event carries it — it is the model's own
    time, without the CLI's process overhead around it, which is what makes a
    tokens/second figure a statement about the MODEL. `duration_ms` otherwise.
    """
    for key in ("duration_api_ms", "duration_ms"):
        ms = data.get(key)
        if isinstance(ms, (int, float)) and not isinstance(ms, bool) and ms > 0:
            return ms / 1000.0
    return None


# Where Claude Code installs `claude`, for when it isn't on the PATH this
# process inherited — the packaged app's PATH is the supervisor's, not a
# shell's, and a Finder/Dock-launched .app misses ~/.local/bin and Homebrew.
#
# IMPORTED, not written here. These used to be two literal tuples, and the app
# held four such lists across this module, claude_config/lib.py, and the
# retired learn and sessions bundled content. Any directory
# only some of them knew about was a directory where the app disagreed with
# itself: a CLI in `~/.bun/bin` gave a working Preferences → Claude config tab
# and an `ai_unavailable` from `fused.ai()` on the same machine. claude_health
# owns the union now, and this name stays as the module-local alias every
# function and test below already reads.
#
# The claude chat template (claude_agent/agent.py) still keeps its own copy.
# That is deliberate duplication, not a missing import: a template is standalone
# user-forkable code and may not import the app (D166). It is pinned to this
# list by tests/test_claude_health.py rather than left to drift.
_CLAUDE_POSIX_CANDIDATES = claude_health.POSIX_CANDIDATES


def _claude_bin() -> str | None:
    """Path to the claude CLI: FUSED_RENDER_CLAUDE_BIN overrides, else PATH,
    else the known install locations. None when nothing is found —
    the caller turns that into an `ai_unavailable` error."""
    forced = os.environ.get(_AI_BIN_ENV)
    if forced:
        return forced
    found = _wsl.which("claude")
    if found:
        return found
    for candidate in _CLAUDE_POSIX_CANDIDATES:
        path = os.path.expanduser(candidate)
        # claude_health.executable, NOT a local isfile. This walks the SAME list
        # claude_health.resolve does, so a check that differed between them would
        # put the health report and the spawn on different binaries: a
        # non-executable dud early in the list (a truncated download, a botched
        # install) is skipped there and taken here, so the first-run strip would
        # call the install ready while every session died on the dud. That is the
        # exact contradiction the shared list was introduced to end.
        if claude_health.executable(path):
            return path
    return None


def _ai_cmd(bin_path: str, model: str, sp_file: str, mcp_config: str = _NO_MCP_CONFIG,
            allowed_tools: str | None = None) -> list[str]:
    """The stream-json spawn command for the persistent completion process.

    --input-format stream-json is what makes the warm instance possible: the
    process starts, loads Node + the CLI, and then WAITS for messages on
    stdin — so the expensive startup happens once, before any prompt exists.
    --verbose is required by the CLI whenever --output-format stream-json is
    used (it exits 1 without it). --include-partial-messages is always on:
    the extra stream_event lines cost nothing to skip in non-streaming mode,
    and one spawn shape serves both modes. No --max-turns: the instance is
    multi-turn by design (per-request isolation comes from /clear, not from
    process death).

    The user prompt travels over stdin as a stream-json message (which also
    dodges the OS argv size cap for the documented embed-JSON-aggregates
    pattern), the system prompt goes via --system-prompt-file (`sp_file`, our
    own tempdir path) at spawn and via the set_model control_request
    afterwards, and the model is charset-validated (_AI_MODEL_RE).

    `mcp_config` is the `--mcp-config` value (inline JSON or a file path;
    `_NO_MCP_CONFIG` for a completion) and `allowed_tools` the
    `--allowed-tools` pattern pre-approving a tools run's bridge, if any."""
    return [
        bin_path,
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--include-partial-messages",
        "--verbose",
        "--model", model,
        "--system-prompt-file", sp_file,
        # Single-token equals form, never a separate "" argv element.
        # (Verified against claude 2.1.220: parses identically, same 544
        # input tokens.)
        "--tools=",
        "--setting-sources=",
        "--no-session-persistence",
        # `--tools=` strips the BUILT-IN tools only: the user's claude.ai
        # connectors (remote MCP servers the account carries) still attach
        # after init, and a model with "Claude Docs" tools in front of it
        # answers a tool-shaped prompt by calling them, or refuses because the
        # tool it was asked for "is not available in this session" (probed
        # 2.1.316, D1460). Strict mode with an explicit config is the one
        # switch that empties the list — an empty one for a completion, the
        # turn's own bridge for a tools run.
        "--strict-mcp-config",
        "--mcp-config", mcp_config,
    ] + (["--allowed-tools", allowed_tools] if allowed_tools else [])


async def _spawn_claude_stream(cmd: list[str], env: dict):
    """Spawn one claude CLI process in stream-json mode; return the process.

    The single subprocess hop, module-level so tests can patch it — the same
    discipline as _fs_stat/_fs_write. The caller writes the user message to
    stdin later (possibly much later, for a prewarmed process) and reads
    events off stdout line by line. `cmd` is an argv list, exec'd directly."""
    kwargs = dict(
        env=env,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        # a result event carrying a big completion is one stdout line; the
        # default 64KiB StreamReader limit would make readline() blow up on it
        limit=16 * 1024 * 1024,
        # close_fds=False forces the posix_spawn path instead of fork()+exec:
        # fork() runs PROJ's pthread_atfork child handler against the server's
        # live proj.db SQLite handle and SIGSEGVs the child (exit -11). Same
        # fix as executor.py's worker spawn — see the full story there and in
        # tests/test_worker_forksafe.py.
        close_fds=False)
    return await asyncio.create_subprocess_exec(*cmd, **kwargs)


async def _ai_spawn(bin_path: str, model: str, system_prompt: str,
                    mcp_config: str = _NO_MCP_CONFIG,
                    allowed_tools: str | None = None,
                    env_extra: dict | None = None):
    """Write the system-prompt file, build the command and spawn the
    stream-json process; the sp file's path rides on the process object so
    _ai_reap can delete it when the process is reaped (the instance outlives
    any single request, so the file must too).

    The env is os.environ minus the interpreter-identity vars (the packaged
    app's PYTHONHOME would break the system python3 the CLI's hooks and shell
    prefix run); effort/thinking are Claude Code's own semantics now (the
    effortLevel flag setting), not env-var overrides."""
    sp_file = tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", suffix=".txt",
        prefix="fused_render_ai_sp_", delete=False)
    try:
        sp_file.write(system_prompt)
        sp_file.close()
        proc = await _spawn_claude_stream(
            _ai_cmd(bin_path, model, sp_file.name, mcp_config, allowed_tools),
            {**{k: v for k, v in os.environ.items()
                if k not in STRIPPED_ENV_VARS}, **(env_extra or {})})
    except BaseException:
        try:
            os.unlink(sp_file.name)
        except OSError:
            pass
        raise
    proc._fused_ai_sp_file = sp_file.name
    return proc


async def _ai_reap(proc) -> None:
    """Kill a claude process, wait for it, and remove its system-prompt file.

    Shielded: a reap is cleanup that must complete even when the caller is
    being cancelled (client disconnect, server shutdown) — an interrupted
    wait() leaves a zombie and an interrupted unlink leaks the temp file."""

    async def reap():
        try:
            if proc.returncode is None:
                proc.kill()
            await proc.wait()
        except (OSError, ProcessLookupError):
            pass
        sp_file = getattr(proc, "_fused_ai_sp_file", None)
        if sp_file:
            try:
                os.unlink(sp_file)
            except OSError:
                pass

    await asyncio.shield(reap())


class _AiProcFailure(Exception):
    """The claude process died or misbehaved (stdin write failed, stdout hit
    EOF before an expected event, a control request errored or timed out)."""


class _AiSession:
    """ONE persistent claude process, reconfigured per request.

    The process is spawned once (at server startup, or lazily on the first
    call) and then RESET between requests over its stdin protocol instead of
    being killed: /clear wipes the conversation context (~0.7s — what keeps
    one page's prompt out of another's completion), a set_model
    control_request applies the request's model and system prompt (~0ms,
    sent unconditionally — every request fully specifies its own config, so
    the instance carries NO config state between requests, only the process
    handle), and the thinking budget/effort pair is applied per request
    (clamp to 0 for absent/low effort, reset-then-effortLevel otherwise —
    see configure). All probed on claude 2.1.220.

    Requests are SERIALIZED by `lock`: a second concurrent fused.ai call
    waits for the first. Accepted tradeoff — this is a local single-user app,
    calls complete in seconds, and one flat ~350MB Node process beats a
    spawn-per-call churn where every config change paid a 2s cold start.

    Health: a dead instance (crash, auth expiry) is respawned on the next
    request; a request that finds the instance wedged (control timeout,
    write failure) kills it and retries once on a fresh spawn. If a future
    CLI drops the set_model system_prompt field, that same path degrades
    gracefully: the control error triggers a respawn whose argv carries the
    requested config."""

    def __init__(self, mcp_config: str = _NO_MCP_CONFIG,
                 allowed_tools: str | None = None,
                 env_extra: dict | None = None):
        self.lock = asyncio.Lock()
        self._proc = None
        self._ctrl_seq = 0
        self._spawn_task = None  # startup prewarm; ref so it isn't GC'd
        # A tools run's instance (D1460) is built per turn with the turn's
        # bridge in `--mcp-config`, pre-allowed, and MCP_TOOL_TIMEOUT in its
        # env; the shared instance keeps the defaults (no servers).
        self._mcp_config = mcp_config
        self._allowed_tools = allowed_tools
        self._env_extra = env_extra

    # -- lifecycle ---------------------------------------------------------

    async def _spawn(self, model: str, system_prompt: str):
        bin_path = _claude_bin()
        if not bin_path:
            raise _AiProcFailure(
                "claude binary not found on PATH; install Claude Code or "
                f"set {_AI_BIN_ENV} to its location")
        self._proc = await _ai_spawn(bin_path, model, system_prompt,
                                     self._mcp_config, self._allowed_tools,
                                     self._env_extra)
        return self._proc

    async def _discard(self) -> None:
        proc, self._proc = self._proc, None
        if proc is not None:
            await _ai_reap(proc)

    def prewarm_default(self, delay: float = 0.0) -> None:
        """Spawn the instance ahead of the first request (startup hook).
        Fire-and-forget; a missing binary or failed spawn just means the
        first call pays the cold start. `delay` holds the spawn back so it
        does not compete with the first requests and the other startup warms."""

        async def go():
            if delay:
                await asyncio.sleep(delay)
            async with self.lock:
                if self._proc is None:
                    try:
                        await self._spawn(_AI_DEFAULT_MODEL,
                                          _AI_DEFAULT_SYSTEM_PROMPT)
                    except (_AiProcFailure, OSError):
                        pass

        self._spawn_task = asyncio.ensure_future(go())

    async def shutdown(self) -> None:
        task = self._spawn_task
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        async with self.lock:
            await self._discard()

    # -- the stdin reconfiguration protocol ---------------------------------

    def _write(self, obj: dict) -> None:
        try:
            self._proc.stdin.write(
                (json.dumps(obj) + "\n").encode("utf-8"))
        except (OSError, ValueError) as exc:
            raise _AiProcFailure(f"could not write to the claude CLI: {exc}")

    async def _read_event(self, timeout: float) -> dict:
        """The next JSON event line off stdout (non-JSON noise skipped)."""
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                raise asyncio.TimeoutError()
            try:
                line = await asyncio.wait_for(
                    self._proc.stdout.readline(), remaining)
            except asyncio.TimeoutError:
                raise
            except (OSError, ValueError) as exc:
                raise _AiProcFailure(
                    f"could not read from the claude CLI: {exc}")
            if not line:
                raise _AiProcFailure(
                    f"claude CLI exited with code {self._proc.returncode}")
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict):
                return event

    async def _control(self, request: dict) -> None:
        """Send one control_request and await its control_response.

        A wedged reconfiguration (no response within _AI_CTRL_TIMEOUT_S) or
        an error response is an _AiProcFailure — the caller kills and
        respawns. stdin is processed sequentially by the CLI, but each
        response is awaited anyway: determinism, and the error branch."""
        self._ctrl_seq += 1
        request_id = f"fused-{self._ctrl_seq}"
        self._write({"type": "control_request", "request_id": request_id,
                     "request": request})
        deadline = asyncio.get_running_loop().time() + _AI_CTRL_TIMEOUT_S
        while True:
            remaining = deadline - asyncio.get_running_loop().time()
            try:
                event = await self._read_event(max(remaining, 0.001))
            except asyncio.TimeoutError:
                raise _AiProcFailure(
                    f"claude CLI control request ({request.get('subtype')}) "
                    f"did not answer within {_AI_CTRL_TIMEOUT_S:.0f}s")
            if event.get("type") != "control_response":
                continue  # unrelated events (system/*) may interleave
            response = event.get("response") or {}
            if response.get("request_id") not in (None, request_id):
                continue
            if response.get("subtype") == "error" or event.get("error"):
                detail = response.get("error") or event.get("error")
                raise _AiProcFailure(
                    f"claude CLI rejected {request.get('subtype')}: "
                    f"{str(detail)[:300]}")
            return

    async def _clear(self) -> None:
        """Wipe the conversation context: /clear as a plain user message.
        The CLI answers with a conversation_reset event and a zero-cost
        local result (num_turns:0); await the result so the next write
        starts from a settled process. Resets effortLevel, NOT the system
        prompt (probed)."""
        self._write({"type": "user", "message": {
            "role": "user", "content": "/clear"}})
        deadline = asyncio.get_running_loop().time() + _AI_CTRL_TIMEOUT_S
        while True:
            remaining = deadline - asyncio.get_running_loop().time()
            try:
                event = await self._read_event(max(remaining, 0.001))
            except asyncio.TimeoutError:
                raise _AiProcFailure(
                    "claude CLI /clear did not settle within "
                    f"{_AI_CTRL_TIMEOUT_S:.0f}s")
            if event.get("type") == "result":
                return

    async def configure(self, model: str, system_prompt: str,
                        effort: str | None):
        """Make the instance ready for one request; return its process.

        Spawns (or respawns a dead instance) if needed, then: /clear always —
        context isolation between fused.ai calls is not optional; set_model
        with model AND system_prompt unconditionally (~0ms — every request
        fully specifies its own config, no state carried between requests);
        then the thinking budget, unconditionally too (probed on 2.1.220):

        - effort absent or "low": set_max_thinking_tokens 0 — the universal
          no-thinking switch. It works on EVERY model, unlike effortLevel,
          which non-effort-capable models (haiku, the default) silently
          ignore — left to itself, haiku THINKS by default in stream-json
          mode (a one-word answer measured 159 output tokens / ~5s). The
          clamp alone suffices for "low"; no apply_flag_settings is sent
          (the budget clamp overrides effortLevel anyway).
        - effort medium|high|xhigh: set_max_thinking_tokens null — resets
          the budget to the session default, mandatory every such request
          because the clamp PERSISTS across /clear (unlike effortLevel,
          which /clear resets) — then apply_flag_settings{effortLevel}.

        Raises _AiProcFailure/OSError — the caller discards and retries
        once on a fresh spawn."""
        if self._proc is None or self._proc.returncode is not None:
            await self._discard()
            await self._spawn(model, system_prompt)
        await self._clear()
        # system_prompt is always non-empty here (the relay defaults it):
        # the CLI rejects an empty string, and there is no revert-to-default
        # form — the full prompt travels on every request.
        await self._control({"subtype": "set_model", "model": model,
                             "system_prompt": system_prompt})
        if effort is None or effort == "low":
            await self._control({"subtype": "set_max_thinking_tokens",
                                 "max_thinking_tokens": 0})
        else:
            await self._control({"subtype": "set_max_thinking_tokens",
                                 "max_thinking_tokens": None})
            await self._control({"subtype": "apply_flag_settings",
                                 "settings": {"effortLevel": effort}})
        return self._proc


_AI_SESSION = _AiSession()


#: A tool's name as the caller declares it and as the bridge serves it; the
#: CLIs add their own server prefix (`mcp__fused_tools__<name>` on Claude).
_TOOL_NAME_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
_AI_TOOLS_MAX = 64


def _tools_problem(tools) -> str | None:
    """Why this `tools` list is unusable, or None."""
    if not isinstance(tools, list) or not tools:
        return "'tools' must be a non-empty list of {name, description, parameters}"
    if len(tools) > _AI_TOOLS_MAX:
        return f"'tools' may hold at most {_AI_TOOLS_MAX} tools"
    seen = set()
    for index, tool in enumerate(tools):
        if not isinstance(tool, dict):
            return f"'tools[{index}]' must be an object"
        name = tool.get("name")
        if not isinstance(name, str) or not _TOOL_NAME_RE.fullmatch(name):
            return (f"'tools[{index}].name' must be 1-64 characters of "
                    "letters, digits, _ or -")
        if name in seen:
            return f"'tools' names {name!r} twice"
        seen.add(name)
        if tool.get("description") is not None \
                and not isinstance(tool["description"], str):
            return f"'tools[{index}].description' must be a string"
        if tool.get("parameters") is not None \
                and not isinstance(tool["parameters"], dict):
            return f"'tools[{index}].parameters' must be a JSON Schema object"
    return None


class _AiTurn:
    """ONE tools run of `/api/ai` (D1460): the tools the caller declared and
    the calls the model makes through the bridge, answered by the caller.

    The bridge (`claude_agent/ai_tools_server.py`, spawned by the CLI)
    reads `tools` off `GET /api/ai/turns/<id>/tools` and forwards each
    `tools/call` to `POST .../call`, which lands in `call()` here: ONE
    `tool_call` frame goes out on the turn's NDJSON stream and the call
    parks until the caller's `POST .../results` resolves it. `lock`
    serializes the calls — a model that issues parallel `tool_use` blocks
    has them answered one after another, because the browser-side tool
    loop holds one pending round at a time (D2 of the design). Closing the
    turn fails every parked call, so a bridge whose stream went away hears
    an error rather than hanging until its own timeout."""

    def __init__(self, turn_id: str, tools: list, queue: "asyncio.Queue"):
        self.id = turn_id
        self.tools = tools
        self.queue = queue
        self.lock = asyncio.Lock()
        self.pending: dict[str, asyncio.Future] = {}
        self.closed = False

    @classmethod
    def new(cls, tools: list, queue: "asyncio.Queue") -> "_AiTurn":
        """A turn with its id minted but NOT yet reachable by the bridge:
        `register()` is called by the stream generator's first lines, so a
        client that never iterates the response (dropped before the first
        byte — the leak this file documents for Activity rows) leaves
        nothing in `_AI_TURNS`."""
        return cls("turn_" + uuid.uuid4().hex, tools, queue)

    def register(self) -> None:
        _AI_TURNS[self.id] = self

    def close(self) -> None:
        self.closed = True
        _AI_TURNS.pop(self.id, None)
        for fut in self.pending.values():
            if not fut.done():
                fut.set_result({"content": "the AI turn ended before this "
                                           "tool was answered", "isError": True})
        self.pending.clear()

    async def call(self, name: str, tool_input: dict) -> dict:
        """One tool call from the bridge: emit the frame, await the result."""
        async with self.lock:
            if self.closed:
                return {"content": "the AI turn has ended", "isError": True}
            call_id = "call_" + uuid.uuid4().hex[:12]
            fut = asyncio.get_running_loop().create_future()
            self.pending[call_id] = fut
            self.queue.put_nowait({"type": "tool_call", "id": call_id,
                                   "name": name, "input": tool_input})
            try:
                return await asyncio.wait_for(fut, _AI_TIMEOUT_S)
            except asyncio.TimeoutError:
                return {"content": f"no result for tool {name!r} within "
                                   f"{_AI_TIMEOUT_S:.0f}s", "isError": True}
            finally:
                self.pending.pop(call_id, None)

    def resolve(self, call_id: str, content: str, is_error: bool) -> bool:
        fut = self.pending.get(call_id)
        if fut is None or fut.done():
            return False
        fut.set_result({"content": content, "isError": is_error})
        return True


_AI_TURNS: dict[str, _AiTurn] = {}


def _tools_mcp_spec(turn: _AiTurn) -> dict | None:
    """`{"command", "args", "env"}` of the bridge process for `turn`, the
    shape every CLI's MCP config takes (`agent_oneshot.prepare` spells each
    CLI's), or None when the server's origin is unpublished (nothing to
    call back). `sys.executable`, matching how the app spawns every other
    helper (the packaged .app's bundled python)."""
    origin = (os.environ.get("FUSED_RENDER_ORIGIN") or "").rstrip("/")
    if not origin:
        return None
    return {
        "command": sys.executable,
        "args": [os.path.abspath(ai_tools_server.__file__)],
        "env": {
            "FUSED_RENDER_ORIGIN": origin,
            "FUSED_AI_TURN": turn.id,
            "FUSED_AI_TOOL_TIMEOUT": str(int(_AI_TIMEOUT_S)),
            # UTF-8 stdio whatever the locale (permission_server's reason).
            "PYTHONUTF8": "1",
        },
    }


def _ndjson_frame(item) -> str:
    """One NDJSON line: a text delta, or a frame the turn queued whole."""
    frame = item if isinstance(item, dict) else {"type": "chunk", "text": item}
    return json.dumps(frame) + "\n"


#: Image types the Claude API accepts as a base64 `image` block, by file
#: extension. Anything else (HEIC, TIFF, BMP, SVG, PDF) is refused up front —
#: the API would reject it a subprocess hop later with a far less useful
#: sentence — so a caller converts first (`sips -s format png` on macOS).
_CLAUDE_IMAGE_TYPES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp",
}
#: Per-image byte cap on the Claude tier: the API refuses an image block over
#: 5 MB, and base64 grows the bytes by a third, so the file itself must stay
#: under 3.75 MB. Checked here so the refusal names the file, not an opaque
#: API error after the round trip.
_CLAUDE_IMAGE_MAX_BYTES = 3_750_000


def _claude_image_blocks(images: list[str]) -> tuple[list[dict] | None, str | None]:
    """`images` (absolute paths, already resolved) as Claude API `image`
    content blocks, or (None, why-not).

    The Claude CLI has no attachment flag, but its stream-json stdin protocol
    carries a full API user message, and an `image` block with a base64
    `source` is part of that message shape — so a picture travels the same
    way the prompt already does, never through argv. Read eagerly and fully
    here so a missing or oversized file is a `bad_request` naming it, instead
    of the CLI's own error a subprocess hop later."""
    import base64
    blocks = []
    for path in images:
        ext = os.path.splitext(path)[1].lower()
        media = _CLAUDE_IMAGE_TYPES.get(ext)
        if not media:
            return None, (f"'images': {path!r} is not a type Claude accepts "
                          f"({', '.join(sorted(_CLAUDE_IMAGE_TYPES))}); convert "
                          "it to PNG or JPEG first")
        try:
            size = os.path.getsize(path)
        except OSError:
            return None, f"'images': {path!r} does not exist or is not readable"
        if size > _CLAUDE_IMAGE_MAX_BYTES:
            return None, (f"'images': {path!r} is {size} bytes; Claude accepts "
                          f"at most {_CLAUDE_IMAGE_MAX_BYTES} per image — "
                          "downscale it first")
        try:
            with open(path, "rb") as fh:
                data = fh.read()
        except OSError as exc:
            return None, f"'images': could not read {path!r}: {exc}"
        blocks.append({"type": "image", "source": {
            "type": "base64", "media_type": media,
            "data": base64.b64encode(data).decode("ascii")}})
    return blocks, None


async def _ai_drive(proc, prompt: str, timeout: float, on_delta=None,
                    image_blocks: list[dict] | None = None) -> dict:
    """Write the user message to a stream-json process and read events until
    the terminal `result` line; return it parsed.

    `on_delta(text)` is called per text_delta when streaming (thinking_delta
    and every other event type are skipped). `image_blocks` (from
    `_claude_image_blocks`) go BEFORE the text in the same user message, the
    order the API documents for image-then-question prompts. The timeout
    covers message-write to result. Raises asyncio.TimeoutError or
    _AiProcFailure (died/EOF/garbage before a result — the process is reaped
    on EOF; the session notices its death via returncode on the next
    request)."""
    content = list(image_blocks or []) + [{"type": "text", "text": prompt}]
    message = json.dumps({"type": "user", "message": {
        "role": "user", "content": content}})
    deadline = asyncio.get_running_loop().time() + timeout
    try:
        proc.stdin.write((message + "\n").encode("utf-8"))
        await proc.stdin.drain()
    except (OSError, ValueError) as exc:
        raise _AiProcFailure(f"could not write to the claude CLI: {exc}")
    while True:
        remaining = deadline - asyncio.get_running_loop().time()
        if remaining <= 0:
            raise asyncio.TimeoutError()
        try:
            line = await asyncio.wait_for(proc.stdout.readline(), remaining)
        except asyncio.TimeoutError:
            raise
        except (OSError, ValueError) as exc:  # ValueError: line over limit
            raise _AiProcFailure(f"could not read from the claude CLI: {exc}")
        if not line:  # EOF before a result event: the process died on us
            stderr = b""
            try:
                stderr = await asyncio.wait_for(proc.stderr.read(), 5)
            except (asyncio.TimeoutError, OSError, ValueError):
                pass
            await _ai_reap(proc)
            tail = stderr.decode("utf-8", "replace").strip()[-500:]
            raise _AiProcFailure(
                f"claude CLI exited with code {proc.returncode}"
                + (f": {tail}" if tail else ""))
        try:
            event = json.loads(line)
        except ValueError:
            continue  # tolerate non-JSON noise between events
        if not isinstance(event, dict):
            continue
        if event.get("type") == "result":
            return event
        if on_delta is not None and event.get("type") == "stream_event":
            inner = event.get("event")
            if isinstance(inner, dict) \
                    and inner.get("type") == "content_block_delta":
                delta = inner.get("delta")
                if isinstance(delta, dict) \
                        and delta.get("type") == "text_delta" \
                        and isinstance(delta.get("text"), str):
                    on_delta(delta["text"])


def _ai_result_payload(data: dict, requested_model: str):
    """Map a terminal `result` event to the RH-11 result payload.
    Returns (payload, None) on success or (None, error_message).

    `finishReason` is always `"stop"` here: the CLI's result event carries
    no stop reason, and a truncated turn is not something `claude -p`
    reports — so this is the one value that is honestly known, not a guess
    dressed as a vocabulary."""
    try:
        text = data["result"]
    except (LookupError, TypeError):
        return None, "claude CLI returned an unexpected response shape"
    if data.get("is_error") or data.get("subtype") not in (None, "success"):
        if data.get("terminal_reason") == "completed" and data.get("errors"):
            # A finished turn flagged is_error: `result` is the reply, the
            # failure is in `errors` (each entry ends in the CLI's own `[tag]`;
            # D1607).
            text = "; ".join(re.sub(r"\s*\[[a-z_]+\]\s*$", "", str(e)).strip()
                             for e in data["errors"])
        return None, f"claude CLI reported an error: {str(text)[:500]}"
    # The requested model may be an alias (haiku/sonnet/opus); modelUsage is
    # keyed by the full id the CLI actually ran, so prefer that for the echo.
    model_usage = data.get("modelUsage")
    used_model = requested_model
    if isinstance(model_usage, dict) and len(model_usage) == 1:
        used_model = next(iter(model_usage))
    usage = _ai_usage(data.get("usage"))
    payload = ai_result({"text": text}, provider="claude", model=used_model,
                        usage=ai_usage_tokens(usage), finish_reason="stop",
                        metadata={"seconds": _claude_seconds(data)})
    # The counter's own vocabulary rides along under a private key the two
    # call sites pop before replying — the wire never sees it.
    payload["_usage"] = usage
    return payload, None


#: Who may speak in a supplied history. Deliberately not "system" — the system
#: prompt has its own parameter, and letting it arrive twice by two routes is
#: how a caller ends up with two contradictory ones and no way to tell.
_HISTORY_ROLES = ("user", "assistant")


#: Sampling parameter -> (low, high). The wire names, because the worker reads
#: these keys and one spelling should survive the whole trip.
#:
#: `max_tokens`'s ceiling is the load-bearing one and it is not politeness: ONE
#: model is resident per capability and it serves every page on this machine, so
#: an unbounded token budget is not one caller's slow request — it is every
#: other caller blocked behind it. 32k is past any chat turn and short of "this
#: laptop is busy until you notice".
# Wire names are the PAGE's names — camelCase, as on every other `/api/ai/*`
# route (D633). `runtime.js` used to rename these to snake_case on the way in
# and the worker still speaks snake; the one rename now happens where the
# worker request is built (`_local_relay`), not at the bridge.
_SAMPLING = {
    "temperature": (0.0, 2.0),
    "topP": (0.0, 1.0),
    "maxTokens": (1, 32768),
}
#: The closed envelope of `/api/ai` (D413's rule, extended to text by D633):
#: an unrecognised key is a 400 naming it, checked before any other field —
#: the same asymmetry as the other four routes, where `base` is bridge-
#: injected (the page's own `?path=`, for relative `images`) and not a
#: caller-facing option.
_TEXT_OPTIONS = frozenset({
    "prompt", "provider", "model", "systemPrompt", "effort", "history", "raw",
    "images", "temperature", "maxTokens", "topP", "thinking", "tools"})
_TEXT_SERVER_OPTIONS = _TEXT_OPTIONS | {"stream", "base"}


# The wire name of each sampling knob -> the option name a PAGE wrote
# (`runtime.js` maps camelCase to snake_case on the way in), so a warning
# names the thing the author can find in their own code.
_OPTION_NAMES = {"temperature": "temperature", "maxTokens": "maxTokens",
                 "topP": "topP", "effort": "effort", "thinking": "thinking"}


def _unsupported(setting: str, tier: str, why: str) -> dict:
    """One `warnings[]` entry (RH-11, D631): a well-formed option this tier
    cannot honour, DROPPED and reported rather than refused.

    The shape follows the AI SDK's `unsupported-setting` warning so a page
    reads one vocabulary for it. This is the declared-support model the
    provider design called for: with N tiers × M knobs, "400 on anything a
    tier lacks" stops scaling and starts hiding real errors behind tunables.
    It applies to TUNABLES only — a knob whose absence changes quality, not
    meaning. `history` and `raw` stay 400s on the Claude tier:
    dropping those answers a different question than the one asked, which
    is not a degraded answer but a wrong one. (`images` IS honoured on the
    Claude tier since the stdin message gained image blocks — see
    `_claude_image_blocks`.)
    """
    return {"type": "unsupported-setting",
            "setting": _OPTION_NAMES.get(setting, setting),
            "message": f"{_OPTION_NAMES.get(setting, setting)!r} is not "
                       f"supported by the {tier} tier and was ignored — {why}"}


def _local_finish_reason(event: dict, body: dict) -> str:
    """Why a local generation stopped, from its terminal frame.

    `cancelled` when the worker says so; `length` when it produced exactly
    the `max_tokens` the caller set (the worker has no stop-reason field of
    its own, so hitting the cap IS the signal — a reply that stopped one
    token short of it stopped on its own); `stop` otherwise. Vocabulary is
    the AI SDK's `finishReason` subset this app can actually observe.
    """
    if event.get("cancelled"):
        return "cancelled"
    limit = body.get("maxTokens")
    tokens = event.get("tokens")
    if (isinstance(limit, int) and not isinstance(limit, bool)
            and isinstance(tokens, int) and tokens >= limit):
        return "length"
    return "stop"


def _sampling_problem(body: dict) -> str | None:
    """What is wrong with the sampling parameters, or None.

    Bools are refused explicitly: `True` is an `int` in Python and would sail
    through a numeric range check as `max_tokens: 1`, which is a one-token reply
    for a caller who typed something meaningless and deserves to be told.
    """
    for name, (low, high) in _SAMPLING.items():
        value = body.get(name)
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return f"{name!r} must be a number"
        if not low <= value <= high:
            return f"{name!r} must be between {low} and {high}"
    return None


#: How many pictures one request may attach. Bounded for the same reason
#: `max_tokens` is (`_SAMPLING`, above): ONE model is resident per capability
#: and serves every page on this machine, so an unbounded list is not one
#: caller's slow request — it is every other caller's turn behind a request
#: that decided to carry fifty images' worth of placeholder tokens. Eight is
#: past any ordinary "compare these pictures" ask and short of a caller that
#: meant to send a folder.
_MAX_IMAGES = 8


def _images_problem(images) -> str | None:
    """Why this `images` list is unusable, or None. Every tier — this only
    checks the SHAPE: a list of non-empty strings, under the cap. The Claude
    tier then reads the files (`_claude_image_blocks`); a local model's
    worker reads them itself."""
    if not isinstance(images, list):
        return "'images' must be a list of file paths"
    if len(images) > _MAX_IMAGES:
        return f"'images' may not carry more than {_MAX_IMAGES} paths"
    for index, path in enumerate(images):
        if not isinstance(path, str) or not path:
            return f"'images[{index}]' must be a non-empty string"
    return None


def _resolve_images(images: list, base) -> tuple[list | None, str | None]:
    """Page-relative `images`, the rule every other file input on this
    surface follows (RH-1, D633): a relative path resolves against the
    directory of `base`, the calling page's own absolute path, which the
    bridge injects; an absolute path passes through untouched. Before this,
    text was the one verb whose file input had to be absolute."""
    resolved = []
    for path in images:
        path = os.path.expanduser(path)
        # An absolute path passes through UNTOUCHED. Only a relative path is
        # joined and normalised.
        if not os.path.isabs(path):
            if not isinstance(base, str) or not os.path.isabs(base):
                return None, ("'images' must be absolute, or relative to a page "
                              "named by 'base'")
            path = os.path.abspath(os.path.join(os.path.dirname(base), path))
        resolved.append(path)
    return resolved, None


def _images_unsupported_by_runner(model: str) -> str | None:
    """Why the runner that would actually SERVE `model` cannot be handed an
    image, or None.

    `_images_problem` only checks the shape of the list; this checks whether
    the request means anything at all once it reaches a worker. Only
    `mlx-text`'s own worker reads `images` (`mlx_text/worker.py`'s image
    branch, which builds the prompt through `mlx_vlm.prompt_utils.
    apply_chat_template`) — `llamacpp_text`'s shared `generate` (`runners/
    llama_text.py`) reads `messages`/`prompt`/the sampling knobs and nothing
    else, so a picture handed to it is silently dropped on the floor. That
    would read as a confident answer about nothing on Linux, or on a Mac where llama.cpp has been promoted over MLX — not a 400, not a
    warning, just an answer about a photograph the model never saw.

    `_accepts_image` (`ai_runtime.py`, AI-11j) already knows this — it is the
    SAME computation the catalog's attach affordance is drawn from, both the
    engine gate and, for `mlx-text`, whether the specific checkpoint even has
    a vision tower — so it is asked here rather than re-derived: a caller
    that ignores the flag, or a client built before it existed, must not get
    an answer the flag never promised.
    """
    from fused_render.ai import registry
    from fused_render.server.routers import ai_runtime

    runner = registry.resolve_for_model(registry.TEXT_GENERATION, model).runner
    runner_code = runner.code if runner else None
    if ai_runtime._accepts_image(registry.TEXT_GENERATION, runner_code, model):
        return None
    if runner_code is None:
        return "no text-generation runner is available on this machine to read an image"
    return (f"{model!r} cannot be handed an image on this machine — the resolved "
            f"runner ({runner_code!r}) either cannot read a picture at all, or "
            "this checkpoint has no vision tower")


def _history_problem(history) -> str | None:
    """Why this history is unusable, or None. The message is the API's manners:
    a chat client passing the wrong shape should be told which turn and what
    was wrong with it, not handed a 500 from inside a worker."""
    if not isinstance(history, list):
        return "'history' must be a list of {role, content} turns"
    for index, turn in enumerate(history):
        if not isinstance(turn, dict):
            return f"'history[{index}]' must be an object with 'role' and 'content'"
        if turn.get("role") not in _HISTORY_ROLES:
            return (f"'history[{index}].role' must be one of: "
                    + ", ".join(_HISTORY_ROLES))
        if not isinstance(turn.get("content"), str):
            return f"'history[{index}].content' must be a string"
    return None


#: How often the prefill watchdog restates the row while it waits for the
#: first token (`_local_relay`'s `_start_watchdog`). Comfortably under
#: `jobs.STALE_AFTER_S` (30s) — a reporter's own poll cadence has to clear
#: that bar by a wide margin or an ordinary slow prefill trips "stalled" on
#: a row that is, in truth, still doing real work. A module constant rather
#: than a literal so a test can shrink it instead of sleeping through 30s of
#: real prefill.
_TEXT_WATCHDOG_TICK_S = 10.0


def _text_title(prompt: str, model: str) -> str:
    """The row's title: the PROMPT's first line, not the model — the same
    argument `_transcribe_title` makes for using the file name instead of
    the model: the manager may show several of these rows at once, and the
    prompt is what tells them apart, not which model is answering. Capped
    shorter than a render's title (60, not 80): a chat prompt is
    conversational text that wraps ugly past a phrase or two, where an
    image prompt is already terse.
    """
    stripped = (prompt or "").strip()
    first_line = stripped.splitlines()[0] if stripped else ""
    return first_line[:60] or model


def _text_prefill_detail(input_tokens) -> str:
    """What the row's opening tick — and the watchdog behind it — say while
    the worker is still reading the prompt: the phase between a resident
    model accepting the request and its first generated token. Named the
    way `_QUEUED_DETAIL` (supervisor.py) names any other wait a person can
    see, and for the same reason a queued transcription's row does not
    invent a percentage: prefill is one forward pass over the whole prompt,
    not a series of steps with a fraction to report, so this says only that
    it is under way. `input_tokens` is `None` whenever the worker cannot
    count it (`mlx_text/worker.py`'s image path, by design — see that
    module's own comment on `_prompt_tokens`), and the sentence has to read
    correctly either way rather than print "None tokens".
    """
    if isinstance(input_tokens, int):
        return f"Processing the prompt — {input_tokens} tokens…"
    return "Processing the prompt…"


def _local_usage(event: dict) -> dict:
    """The `usage` a local worker's terminal frame becomes.

    Same Anthropic-style names the Claude tier promises (RH-11), from the
    worker's own vocabulary: it counts the tokens it GENERATED as `tokens` and
    the prompt it read as `input_tokens` (AI-3). `input_tokens` is None from a
    runner that cannot count it — a tokenizer that refused the string, or a
    worker built before the count existed — and `null` is the honest answer
    there, never a zero, which would state that the model read nothing.

    `seconds` rides along because the local tier is the one that measures it;
    the Claude tier's duration is passed to the counter separately (AI-12a).
    """
    return {"input_tokens": event.get("input_tokens"),
            "output_tokens": event.get("tokens"),
            "seconds": event.get("seconds")}


def _local_relay(model: str, prompt: str, system_prompt: str, stream: bool,
                 body: dict, warnings: list | None = None, page: str = "",
                 requester_id: str = "", requester_label: str = ""):
    """One completion from a model resident on THIS machine (SPEC §40).

    Same wire shape as the Claude path, deliberately: `{ok, result:{text, model,
    usage}}`, or NDJSON `{"type":"chunk","text"}` lines closed by `{"type":"done"}`
    when streaming. A page swapping `model: "opus"` for
    `model: "mlx-community/Qwen3-8B-4bit"` should have to change nothing else,
    and `fused.ai`'s own streaming reader is already written against that shape.

    A model that is not resident answers **409 with the job id of the load this
    call just started** — see `supervisor.generate_text`. That is a real state,
    not an error to swallow: the page can show the download it just caused.

    `page` is the calling page (`/api/ai`'s `X-Fused-Page`), threaded into
    the row this call opens below — the destination a click on it goes to.
    """
    from fused_render.ai import supervisor

    # Prior turns first, then the one being asked. Validated by the caller, so
    # only the two fields the worker's chat template reads are passed on —
    # anything else a client kept on its own turns (timestamps, ids) is its
    # business and not the model's.
    history = body.get("history") or []
    messages = [{"role": turn["role"], "content": turn["content"]} for turn in history]
    messages.append({"role": "user", "content": prompt})
    if system_prompt and system_prompt != _AI_DEFAULT_SYSTEM_PROMPT:
        messages.insert(0, {"role": "system", "content": system_prompt})
    request = {
        # `prompt` is the worker's raw path: it hands the text to the model with
        # no chat template. Sending both lets the worker pick, and it prefers
        # `prompt` — so this is only set when the caller asked for raw.
        **({"prompt": prompt} if body.get("raw") else {}),
        "messages": messages,
        # The worker's vocabulary is snake_case; the wire's is the page's
        # camelCase (D633). This is the one place the two meet.
        "max_tokens": body.get("maxTokens"),
        "temperature": body.get("temperature"),
        "top_p": body.get("topP"),
        # Wire name -> worker vocabulary, the one place camelCase meets
        # snake_case (D633), same as every other sampling knob above. `None`
        # (unset) is filtered out just below, same as the others — the
        # worker's own default (thinking ON, D886) is what then applies.
        "enable_thinking": body.get("thinking"),
        # Absolute paths on THIS turn only (mlx_text/worker.py's own boundary,
        # AI-11j) — a LIST, unlike `/api/ai/image`'s single `image`, because a
        # VLM's chat template is told `num_images` and asking about two
        # pictures at once is the ordinary case for this capability, where an
        # edit always has exactly one base image. Omitted entirely rather than
        # sent empty: `images: []` on every call would be a needless departure
        # from the worker's "absent = today's text path" contract for every
        # model that never uses it.
        **({"images": body.get("images")} if body.get("images") else {}),
    }
    request = {k: v for k, v in request.items() if v is not None}

    try:
        events = supervisor.generate_text(model, request, requester_id=requester_id,
                                          requester_label=requester_label)
        first = next(events, None)
    except supervisor.ModelNotReady as e:
        # NOT counted as a failure (AI-12b). This call did exactly what AI-5
        # says it should: a model that is not resident cannot answer in the
        # seconds a caller has, so the load STARTS and the job id comes back —
        # the caller is meant to watch it and ask again. Counting that beside a
        # timeout or a missing binary is how "3 failed" comes to mean "one
        # model is downloading", which is the conflation this rule exists to
        # prevent: the number has to mean one thing. NO row opens here either
        # (`text_row_fields`'s own docstring) — the load's own row already
        # covers this wait, and a second row for it is exactly the doubling
        # `_wait_ready`'s merge exists to remove elsewhere.
        return JSONResponse(
            {"ok": False, "error": {"type": "model_loading", "message": str(e),
                                    "jobId": e.job_id}},
            status_code=409)
    except supervisor.ModelSlotConflict as e:
        # Also NOT counted (AI-12b), same rationale as ModelNotReady just
        # above: this is the request path doing exactly what the conflict
        # rule designed it to do — refuse to keep evicting — not the model
        # failing to answer. Unlike ModelNotReady this is terminal: a caller
        # that only retries on `model_loading` must not retry on this one.
        return JSONResponse({"ok": False, "error": e.to_wire()}, status_code=409)
    except supervisor.SupervisorError as e:
        return _ai_failed(model, "ai_unavailable", str(e), status=502)

    # Past here the model was already resident and answered enough to begin
    # generating — `first` came back with no exception — so THIS call earns
    # its own Activity row (image/video/transcription already get one; text
    # was the one kind that reported nowhere). Minted here, not inside
    # `generate_text`: this relay is where the done-frame/error-demotion
    # logic already lives for both the streaming and non-streaming shapes,
    # and it is the caller that mints ids for the other kinds too
    # (`image_job_id`, `transcribe_job_id`).
    job = supervisor.text_job_id(uuid.uuid4().hex)
    row = supervisor.text_row_fields(_text_title(prompt, model), model, page)

    def tick(**over) -> None:
        """One report, always restating the row's full identity — a row can
        be REBUILT from scratch on any tick (`jobs._sweep` evicts the least
        recently updated running row once `MAX_JOBS` bites), so a tick that
        omitted `title`/`cancellable`/`unit` would recreate a row missing
        them rather than update the one already showing. See
        `transcribe_row_fields`'s docstring for the argument in full."""
        supervisor._report(job, **row, **over)

    # The opening detail names whichever phase `first` actually landed in.
    # `mlx_text/worker.py` sends a `prefill` frame before its first token —
    # naming the size of the prompt it is chewing on when it can count it —
    # but `llama_text.py`'s runner has no such frame and starts straight on
    # `chunk`; either way `first` is what walk() below yields as the loop's
    # own first iteration, so nothing here is dropped, only DESCRIBED before
    # the loop starts.
    opening_detail = "Processing the prompt…"
    if first is not None and first.get("type") == "prefill":
        opening_detail = _text_prefill_detail(first.get("input_tokens"))
    tick(state="running", done=None, total=None, detail=opening_detail)

    # **The prefill watchdog.** `stream_generate` yields nothing at all until
    # the whole prompt has been read — one forward pass, seconds of real
    # work on a long context — and with no tick in that window the row would
    # cross `jobs.STALE_AFTER_S` (30s) and read as "no longer reporting"
    # about work that is genuinely still running. This is honest reporting,
    # not a fake pulse: the stream is open and the worker has not errored,
    # so restating "processing the prompt" on an interval is a true
    # statement about live work, the same discipline `_wait_ready`'s merged
    # tick and `_MeasurementRow`'s benchmark watcher already follow for
    # their own long silent phases. Stopped the moment real progress
    # arrives (the first `chunk`) or the call ends any other way — a daemon
    # thread that outlived the request would keep ticking a row nothing is
    # generating for any more.
    stop_watchdog = threading.Event()

    def _watchdog() -> None:
        while not stop_watchdog.wait(_TEXT_WATCHDOG_TICK_S):
            tick(state="running", done=None, total=None, detail=opening_detail)
            # The ✕ is polled HERE as well as between chunks below, because
            # prefill is precisely the window where it would otherwise sit
            # inert: the row draws a cross from its very first tick
            # (`cancellable=True`), and on a long context a minute can pass
            # before the loop reaches its first chunk-boundary check. A cross
            # that does nothing for a minute is a worse row than one with no
            # cross at all — stopping a prompt that is still being READ has
            # to stop it, not queue the cancel behind the first token of an
            # answer nobody wants any more.
            if supervisor._cancel_requested(job):
                supervisor.cancel_generation()

    watchdog = threading.Thread(target=_watchdog, daemon=True, name="ai-text-watchdog")
    watchdog.start()
    watchdog_stopped = False

    def _stop_watchdog() -> None:
        nonlocal watchdog_stopped
        if not watchdog_stopped:
            stop_watchdog.set()
            watchdog.join(timeout=2.0)
            watchdog_stopped = True

    count = 0
    reported_terminal = False

    def walk():
        """The events, with the one already pulled off put back in front —
        and the row's own lifecycle folded in, so both the streaming and
        non-streaming loops below drive it identically rather than each
        reimplementing the same ticks.

        Cancellation is cooperative, the same channel the benchmark tab's
        own Stop button uses (`ai/benchmark.py`'s `_MeasurementRow._poll_
        once`): a pressed ✕ is forwarded to `supervisor.cancel_generation`,
        which POSTs `/cancel` to the resident worker — the worker's own
        generation loop is what actually stops, replying with a `done`
        frame carrying `cancelled: true` and the tokens it had made by then.
        Checked between chunks, not on every event, because that is the
        cadence real progress arrives on; a cold prefill has nothing to
        check between.
        """
        nonlocal count, reported_terminal

        def _all_events():
            if first is not None:
                yield first
            yield from events

        try:
            for event in _all_events():
                etype = event.get("type")
                if etype == "chunk":
                    _stop_watchdog()
                    count += 1
                    tick(state="running", done=count, total=None, detail="Generating…")
                elif etype == "done":
                    _stop_watchdog()
                    reported_terminal = True
                    if event.get("cancelled"):
                        tick(state="cancelled", done=count, total=None,
                             detail=f"Cancelled after {count} "
                                    f"token{'' if count == 1 else 's'}")
                    elif not event.get("ok", True):
                        tick(state="error", done=count, total=None,
                             message=str(event.get("error") or "generation failed"))
                    else:
                        tick(state="done", done=count, total=count,
                             detail=f"Generated {count} token{'' if count == 1 else 's'}")
                yield event
                if etype == "chunk" and supervisor._cancel_requested(job):
                    supervisor.cancel_generation()
        finally:
            # Every exit that is not a `done` frame — the client aborting a
            # stream mid-generation (`GeneratorExit`, thrown here once this
            # generator is garbage-collected out from under an abandoned
            # response), a `SupervisorError` reading the socket, anything
            # unforeseen — still has to leave the row in a TERMINAL state:
            # a row stuck at "running" forever is the one failure this
            # feature exists to avoid, worse than a row that says "error"
            # for a call nobody was watching any more.
            _stop_watchdog()
            if not reported_terminal:
                reported_terminal = True
                tick(state="error", done=count, total=None,
                     message="generation stopped before it finished")

    warnings = list(warnings or [])
    if not stream:
        text, think, usage, finish = [], [], {}, "stop"
        for event in walk():
            if event.get("type") == "chunk":
                # The worker split deliberation from answer (`channel`,
                # docs/LOCAL_MODEL_GATEWAY.md §3): `text` is the answer only.
                (think if event.get("channel") == "reasoning" else text).append(
                    event.get("text") or "")
            elif event.get("type") == "done":
                if not event.get("ok", True):
                    return _ai_failed(model, "ai_error",
                                      str(event.get("error") or "generation failed"),
                                      status=502)
                usage = _local_usage(event)
                finish = _local_finish_reason(event, body)
        # The counter is fed the SAME dict the caller is about to read (AI-12),
        # here and at the three other terminal frames — so the graph and the
        # response can never disagree about what this completion generated.
        ai_metrics.record(model, usage)
        return JSONResponse({"ok": True, "result": ai_result(
            {"text": "".join(text), "thinking": "".join(think) or None},
            provider="local", model=model,
            usage=ai_usage_tokens(usage), finish_reason=finish, warnings=warnings,
            request_id=job, metadata={"seconds": usage.get("seconds")})})

    def lines():
        # Errors after the first byte are demoted to an ok:false done frame on a
        # 200, exactly as the Claude path does — the status is already sent.
        #
        # The done frame carries **result**, the same `{text, model, usage}` the
        # Claude path sends and the same thing the non-streaming reply above
        # returns. It did not, and the shapes only LOOKED alike because the
        # chunks matched: `fused.ai`'s reader resolves with `finished.result`,
        # so a page streaming from a local model got `undefined` back and threw
        # on the first property it read. The full text is accumulated here
        # rather than left to the caller — the caller may have been streaming
        # into a DOM node and have no string to hand back.
        text, think = [], []
        try:
            for event in walk():
                if event.get("type") == "chunk":
                    chunk = event.get("text") or ""
                    row = {"type": "chunk", "text": chunk}
                    if event.get("channel") == "reasoning":
                        think.append(chunk)
                        row["channel"] = "reasoning"
                    else:
                        text.append(chunk)
                    yield json.dumps(row) + "\n"
                elif event.get("type") == "done":
                    ok = bool(event.get("ok", True))
                    usage = _local_usage(event)
                    # A CANCELLED generation lands here too, with the tokens it
                    # produced before the Stop: the worker counts what it
                    # emitted (AI-1a), and those tokens were generated by this
                    # machine whether or not anybody wanted them by the end.
                    if ok:
                        ai_metrics.record(model, usage)
                    else:
                        ai_metrics.record_failure(model, "ai_error")
                    yield json.dumps({
                        "type": "done", "ok": ok,
                        **({"result": ai_result(
                        {"text": "".join(text), "thinking": "".join(think) or None}, provider="local", model=model,
                            usage=ai_usage_tokens(usage),
                            finish_reason=_local_finish_reason(event, body),
                            warnings=warnings, request_id=job,
                            metadata={"seconds": usage.get("seconds")})}
                           if ok else {"error": {
                            "type": "ai_error",
                            "message": str(event.get("error") or "generation failed")}}),
                    }) + "\n"
        except supervisor.SupervisorError as e:
            ai_metrics.record_failure(model, "ai_unavailable")
            yield json.dumps({"type": "done", "ok": False,
                              "error": {"type": "ai_unavailable", "message": str(e)}}) + "\n"

    return StreamingResponse(lines(), media_type="application/x-ndjson")


async def _ai_relay(body: dict, session: "_AiSession | None" = None, page: str = "",
                    requester_id: str = "", requester_label: str = ""):
    """Validate an /api/ai body and run one claude CLI completion.

    Module-level (not a closure) so tests can drive it directly and mock the
    subprocess hop (_spawn_claude_stream). Returns a JSONResponse, or — when
    the body carries {"stream": true} — an NDJSON StreamingResponse of
    {"type":"chunk","text"} lines closed by a {"type":"done"} line. All
    validation happens BEFORE any streaming starts, so 400s and the
    binary-missing 502 are always proper JSON; only an error after the first
    byte is demoted to an ok:false done frame on a 200.

    `session` is the calling app's own `_AiSession` (its `app.state.ai_session`,
    set by `prewarm_ai(app)`) — read ONCE here, at the top, and threaded
    through the whole request. That single read (rather than several reads
    of the `_AI_SESSION` module global spread across the queued check, the
    lock acquire and every configure/_discard call below) is what keeps one
    request pinned to one session even if another app build reassigns the
    global while this request is in flight. Callers with no app handle
    (direct module-level calls, tests) fall back to `_AI_SESSION`.

    `page` is the calling page (`X-Fused-Page`, read and unquoted by
    `api_ai` the same way `routers/jobs.py` and `routers/capture.py` do) —
    threaded to whichever tier answers, so its own Activity row knows where
    a click on it should go. The Claude tier falls back to `/claude-config`
    when there is none: unlike local/apple, that row has no other page a
    caller reliably supplies (a direct module-level call, or a test, may
    never set `X-Fused-Page` at all), and Claude Code's settings page is
    where that model is configured.

    `requester_id`/`requester_label` are `X-Fused-Requester`/
    `X-Fused-Requester-Label` — only the
    local tier ever reaches the supervisor's one shared resident slot, so
    only `_local_relay` forwards them on; a direct module-level call or a
    test that leaves both blank is an anonymous requester, same as a page
    that sent no header at all."""
    # The envelope is CLOSED, checked before any field (D413's rule, D633):
    # a page that mistyped an option learns about the option it does not
    # have, not about the field it also got wrong — and never watches a
    # `systemprompt` silently do nothing. Same message shape as the four
    # capability routes' `_reject_unknown`.
    unknown = sorted(k for k in body if k not in _TEXT_SERVER_OPTIONS)
    if unknown:
        named = ", ".join(repr(k) for k in unknown)
        verb = "is not an option" if len(unknown) == 1 else "are not options"
        return _ai_error(
            "bad_request",
            f"{named} {verb} of /api/ai; accepted: {', '.join(sorted(_TEXT_OPTIONS))}",
            status=400)
    session = session if session is not None else _AI_SESSION
    prompt = body.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        return _ai_error(
            "bad_request", "request body must include 'prompt': a non-empty string",
            status=400)

    model = body.get("model")
    if model == "auto":
        # Opt-in app model (app_models): the user's pick, else the app's
        # declared default, else no model at all. Resolved before validation so
        # "auto" never reaches provider inference. Explicit ids are untouched.
        from fused_render import app_models
        from fused_render.ai import registry
        model = app_models.resolve_auto(page, registry.TEXT_GENERATION) if page else None
        body = {k: v for k, v in body.items() if k != "model"}
        if model is not None:
            body["model"] = model
    if model is not None and (
            not isinstance(model, str) or not _AI_MODEL_RE.fullmatch(model)):
        return _ai_error(
            "bad_request",
            "'model' must be a model id or alias (letters, digits, . _ -)",
            status=400)
    # Precedence: the caller's explicit model, then this relay's own default
    # (haiku). There is no preference in between any more: fused-render's
    # `default_model` pref is retired, and the user's global Claude model is
    # deliberately NOT read here — it is what their chats run on (often opus
    # or fable), and every fused.ai call that names no model is a short utility
    # completion that would pay that model's latency and cost for nothing.
    # Which tier serves the call (SPEC RH-11, D631). Explicit `provider` pins
    # it; omitted, the model's SHAPE picks it (`_is_local_model`): a repo id
    # or GGUF filename is weights on this machine, anything else a Claude
    # alias. For the two tiers that exist the shape rule IS the tier walk
    # local -> claude, because the Claude alias set is closed and slash-free
    # so no id can sit in both — the field earns its keep the day a tier
    # arrives whose ids LOOK like repo ids (a hosted gateway's do), and it is
    # on the wire now so that day adds a value, not a key.
    provider = body.get("provider")
    if provider is not None and provider not in _AI_PROVIDERS:
        return _ai_error(
            "bad_request",
            "'provider' must be one of: %s" % ", ".join(_AI_PROVIDERS),
            status=400)
    # The PINNED ids (D700) are checked before the shape rule: `afm-text` has
    # no slash and no `.gguf`, so the shape rule alone would send it to
    # Claude as an unrecognised alias. A pinned id with no `provider` infers
    # its tier; a pinned id with a DIFFERENT `provider` is a mismatch refused
    # in both directions, the same rule `claude` + repo id already follows.
    pinned = provider_of_model(model)
    if pinned is not None:
        if provider is None:
            provider = pinned
        elif provider != pinned:
            return _ai_error(
                "bad_request",
                f"'provider': {provider!r} cannot run {model!r}: that id belongs "
                f"to the {pinned!r} tier — drop 'provider' or send {pinned!r}",
                status=400)
    if provider == "apple":
        if model is None:
            model = apple_model_for("text-generation")
        if APPLE_MODELS.get(model) != "text-generation":
            return _ai_error(
                "bad_request",
                f"'provider': 'apple' serves text as {apple_model_for('text-generation')!r} "
                f"only; {model!r} is not an apple text model"
                + (" (it is the apple id for another capability)" if model in APPLE_MODELS else ""),
                status=400)
    # `provider: "local"` with no model means the LOCAL default — the catalog's
    # position-0 text model for whichever runner serves this machine (the
    # same answer a bare AI Models page load gives) — never the Claude chain
    # below, whose every entry is a Claude id. Owner's call: the three
    # omitted-model cases are (none, none) -> Claude + haiku, ("claude",
    # none) -> haiku, ("local", none) -> the catalog default.
    if provider == "local" and model is None:
        model = _local_default_model()
        if not model:
            return _ai_error(
                "ai_unavailable",
                _local_unavailable_reason()
                or "no local text model is available on this machine",
                status=409)
    # An explicit short alias ("haiku") resolves through the table below, so
    # the mapping stays the one place that says which haiku "haiku" is —
    # handed raw to the CLI it would mean the CLI's pick instead. NOT for an
    # agent tier (D1433): Copilot's `claude-sonnet-4.5` or Codex's
    # `gpt-6-luna` is that CLI's own id, passed through as Tasks pass it
    # (`_agent_relay` fills an omitted one from the registry's default), and
    # haiku is a Claude id that means nothing to the other three.
    if provider not in AI_AGENT_PROVIDERS:
        model = (_AI_SHORT_MODEL_IDS.get(model, model) if model else None) \
            or _AI_DEFAULT_MODEL
    # The other direction: a repo id or GGUF filename is not something the
    # Claude CLI can run, and passing it through would surface as the CLI's
    # own "unknown model" a subprocess hop later. Refused here, naming the
    # tier that WOULD take it.
    if provider == "claude" and _is_local_model(model):
        return _ai_error(
            "bad_request",
            f"'provider': 'claude' cannot run {model!r}: a repo id or .gguf "
            "filename is weights on this machine — drop 'provider' or send "
            "'local'",
            status=400)
    effort = body.get("effort")
    if effort is not None and effort not in _AI_EFFORTS:
        return _ai_error(
            "bad_request",
            "'effort' must be one of: %s" % ", ".join(_AI_EFFORTS),
            status=400)
    # Tri-state (D886): unset/true/false must stay distinguishable, so this
    # is a bool check rather than `bool(body.get("thinking"))` — `False` is a
    # caller's explicit request, not the absence of one. A local runner's
    # default (thinking ON when unset, reversing AI-11d) lives in the two
    # runners themselves; this route only validates the shape and, on a tier
    # that cannot honour it, drops it into `warnings[]` below (D631).
    thinking = body.get("thinking")
    if thinking is not None and not isinstance(thinking, bool):
        return _ai_error("bad_request", "'thinking' must be a boolean", status=400)
    system_prompt = body.get("systemPrompt")
    if not (isinstance(system_prompt, str) and system_prompt):
        system_prompt = _AI_DEFAULT_SYSTEM_PROMPT

    stream = body.get("stream")
    if stream is not None and not isinstance(stream, bool):
        return _ai_error(
            "bad_request", "'stream' must be a boolean", status=400)

    # Prior turns, for a caller holding a conversation rather than asking one
    # question. `prompt` stays what it always was — the thing being asked NOW —
    # and this is what came before it, so no call changes meaning by adding it.
    history = body.get("history")
    if history is not None:
        problem = _history_problem(history)
        if problem:
            return _ai_error("bad_request", problem, status=400)

    # Raw continuation: the prompt goes to the model VERBATIM, with no chat
    # template wrapped around it. A different thing from a conversation, not a
    # setting on one — which is why it refuses history rather than quietly
    # winning over it.
    raw = body.get("raw")
    if raw is not None and not isinstance(raw, bool):
        return _ai_error("bad_request", "'raw' must be a boolean", status=400)
    if raw and history:
        return _ai_error(
            "bad_request",
            "'raw' continues the prompt verbatim with no chat template, so it "
            "has nowhere to put 'history' — send one or the other",
            status=400)

    # Base images for a vision-language local model, on the CURRENT turn only
    # (mlx_text/worker.py's own boundary — `history` stays text-only, matching
    # `_history_problem`'s `content: str` requirement, which this leaves
    # alone). Shape-checked here; Claude attaches them as API image blocks
    # below, apple refuses them until the OS offers image input.
    images = body.get("images")
    if images is not None:
        problem = _images_problem(images)
        if problem:
            return _ai_error("bad_request", problem, status=400)
        images, problem = _resolve_images(images, body.get("base"))
        if problem:
            return _ai_error("bad_request", problem, status=400)
        body = {**body, "images": images}

    tools = body.get("tools")
    if tools is not None:
        # Native tools (D1460): the model calls them through the turn's
        # bridge and the CALLER runs them, so the run has to be a stream the
        # caller is reading (the `tool_call` frames ride it) — and only the
        # agent CLIs can call a tool at all.
        problem = _tools_problem(tools)
        if problem:
            return _ai_error("bad_request", problem, status=400)
        if not stream:
            return _ai_error(
                "bad_request",
                "'tools' needs 'stream': true — the tool calls arrive as frames "
                "of the stream and their results are posted back while it runs",
                status=400)
        if history:
            return _ai_error(
                "bad_request",
                "'tools' and 'history' do not combine: send the conversation as "
                "the prompt (a transcript) and the tools beside it",
                status=400)
        if (provider in ("local", "apple")
                or (provider is None and _is_local_model(model))):
            # Only an agent CLI can call a tool (D1460): a resident local model
            # and Apple's on-device model answer text, nothing else.
            return _ai_error(
                "bad_request",
                "'tools' is not supported by the local and apple tiers: only the "
                "agent CLIs (claude, copilot, codex, gemini) call tools",
                status=400)
    # `raw` and `images` refuse each other, the same shape as `raw`/`history`
    # above and for the same underlying reason: `raw` means "no chat template
    # at all", and the image placeholder tokens a picture needs are inserted
    # BY that template (`mlx_vlm.prompt_utils.apply_chat_template`, called
    # only on the image path — see `mlx_text/worker.py::generate`). There is
    # nowhere in a template-free request to put them, so honouring `raw` here
    # would mean silently ignoring `images` — the worker's image branch reads
    # `messages` unconditionally and never looks at `prompt` at all, so a
    # caller setting both today would watch `raw` have no effect with no
    # error, which is exactly the silent-drop `history` is refused instead of
    # dropped for. Refusing the pair, rather than teaching the image path to
    # honour a raw string, is the correct call: mlx-vlm's own template helper
    # is what carries the placeholder tokens, and it takes structured messages
    # to do it, not a bare continuation.
    if raw and images:
        return _ai_error(
            "bad_request",
            "'raw' sends the prompt with no chat template, and the image "
            "placeholder tokens 'images' needs are inserted BY that template "
            "— send one or the other",
            status=400)

    # The fork. Everything above is shared validation — a prompt is a prompt and
    # a stream flag is a stream flag wherever the tokens come from — and
    # everything below this line is the Claude CLI's own path. An explicit
    # provider decides; only an omitted one falls back to the model's shape.
    # Options a tier cannot honour are DROPPED and reported in the result's
    # `warnings[]` (RH-11, `_unsupported`) — for tunables. The semantic flags
    # `history` and `raw` stay refusals on the Claude tier below; `images`
    # is carried as API image blocks there.
    warnings: list[dict] = []
    if provider in AI_AGENT_PROVIDERS:
        # An agent CLI as a tier (D1433): Copilot, Codex or Gemini run as the
        # same tool-less one-shot the session recaps use (`agent_oneshot`).
        # Semantics follow the Claude tier — `history`, `raw` and `images`
        # are REFUSED (one prompt at a time, a template the CLI owns, no
        # image input in `-p` mode), the sampling knobs and `thinking` are
        # dropped into `warnings[]`, `effort` rides where the CLI takes it.
        return await _agent_relay(provider, model, prompt, system_prompt, bool(stream),
                                  body, effort, thinking, history, raw, images,
                                  warnings, page, tools=tools)
    if provider == "apple":
        # Apple's on-device model (D700). Tunables it lacks are warnings, like
        # every tier: no top-p (the framework samples by temperature or by
        # top-k, and `topP` maps to neither honestly) and no thinking budget.
        # `temperature`/`maxTokens` pass through, range-checked by the same
        # table as local. Semantics: `history` is HONOURED (the helper
        # rebuilds a transcript per call), `raw` is refused (the framework
        # owns its template and exposes none), `images` is refused until the
        # helper's probe reports image input — never on macOS 26.
        if effort is not None:
            warnings.append(_unsupported(
                "effort", "apple", "Apple's on-device model has no thinking "
                "budget to set; use 'temperature' / 'maxTokens'"))
        if thinking is not None:
            warnings.append(_unsupported(
                "thinking", "apple", "Apple's on-device model has no "
                "thinking flag to set"))
        if body.get("topP") is not None:
            warnings.append(_unsupported(
                "topP", "apple", "Apple's on-device model samples by temperature "
                "(or top-k), not nucleus probability"))
        sampling = _sampling_problem(body)
        if sampling:
            return _ai_error("bad_request", sampling, status=400)
        if raw:
            return _ai_error(
                "bad_request",
                "'raw' sends the prompt with no chat template, which Apple's "
                "on-device model cannot do — it owns its template; drop 'raw'",
                status=400)
        if images:
            from fused_render.ai.apple import host as apple_host
            if not apple_host.probe().image_input:
                return _ai_error(
                    "bad_request",
                    "'images' is not supported by Apple's on-device model on this "
                    "macOS (image input arrives with macOS 27 on Macs that run "
                    "the larger model); use a local vision model instead",
                    status=400)
        return await asyncio.to_thread(
            _apple_relay, model, prompt, system_prompt, bool(stream), body, warnings, page)
    if provider == "local" or (provider is None and _is_local_model(model)):
        if effort is not None:
            warnings.append(_unsupported(
                "effort", "local",
                "a local model has no thinking budget to set; use "
                "'temperature' / 'maxTokens' / 'topP'"))
        # Sampling is checked INSIDE this branch, not above it, and the reason
        # is which sentence a bad value earns. These parameters do not exist on
        # the Claude path at all, so range-checking them first meant a
        # `temperature: 5.0` sent to Claude was answered "must be between 0.0
        # and 2.0" — an error that invites the caller to correct a number and
        # try again, on a path where no number would ever work. On the Claude
        # tier they are now a WARNING, not a 400 (see `_unsupported`), and the
        # range check still belongs here, where the numbers are actually used.
        #
        # Bounded at all for the reason the image endpoint clamps its own
        # numbers: `max_tokens` is how long this machine is busy, and one
        # resident model serves every page, so a typo'd 10_000_000 is not one
        # caller's slow request — it is the model unavailable to everything else
        # until it finishes.
        sampling = _sampling_problem(body)
        if sampling:
            return _ai_error("bad_request", sampling, status=400)
        # `images` is shape-checked above (any local model), but SHAPE is not
        # SUPPORT: only mlx-text's own worker reads `images` at all
        # (`mlx_text/worker.py`'s image branch) — `llamacpp_text`'s shared
        # `generate` reads `messages`/`prompt`/the sampling knobs and nothing
        # else, so a picture handed to it is dropped on the floor rather than
        # refused, and a caller reads back a confident answer about nothing.
        # The catalog already knows this answer per entry (`acceptsImage`,
        # AI-11j) so a caller who never reads that flag — or a stale client
        # that predates it — must not be trusted to have honoured it; the
        # request path enforces the SAME computation rather than a second,
        # looser one.
        if images:
            unsupported = _images_unsupported_by_runner(model)
            if unsupported:
                return _ai_error("bad_request", unsupported, status=400)
        # In a THREAD. `_local_relay` is blocking I/O to a worker process: it
        # waits for the first token before it can answer, and the non-streaming
        # path waits for the whole completion. On a local model that is seconds
        # to minutes, and on the event loop it is the whole server frozen for
        # that long. (The StreamingResponse it returns is fine — Starlette
        # iterates a sync generator in a threadpool of its own.)
        return await asyncio.to_thread(
            _local_relay, model, prompt, system_prompt, bool(stream), body, warnings, page,
            requester_id, requester_label)

    # Refused rather than dropped. The Claude path is one `claude -p` invocation
    # with no conversation to resume, so honouring history would mean inventing
    # one — and silently ignoring it would answer a follow-up as if it were the
    # first question, which reads as the model having forgotten rather than as
    # the API having declined.
    if history:
        return _ai_error(
            "bad_request",
            "'history' is only supported by a local model (a Hugging Face repo "
            "id, e.g. 'mlx-community/Qwen3-8B-4bit'); this call would go to "
            f"{model!r}, which answers one prompt at a time",
            status=400)

    # Same rule, second flag. `raw` means "no chat template" — a thing only
    # something that OWNS the template can honour, and the Claude CLI does not
    # expose one. Dropping it would answer a raw continuation as a chat turn:
    # plausible text, silently not what was asked for.
    if raw:
        return _ai_error(
            "bad_request",
            "'raw' sends the prompt to the model with no chat template, which "
            "only a local model can do (a Hugging Face repo id, e.g. "
            f"'mlx-community/Qwen3-8B-4bit'); this call would go to {model!r}, "
            "which is always a chat",
            status=400)

    # Third flag is HONOURED here, unlike `history`/`raw`: the CLI has no
    # attachment flag, but the stream-json user message it reads on stdin is
    # a full API message, and an `image` block is part of that shape — so the
    # picture rides beside the prompt (`_claude_image_blocks`). Every Claude
    # model the CLI offers has vision. A file the API would refuse (type,
    # size, missing) is a `bad_request` naming it, before any hop.
    image_blocks = None
    if images:
        image_blocks, problem = _claude_image_blocks(images)
        if problem:
            return _ai_error("bad_request", problem, status=400)

    # Sampling knobs are the OTHER kind of option: tunables, not semantics.
    # The Claude CLI exposes none of them — `effort` is what it has — so each
    # one present is dropped and reported in `warnings[]` rather than refused
    # (D631, reversing the 400 this branch used to answer). A page can still
    # tell the setting had no effect; it reads it in the result instead of
    # losing the call over it, which is what lets one page carry sampling
    # options across tiers without a per-tier branch.
    for name in _SAMPLING:
        if body.get(name) is not None:
            warnings.append(_unsupported(
                name, "claude", "the Claude CLI exposes 'effort' and no "
                "sampling knobs"))
    if thinking is not None:
        warnings.append(_unsupported(
            "thinking", "claude", "the Claude CLI exposes 'effort' and no "
            "thinking flag"))

    if not _claude_bin():
        return _ai_failed(
            model, "ai_unavailable",
            "claude binary not found on PATH; install Claude Code or set "
            f"{_AI_BIN_ENV} to its location", fix="agent-install:claude")

    # A tools run (D1460) gets an instance OF ITS OWN: the bridge in its
    # `--mcp-config` is this turn's (the roster is fixed at spawn, and it
    # differs per request), pre-allowed so no permission prompt can stall a
    # headless run, with MCP_TOOL_TIMEOUT raised to the relay's own wait so
    # the CLI does not give up on a call the browser is still answering. The
    # process is discarded when the turn ends; the shared instance and its
    # /clear discipline serve every tool-less call exactly as before.
    turn_queue: asyncio.Queue | None = None
    turn: _AiTurn | None = None
    turn_dir: str | None = None
    turn_spec: dict | None = None
    if tools:
        turn_queue = asyncio.Queue()
        turn = _AiTurn.new(tools, turn_queue)
        turn_spec = _tools_mcp_spec(turn)
        if turn_spec is None:
            return _ai_failed(model, "ai_unavailable",
                              "the server's origin is not published, so a tool "
                              "bridge cannot call back")

    def _open_turn() -> None:
        """Register the turn, write its bridge config and build its own
        instance — from INSIDE the stream generator, so nothing that needs
        closing exists before the one `finally` that closes it runs."""
        nonlocal session, turn_dir
        turn.register()
        turn_dir = tempfile.mkdtemp(prefix="fused_render_ai_tools_")
        mcp_path = os.path.join(turn_dir, "mcp.json")
        with open(mcp_path, "w", encoding="utf-8") as fh:
            json.dump({"mcpServers": {ai_tools_server.SERVER_NAME: turn_spec}}, fh)
        session = _AiSession(
            mcp_config=mcp_path,
            allowed_tools=f"mcp__{ai_tools_server.SERVER_NAME}__*",
            env_extra={"MCP_TOOL_TIMEOUT": str(int(_AI_TIMEOUT_S * 1000))})

    # Bottom-right activity notification (fused_render/jobs.py's registry —
    # see supervisor._report for the local-model twin of this write). Before
    # this, only a LOCAL model ever produced a row there: a page calling
    # fused.ai() against remote Claude did nothing visible in that corner, so
    # a user watching it could not tell they were talking to Claude instead
    # of a model on their own machine. There is no worker process to report
    # from on this path, so the relay opens and closes the row itself — one
    # per call (a fresh id, not a fixed one, because a second call queued
    # behind the same-instance lock in _AiSession is a second call, not a
    # progress tick on the first) — with wording that says "remote" up
    # front, which is the whole point of adding it.
    #
    # `cancellable=False`: JobRow renders a ✕ on any running, cancellable row
    # (DownloadManager.tsx), and pressing it only sets jobs.py's
    # `cancel_requested` flag for a reporter to notice on its next tick.
    # Nothing in this relay polls that flag, so advertising a ✕ here would
    # ship a button that visibly does nothing when pressed.
    #
    # NOT opened here, before the stream/non-stream fork: `ndjson()` below is
    # an async generator that Starlette only starts iterating once it
    # actually sends the response body, so a client that disconnects before
    # that first `__anext__` never runs the generator at all — including its
    # `finally`. A row opened out here, unconditionally, would then never
    # close: exactly the leak the streaming `finally` exists to prevent, just
    # relocated one step earlier. Each branch below opens its own row as its
    # own first action instead, so there is no window where a row exists
    # with nothing yet committed to closing it.
    _remote_job = jobs.SERVER_ID_PREFIX + "ai-claude:" + uuid.uuid4().hex
    _remote_job_closed = False

    def _report_remote(**fields) -> None:
        """One tick on the remote-Claude row, best-effort (never breaks the
        call — same discipline as supervisor._report).

        Catches EVERYTHING, like every other reporter here
        (`supervisor._report`, `schedule._report`, `claude_install._report`):
        reporting is decoration, and a registry that refuses a write must not
        cost the call its answer. A narrower `(JobError, ValueError)` catch
        would be survivable for a one-shot reporter on an exit path, but
        `_start_remote_beat` calls this in a LOOP, where anything else
        escaping kills the heartbeat for the rest of the call — whose symptom
        is precisely the stalled row the heartbeat exists to prevent, with
        nothing else to show for it.
        """
        nonlocal _remote_job_closed
        if fields.get("state") in jobs.TERMINAL_STATES:
            if _remote_job_closed:
                return
            _remote_job_closed = True
        try:
            # `page or "/claude-config"`: the calling page if `_ai_relay` was
            # given one, else Claude Code's settings page — see `_ai_relay`'s
            # own docstring for why this tier falls back rather than leaving
            # the row with nowhere to go.
            jobs.upsert({"id": _remote_job, **fields},
                       page=page or "/claude-config", server=True)
        except Exception:  # noqa: BLE001 — reporting is never authoritative
            pass

    def _open_remote_job() -> None:
        # Same title convention as the local rows (supervisor._start_render):
        # the PROMPT, trimmed and capped at 80 chars, falling back to the
        # model when there is no usable prompt (unreachable today — `prompt`
        # is already validated non-empty above this branch — but written the
        # same way so the two shapes cannot drift). The model rides its own
        # field (jobs.py `Job.model`) — a dimmed suffix JobRow draws after the
        # title, same as a local row's — so the detail line is free to say
        # only "Claude — remote", which is the one thing this row exists to
        # say that a local row's detail never does.
        title = str(prompt or model).strip() or model
        # `origin` is derived, not a literal: `_ai_relay` is the generic
        # remote-Claude path for `/api/ai`, reachable from any page that
        # requests the Claude tier — the Playground, Claude annotations, and
        # any future caller alike — so no single hardcoded label would be
        # honest for all of them. `jobs.origin_for_page` resolves each
        # caller's own `page` to its own name; the empty-page case is NOT
        # `/claude-config` here (that fallback is for the row's `page`
        # field below — the destination a click should open, which is
        # defensible even with no caller) but `default="Playground"`, the
        # same default `_start_render`/`text_row_fields` use: the one caller
        # that reaches this relay with no `X-Fused-Page` at all is the AI
        # Models Playground itself (it runs in the shell, not inside a page
        # iframe — `_ai_relay`'s own docstring says so), never Claude Code's
        # settings page, so attributing the empty case to "Claude Code"
        # would caption a Playground generation as if the settings page had
        # raised it.
        _report_remote(title=title[:80], model=model, state="running", kind="task",
                       cancellable=False, detail=_REMOTE_ROW_DETAIL,
                       origin=jobs.origin_for_page(page, default="Playground"))

    def _finish_remote_job() -> None:
        """Success only: drop the row immediately rather than leaving it at
        a "done" state for the 3s sweep to clear later. `jobs.dismiss`, not a
        terminal `_report_remote(state="done")` left sitting — the whole
        point is that the corner shows nothing at all once the call
        succeeded. Safe to poison this id into `jobs._dismissed`: it is a
        fresh uuid4 per call (see `_remote_job` above), never reused, unlike
        the local rows' deterministic `job_id_for(model)`."""
        _report_remote(state="done")  # dismiss() refuses a still-running row
        jobs.dismiss(_remote_job)

    def _start_remote_beat():
        """Start the row's display heartbeat; returns the task that runs it.

        `_REMOTE_TICK_S` says why a row with nothing new to report still has
        to report. This carries NO FIELDS, which is the whole design of it:
        `jobs.upsert` applies only the keys present, so an id and nothing else
        is precisely "still here" and is incapable of saying anything more —
        it cannot move a bar, cannot overwrite the detail `run_once` sets
        while this call is parked in the queue, and is not an *opening* report
        (jobs.py reopens a dismissed or forgotten id only for a report that
        states `running` outright), so it can never blink a closed row back
        onto the screen. `schedule._report` documents the same fieldless call
        for the same registry.

        A tick after the outcome is already reported is impossible rather than
        merely unlikely: `_remote_job_closed` is set by the terminal report
        itself, and is re-read here after every sleep."""
        async def beat() -> None:
            while True:
                await asyncio.sleep(_REMOTE_TICK_S)
                if _remote_job_closed:
                    return
                _report_remote()

        return asyncio.ensure_future(beat())

    async def _stop_remote_beat(beat) -> None:
        """Stop the heartbeat and await it, so the task cannot outlive the
        request that owns the row. Not load-bearing for correctness — the
        `_remote_job_closed` re-read above is what stops a late tick — but a
        cancelled generator whose beat kept sleeping would be a task leaked
        per abandoned stream."""
        beat.cancel()
        try:
            await beat
        except (asyncio.CancelledError, Exception):  # noqa: BLE001
            pass

    async def run_once(on_delta=None):
        """One completion through the shared instance, start to finish.

        Holds the session lock for the whole call: reconfigure (/clear,
        set_model, effort), send the user message, read to the result.
        Serialized on purpose — see _AiSession. A failure before anything
        was DELIVERED (instance died idle, wedged reconfig, write error)
        gets ONE retry on a fresh spawn; once a delta reached the client,
        replaying the prompt could emit text twice, so no retry. Deltas
        that arrive with no on_delta reader (non-streaming — the events
        flow regardless) never block the retry. On failure or timeout the
        instance is discarded so the next request starts clean."""
        delivered = False

        def deliver(text):
            nonlocal delivered
            if on_delta is not None:
                delivered = True
                on_delta(text)

        # Contended: this call has not begun, and a row reading exactly like
        # one that is generating is the row lying by omission — the same fix
        # supervisor's `_QUEUED_DETAIL` is for the transcription queue, at the
        # one other place in the app that parks work behind a lock. Probed
        # rather than acquired-non-blockingly because `asyncio.Lock` has no
        # such acquire; a stale read only mis-labels a row for one tick, which
        # is the whole stake of a detail line.
        queued = session.lock.locked()
        if queued:
            _report_remote(detail=_REMOTE_QUEUED_DETAIL)
        async with session.lock:
            if queued:
                _report_remote(detail=_REMOTE_ROW_DETAIL)
            try:
                proc = await session.configure(model, system_prompt,
                                               effort)
                return await _ai_drive(proc, prompt, _AI_TIMEOUT_S,
                                       on_delta=deliver,
                                       image_blocks=image_blocks)
            except asyncio.CancelledError:
                # Client went away mid-turn: the process is still emitting
                # this turn's events, and a later request's /clear loop would
                # misread them. Discard — the next call spawns fresh.
                await session._discard()
                raise
            except (_AiProcFailure, OSError, asyncio.TimeoutError) as exc:
                await session._discard()
                if delivered or isinstance(exc, asyncio.TimeoutError):
                    raise
                # one fresh-spawn retry: covers an instance that died idle
                # or wedged in ways the returncode check can't see
                try:
                    proc = await session.configure(
                        model, system_prompt, effort)
                    return await _ai_drive(proc, prompt, _AI_TIMEOUT_S,
                                           on_delta=deliver,
                                           image_blocks=image_blocks)
                except asyncio.CancelledError:
                    # Cancelled mid-retry: the respawned instance is left
                    # mid-reconfig/mid-turn. Discard it too, or the next
                    # call's /clear would misread its leftover events.
                    await session._discard()
                    raise
                except (_AiProcFailure, OSError, asyncio.TimeoutError):
                    await session._discard()
                    raise

    if not stream:
        _open_remote_job()
        beat = _start_remote_beat()
        try:
            try:
                data = await run_once()
            except asyncio.TimeoutError:
                _report_remote(state="error",
                               message=f"timed out after {_AI_TIMEOUT_S:.0f}s")
                return _ai_failed(
                    model, "timeout",
                    f"claude CLI did not answer within {_AI_TIMEOUT_S:.0f}s")
            except OSError as exc:
                _report_remote(state="error", message=str(exc))
                return _ai_failed(
                    model, "ai_unavailable",
                    f"could not run the claude CLI: {exc}")
            except _AiProcFailure as exc:
                _report_remote(state="error", message=str(exc))
                return _ai_failed(model, "ai_error", str(exc), fix=_claude_fix(str(exc)))
            payload, err = _ai_result_payload(data, model)
            if payload is not None:
                # Merged HERE rather than passed in: the payload builder keeps
                # its two-argument shape (tests stand in for it by arity).
                payload["warnings"] = list(warnings)
                payload["response"]["id"] = _remote_job
                _usage_internal = payload.pop("_usage", None)
            if err is not None:
                _report_remote(state="error", message=err)
                return _ai_failed(model, "ai_error", err, fix=_claude_fix(err))
            # Under the RESOLVED id, not the alias the caller sent: "opus" and
            # "claude-opus-5" are one model and must not be two rows in the
            # breakdown. `_ai_result_payload` already did that resolution.
            ai_metrics.record(payload["response"]["modelId"], _usage_internal,
                              _claude_seconds(data))
            _finish_remote_job()
            return JSONResponse({"ok": True, "result": payload})
        except asyncio.CancelledError:
            # A genuine cancellation — the client went away mid-call. The
            # only exit that is honestly "cancelled".
            _report_remote(state="cancelled")
            raise
        except Exception:
            # Anything else escaping the block above (a bug in
            # `_ai_result_payload`, or any other unhandled exception) is a
            # real server error, not something the user did — reporting it
            # as "cancelled" would tell the corner a lie about what
            # happened. Let it keep propagating (still a 500) after marking
            # the row accordingly.
            _report_remote(state="error", message="internal error")
            raise
        finally:
            # The heartbeat first, so nothing is still ticking a row this
            # block is about to close.
            await _stop_remote_beat(beat)
            # Belt-and-suspenders: anything that reaches here without one of
            # the terminal reports above closes the row as cancelled rather
            # than leaving it running forever. A no-op once a real terminal
            # state (done/error/cancelled) was already reported, thanks to
            # `_report_remote`'s own dedup.
            _report_remote(state="cancelled")

    # Streaming: NDJSON over a chunked 200. Anything that goes wrong after
    # the first chunk left the wire cannot change the status code, so errors
    # become the terminal done frame instead.
    async def ndjson():
        # First action, not before the StreamingResponse is constructed: this
        # generator only starts running once Starlette actually sends the
        # body (its first `__anext__`), so a client that disconnects before
        # that point never runs this line — and, symmetrically, never runs
        # the `finally` below either. Opening the row out here rather than
        # before `return StreamingResponse(...)` keeps those two facts in
        # sync: no code path can create a row without something guaranteed
        # to run also being on the hook to close it.
        _open_remote_job()
        beat = _start_remote_beat()
        # The turn's `tool_call` frames ride the same queue as the deltas
        # (`_ndjson_frame` tells them apart), so a call the bridge parks
        # reaches the caller in order with the text around it.
        queue: asyncio.Queue = turn_queue if turn_queue is not None else asyncio.Queue()
        task = None
        try:
            if turn is not None:
                _open_turn()
            task = asyncio.ensure_future(
                run_once(on_delta=queue.put_nowait))
            if turn is not None:
                # First frame: the id the caller posts tool results under.
                # Inside the try: a client gone after this frame still
                # reaches the finally that closes the turn.
                yield json.dumps({"type": "turn", "id": turn.id}) + "\n"
            while True:
                get = asyncio.ensure_future(queue.get())
                done, _ = await asyncio.wait(
                    {get, task}, return_when=asyncio.FIRST_COMPLETED)
                if get in done:
                    yield _ndjson_frame(get.result())
                    continue
                get.cancel()
                # the process finished: flush any deltas that raced the result
                while not queue.empty():
                    yield _ndjson_frame(queue.get_nowait())
                break
            try:
                data = task.result()
            except asyncio.TimeoutError:
                ai_metrics.record_failure(model, "timeout")
                _report_remote(
                    state="error",
                    message=f"timed out after {_AI_TIMEOUT_S:.0f}s")
                yield json.dumps({"type": "done", "ok": False, "error": {
                    "type": "timeout",
                    "message": "claude CLI did not answer within "
                               f"{_AI_TIMEOUT_S:.0f}s"}}) + "\n"
                return
            except OSError as exc:
                ai_metrics.record_failure(model, "ai_unavailable")
                _report_remote(state="error", message=str(exc))
                yield json.dumps({"type": "done", "ok": False, "error": {
                    "type": "ai_unavailable",
                    "message": f"could not run the claude CLI: {exc}"}}) + "\n"
                return
            except _AiProcFailure as exc:
                ai_metrics.record_failure(model, "ai_error")
                _report_remote(state="error", message=str(exc))
                yield json.dumps({"type": "done", "ok": False, "error": {
                    "type": "ai_error", "message": str(exc),
                    **_fix_field(_claude_fix(str(exc)))}}) + "\n"
                return
            payload, err = _ai_result_payload(data, model)
            if payload is not None:
                # Merged HERE rather than passed in: the payload builder keeps
                # its two-argument shape (tests stand in for it by arity).
                payload["warnings"] = list(warnings)
                payload["response"]["id"] = _remote_job
                _usage_internal = payload.pop("_usage", None)
            if err is not None:
                ai_metrics.record_failure(model, "ai_error")
                _report_remote(state="error", message=err)
                yield json.dumps({"type": "done", "ok": False, "error": {
                    "type": "ai_error", "message": err,
                    **_fix_field(_claude_fix(err))}}) + "\n"
                return
            ai_metrics.record(payload["response"]["modelId"], _usage_internal,
                              _claude_seconds(data))
            _finish_remote_job()
            yield json.dumps(
                {"type": "done", "ok": True, "result": payload}) + "\n"
        except asyncio.CancelledError:
            # A genuine cancellation — the client went away mid-stream. The
            # only exit that is honestly "cancelled".
            _report_remote(state="cancelled")
            raise
        except Exception:
            # Anything else escaping the block above is a real server bug,
            # not something the user did — reporting it as "cancelled" would
            # tell the corner a lie about what happened.
            _report_remote(state="error", message="internal error")
            raise
        finally:
            await _stop_remote_beat(beat)
            if turn is not None:
                turn.close()
            if task is not None and not task.done():
                # Client went away mid-stream: cancel AND await, so
                # run_once's cancel branch (discard the now-mid-turn
                # instance) actually runs before the generator is dropped.
                task.cancel()
                try:
                    await task
                except (asyncio.CancelledError, Exception):
                    pass
            if turn is not None and turn_dir:
                # A per-turn instance is single-use: kill it, drop its
                # bridge config. (`_discard` reaps and unlinks the sp file.)
                await session._discard()
                shutil.rmtree(turn_dir, ignore_errors=True)
            # Belt-and-suspenders, same reasoning as the non-streaming
            # branch's own finally: any exit that reached here without one of
            # the terminal reports above (mid-stream disconnect, an
            # unexpected exception) still closes the row rather than leaving
            # it running forever. `_report_remote`'s own dedup makes this a
            # no-op once a real terminal state was already reported.
            _report_remote(state="cancelled")

    return StreamingResponse(ndjson(), media_type="text/x-ndjson")


#: What the apple tier's row says between accepting the prompt and its first
#: token. Same register as `_text_prefill_detail`, without a token count: the
#: framework reports none.
_APPLE_ROW_DETAIL = "Apple on-device model…"


async def _agent_relay(backend: str, model: str | None, prompt: str, system_prompt: str,
                       stream: bool, body: dict, effort, thinking, history, raw, images,
                       warnings: list, page: str = "", tools: list | None = None):
    """One completion from an agent CLI — Copilot, Codex or Gemini — as a
    `/api/ai` tier (D1433), via `agent_oneshot`.

    Same wire as the other tiers (`{ok, result}` or NDJSON closed by a `done`
    carrying the D632 frame), same Activity row lifecycle. What differs is
    the CLI's: none of the three streams in one-shot mode, so with
    `stream: true` the whole text arrives as ONE chunk followed by `done` —
    a caller written for the Claude tier's deltas sees a late, complete
    chunk and the same terminal frame. The gate is the agent's Preferences
    switch (D17's rule for every spawn entry; `registry.is_enabled`): a
    disabled agent answers 409 `ai_unavailable` with `reason:
    "backend_disabled"`, which is also why the canvas host lists only
    enabled agents to the embedded workbench. `provider: "claude"` stays
    ungated, as D17 left `fused.ai`'s Claude tier.

    Cancellation: a streaming client's disconnect cancels this coroutine
    (`asyncio.CancelledError` at the await below) and `run_async` kills the
    CLI; the Activity row's ✕ is polled every second and does the same,
    answering a frame with `finishReason: "cancelled"` and no text.
    `usage` is null: the CLIs report no token counts in this mode (Gemini's
    `stats` ride `providerMetadata.gemini.stats` when present).

    `tools` (D1460): the run gets a turn and the bridge as its one MCP
    server (`agent_oneshot.prepare(tools_mcp=...)`); the turn's `tool_call`
    frames are interleaved into the stream while the CLI runs, the text
    still arriving as one chunk at the end.
    """
    from fused_render import agent_oneshot
    from fused_render.agent_backends import registry
    from fused_render.ai import supervisor

    label = registry.get(backend).label
    if history:
        return _ai_error(
            "bad_request",
            f"'history' is not supported by the {label} tier: the CLI answers one "
            "prompt at a time; a local model (a Hugging Face repo id) holds a conversation",
            status=400)
    if raw:
        return _ai_error(
            "bad_request",
            f"'raw' sends the prompt with no chat template, which the {label} CLI "
            "cannot do — it owns its template; drop 'raw'",
            status=400)
    if images:
        return _ai_error(
            "bad_request",
            f"'images' is not supported by the {label} tier (no image input in its "
            "one-shot mode); use the Claude tier or a local vision model",
            status=400)
    if not registry.is_enabled(backend):
        return JSONResponse(
            {"ok": False, "error": {
                "type": "ai_unavailable",
                "message": f"{label} is turned off in Preferences",
                "reason": "backend_disabled", "backend": backend}},
            status_code=409)
    for key in ("temperature", "maxTokens", "topP"):
        if body.get(key) is not None:
            warnings.append(_unsupported(
                key, backend, f"the {label} CLI takes no sampling parameters in "
                "one-shot mode; 'effort' is the one knob"))
    if thinking is not None:
        warnings.append(_unsupported(
            "thinking", backend, f"the {label} CLI has no thinking flag to set; "
            "'effort' is the one knob"))
    # The relay's placeholder system prompt is not worth a line of the CLI's
    # context: the three prepend a system text to the user message.
    system = system_prompt if system_prompt != _AI_DEFAULT_SYSTEM_PROMPT else ""
    turn_queue: asyncio.Queue = asyncio.Queue()
    turn: _AiTurn | None = None
    tools_mcp = None
    if tools:
        # Minted here (the CLI's config names the id) but registered only
        # once the stream generator runs, like the Claude tier's turn.
        turn = _AiTurn.new(tools, turn_queue)
        tools_mcp = _tools_mcp_spec(turn)
        if tools_mcp is None:
            return _ai_failed(model or backend, "ai_unavailable",
                              "the server's origin is not published, so a tool "
                              "bridge cannot call back")
    try:
        spec = await asyncio.to_thread(
            agent_oneshot.prepare, backend, model or "", system, prompt, effort,
            None, tools_mcp)
    except agent_oneshot.OneShotError as exc:
        return _ai_failed(model or backend, exc.type_, str(exc),
                          status=409 if exc.type_ == "ai_unavailable" else 502,
                          fix=exc.fix)
    model = spec.model
    if spec.effort_dropped:
        warnings.append(_unsupported("effort", backend, spec.effort_dropped))

    job = supervisor.text_job_id(uuid.uuid4().hex)
    row = supervisor.text_row_fields(_text_title(prompt, model), model, page)

    def tick(**over) -> None:
        supervisor._report(job, **row, **over)

    started = time.monotonic()
    tick(state="running", done=None, total=None, detail=f"{label} CLI…")

    def frame(text: str, finish: str = "stop") -> dict:
        metadata: dict = {"seconds": round(time.monotonic() - started, 3),
                          "streamed": False}
        if isinstance(spec.extra.get("stats"), dict):
            metadata["stats"] = spec.extra["stats"]
        return ai_result({"text": text}, provider=backend, model=model, usage=None,
                         finish_reason=finish, warnings=warnings, request_id=job,
                         metadata=metadata)

    async def run() -> tuple[str, str]:
        """`(text, finish)`: the reply, or ("", "cancelled") when the row's
        ✕ was pressed. Raises OneShotError on every other failure."""
        task = asyncio.ensure_future(agent_oneshot.run_async(spec, _AI_TIMEOUT_S))
        try:
            while True:
                done, _ = await asyncio.wait({task}, timeout=1.0)
                if done:
                    return task.result(), "stop"
                if supervisor._cancel_requested(job):
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):  # noqa: BLE001
                        pass
                    return "", "cancelled"
        finally:
            if not task.done():
                # This coroutine was cancelled (client gone): take the CLI
                # down with it rather than let it finish for nobody.
                task.cancel()
                try:
                    await task
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass

    def settle(text: str, finish: str) -> None:
        if finish == "cancelled":
            tick(state="cancelled", done=None, total=None, detail="Cancelled")
            return
        ai_metrics.record(model, None, time.monotonic() - started)
        tick(state="done", done=1, total=1, detail=f"Generated {len(text)} characters")

    if not stream:
        try:
            text, finish = await run()
        except agent_oneshot.OneShotError as exc:
            tick(state="error", done=None, total=None, message=str(exc))
            return _ai_failed(model, exc.type_, str(exc),
                              status=504 if exc.type_ == "timeout" else 502,
                              fix=exc.fix)
        settle(text, finish)
        return JSONResponse({"ok": True, "result": frame(text, finish)})

    async def ndjson():
        reported = False
        task = None
        try:
            if turn is not None:
                turn.register()
                # First frame: the id the caller posts tool results under.
                yield json.dumps({"type": "turn", "id": turn.id}) + "\n"
            # The CLI's text arrives whole at the end; the turn's
            # `tool_call` frames arrive while it runs, so the run is a task
            # and the stream drains the turn's queue beside it.
            task = asyncio.ensure_future(run())
            while True:
                get = asyncio.ensure_future(turn_queue.get())
                done, _ = await asyncio.wait(
                    {get, task}, return_when=asyncio.FIRST_COMPLETED)
                if get in done:
                    yield _ndjson_frame(get.result())
                    continue
                get.cancel()
                break
            try:
                text, finish = task.result()
            except agent_oneshot.OneShotError as exc:
                reported = True
                ai_metrics.record_failure(model, exc.type_)
                tick(state="error", done=None, total=None, message=str(exc))
                yield json.dumps({"type": "done", "ok": False, "error": {
                    "type": exc.type_, "message": str(exc),
                    **({"fix": exc.fix} if exc.fix else {})}}) + "\n"
                return
            reported = True
            settle(text, finish)
            if text:
                yield json.dumps({"type": "chunk", "text": text}) + "\n"
            yield json.dumps({"type": "done", "ok": True, "result": frame(text, finish)}) + "\n"
        finally:
            if turn is not None:
                turn.close()
            if task is not None and not task.done():
                task.cancel()
                try:
                    await task
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass
            if not reported:
                # The client went away (or a server bug) before an answer:
                # the row must not stay "running" forever.
                tick(state="cancelled", done=None, total=None, detail="Cancelled")

    return StreamingResponse(ndjson(), media_type="text/x-ndjson")


def _apple_relay(model: str, prompt: str, system_prompt: str, stream: bool,
                 body: dict, warnings: list | None = None, page: str = ""):
    """One completion from Apple's on-device model (D700), via the helper.

    `_local_relay`'s shape on purpose — same wire (`{ok, result}` or NDJSON
    chunks closed by a `done` carrying `result`), same Activity row lifecycle,
    same 409 for a model that is not ready — so a page that swaps
    `model: "mlx-community/…"` for `provider: "apple"` changes nothing else,
    including `page`, the calling page's own `X-Fused-Page`.

    Differences that are the framework's, not this relay's: `usage` is null
    on macOS 26 (the API reports no token counts until 27), and a guardrail
    refusal is not an error but a `finishReason` of `"content-filter"` — the
    AI SDK's name — with whatever text was produced before the classifier
    vetoed it. Cancellation reaches the helper on the ✕ (polled between
    chunks, like local) and on a streaming client's disconnect (the frame
    generator's `finally`).
    """
    from fused_render.ai import supervisor
    from fused_render.ai.apple import host as apple_host

    availability = apple_host.probe()
    if not availability.ok:
        if availability.state == "loading":
            # Not counted as a failure (AI-12b), like a cold local model: the
            # OS is still fetching the weights. The row is the probe's own
            # `sys:ai-model:` slot for this id, so a page has something to
            # watch; the poll below closes it when the model lands.
            job = _apple_wait_row(model, availability.reason)
            return JSONResponse(
                {"ok": False, "error": {"type": "model_loading",
                                        "message": availability.reason, "jobId": job}},
                status_code=409)
        return _ai_failed(model, "ai_unavailable", availability.reason, status=409)

    history = body.get("history") or []
    request = {
        "prompt": prompt,
        "history": [{"role": turn["role"], "content": turn["content"]} for turn in history],
        "maxTokens": body.get("maxTokens"),
        "temperature": body.get("temperature"),
    }
    if system_prompt and system_prompt != _AI_DEFAULT_SYSTEM_PROMPT:
        request["instructions"] = system_prompt
    request = {k: v for k, v in request.items() if v is not None}

    job = supervisor.text_job_id(uuid.uuid4().hex)
    row = supervisor.text_row_fields(_text_title(prompt, model), model, page)

    def tick(**over) -> None:
        supervisor._report(job, **row, **over)

    # One child per call (host.py). Its handle is kept for THIS job's ✕ — the
    # row's cancel must stop this generation and no other page's — and
    # registered with the host so `/api/ai/cancel {provider: "apple"}` (the
    # abort path of a non-streaming call) can reach it too.
    child: dict = {}

    def _spawned(proc) -> None:
        child["proc"] = proc
        apple_host.track_text(proc)

    try:
        events = apple_host.frames("text", request, on_spawn=_spawned)
        first = next(events, None)
    except apple_host.AppleError as e:
        if e.type == "timeout":
            return _ai_failed(model, "timeout", str(e), status=504)
        return _ai_failed(model, "ai_unavailable", str(e), status=502)
    if first is None:
        return _ai_failed(model, "ai_error", "the Apple helper answered nothing", status=502)
    # A done-before-any-chunk that is an error is the framework refusing to
    # START — model still loading, prompt over the context window, unsupported
    # language. Those are proper JSON errors, not demoted done frames.
    if first.get("type") == "done" and not first.get("ok"):
        error = first.get("error") or {}
        type_ = str(error.get("type") or "ai_error")
        message = str(error.get("message") or "generation failed")
        if type_ == "model_loading":
            job = _apple_wait_row(model, message)
            return JSONResponse(
                {"ok": False, "error": {"type": "model_loading", "message": message,
                                        "jobId": job}}, status_code=409)
        status = {"bad_request": 400, "unavailable": 409, "timeout": 504}.get(type_, 502)
        if type_ == "bad_request":
            return _ai_error(type_, message, status=status)
        return _ai_failed(model, type_ if type_ != "unavailable" else "ai_unavailable",
                          message, status=status)

    tick(state="running", done=None, total=None, detail=_APPLE_ROW_DETAIL)
    count = 0
    reported_terminal = False

    def walk():
        nonlocal count, reported_terminal

        def _all():
            if first is not None:
                yield first
            yield from events

        try:
            for event in _all():
                etype = event.get("type")
                if etype == "chunk":
                    count += 1
                    tick(state="running", done=count, total=None, detail="Generating…")
                elif etype == "done":
                    reported_terminal = True
                    finish = event.get("finishReason")
                    if finish == "cancelled":
                        tick(state="cancelled", done=count, total=None,
                             detail=f"Cancelled after {count} chunk{'' if count == 1 else 's'}")
                    elif not event.get("ok", True):
                        tick(state="error", done=count, total=None,
                             message=str((event.get("error") or {}).get("message") or "generation failed"))
                    else:
                        tick(state="done", done=count, total=count,
                             detail=f"Generated {event.get('characters') or 0} characters")
                yield event
                if etype == "chunk" and supervisor._cancel_requested(job):
                    # Through the host, which reads the SIGTERM exit back as
                    # a `cancelled` done frame — the loop above then ticks the
                    # row cancelled and the caller gets a result, not a 500.
                    proc = child.get("proc")
                    if proc is not None:
                        apple_host.cancel(proc)
        finally:
            if not reported_terminal:
                reported_terminal = True
                tick(state="error", done=count, total=None,
                     message="generation stopped before it finished")

    warnings = list(warnings or [])

    def frame(text: str, event: dict) -> dict:
        finish = str(event.get("finishReason") or "stop")
        metadata = {"os": availability.os,
                    # 26.x is the 2025-generation model; 27 is AFM 3. The tier
                    # is inferred from the OS because the API names none.
                    "modelGeneration": "afm-3" if availability.os.startswith("27") else "afm-2025",
                    "usageReported": False}
        if finish == "content-filter" and event.get("message"):
            metadata["refusal"] = str(event.get("message"))
        return ai_result({"text": text}, provider="apple", model=model, usage=None,
                         finish_reason=finish, warnings=warnings, request_id=job,
                         metadata=metadata)

    if not stream:
        text, final = [], None
        try:
            for event in walk():
                if event.get("type") == "chunk":
                    text.append(event.get("text") or "")
                elif event.get("type") == "done":
                    final = event
                    if not event.get("ok", True):
                        error = event.get("error") or {}
                        return _ai_failed(model, str(error.get("type") or "ai_error"),
                                          str(error.get("message") or "generation failed"),
                                          status=502)
        except apple_host.AppleError as e:
            # A helper that dies or stalls AFTER its first frame raises out of
            # `frames()`; the streaming branch maps that to a done frame, this
            # one to the same envelope a first-frame failure gets.
            return _ai_failed(model, e.type, str(e), status=504 if e.type == "timeout" else 502)
        ai_metrics.record(model, None)
        return JSONResponse({"ok": True, "result": frame("".join(text), final or {})})

    def lines():
        text, think = [], []
        try:
            for event in walk():
                if event.get("type") == "chunk":
                    chunk = event.get("text") or ""
                    row = {"type": "chunk", "text": chunk}
                    if event.get("channel") == "reasoning":
                        think.append(chunk)
                        row["channel"] = "reasoning"
                    else:
                        text.append(chunk)
                    yield json.dumps(row) + "\n"
                elif event.get("type") == "done":
                    ok = bool(event.get("ok", True))
                    if ok:
                        ai_metrics.record(model, None)
                        yield json.dumps({"type": "done", "ok": True,
                                          "result": frame("".join(text), event)}) + "\n"
                    else:
                        error = event.get("error") or {}
                        ai_metrics.record_failure(model, str(error.get("type") or "ai_error"))
                        yield json.dumps({"type": "done", "ok": False, "error": {
                            "type": str(error.get("type") or "ai_error"),
                            "message": str(error.get("message") or "generation failed")}}) + "\n"
        except apple_host.AppleError as e:
            ai_metrics.record_failure(model, e.type)
            yield json.dumps({"type": "done", "ok": False,
                              "error": {"type": e.type, "message": str(e)}}) + "\n"

    return StreamingResponse(lines(), media_type="application/x-ndjson")


#: Wait-row polling: how often the OS is asked whether Apple's model landed.
_APPLE_WAIT_TICK_S = 5.0
_APPLE_WAIT_MAX_S = 6 * 3600.0


def _apple_wait_row(model: str, reason: str) -> str:
    """Open (once) the row a 409 `model_loading` from the apple tier points at,
    and poll the probe until the OS says the model is ready.

    The contract is a jobId the page can watch (SPEC AI-5); the local tier's
    row is the load it started, but nothing here can start Apple's download
    — the OS does that on its own schedule — so the row shows the wait and
    closes itself when the probe flips. Deterministic id per model, like
    `supervisor.job_id_for`, so a second caller joins the same row.
    """
    from fused_render.ai import supervisor
    from fused_render.ai.apple import host as apple_host

    job = supervisor.JOB_PREFIX + model
    with _apple_wait_lock:
        if job in _apple_waits:
            return job
        _apple_waits.add(job)
    fields = {"title": "Apple on-device model", "model": model, "kind": "task",
              "cancellable": False, "unit": ""}
    supervisor._report(job, **fields, state="running", done=None, total=None,
                       detail=reason[:120])

    def poll() -> None:
        deadline = time.monotonic() + _APPLE_WAIT_MAX_S
        try:
            while time.monotonic() < deadline:
                time.sleep(_APPLE_WAIT_TICK_S)
                availability = apple_host.probe(force=True)
                if availability.ok:
                    supervisor._report(job, **fields, state="done", detail="Ready")
                    return
                if availability.state != "loading":
                    supervisor._report(job, **fields, state="error",
                                       message=availability.reason)
                    return
                supervisor._report(job, **fields, state="running", done=None, total=None,
                                   detail=availability.reason[:120])
            supervisor._report(job, **fields, state="error",
                               message="Apple's model did not become ready")
        finally:
            with _apple_wait_lock:
                _apple_waits.discard(job)

    threading.Thread(target=poll, name="ai-apple-wait", daemon=True).start()
    return job


_apple_wait_lock = threading.Lock()
_apple_waits: set[str] = set()


def _ai_usage(raw) -> dict | None:
    """Normalize CLI usage to exactly {input_tokens, output_tokens} or None.

    The response schema GUARANTEES this shape (Anthropic-style names, NOT
    OpenAI's prompt_tokens/completion_tokens — see RH-11): pages read
    usage.output_tokens without guarding, so a CLI whose usage block gains,
    loses or retypes fields must degrade to null rather than leak an unknown
    shape through."""
    if not isinstance(raw, dict):
        return None
    tokens = {k: raw.get(k) for k in ("input_tokens", "output_tokens")}
    if any(not isinstance(v, int) or isinstance(v, bool)
           for v in tokens.values()):
        return None
    return tokens


# Warm claude instance for fused.ai (D168/D169): pay the ~2s Node/CLI
# startup before the first request instead of inside it. Fire-and-forget —
# server readiness never waits on it, and a missing binary just skips it.
#
# A fresh `_AiSession` is built here rather than reusing the module-level
# one: `_AiSession.lock` is an `asyncio.Lock`, which binds itself to
# whichever event loop first contends it and never rebinds. `prewarm_ai()`
# is an `@on_startup` hook, so every app build touches its session's lock;
# reusing one instance across two independent app builds (each with its own
# event loop, e.g. two `TestClient(create_app(...))` blocks in one process)
# risks a `RuntimeError: ... is bound to a different event loop` the moment
# that lock is ever contended in one of those builds. A fresh session per
# app keeps a build's lock scoped to only its own lifespan's loop.
#
# `app`, when given, is the app this session belongs to: the session is
# stashed on `app.state.ai_session` so that app's OWN shutdown hook —
# and its request handlers, via `request.app.state.ai_session` — reach this
# exact session rather than whatever the module global happens to hold by
# the time they run. Two app builds overlapping in one process each prewarm
# in turn, so the global is reassigned twice; without the app.state copy, a
# first app's shutdown would close whatever the SECOND app's prewarm most
# recently pointed the global at, orphaning its own session's subprocess and
# leaving the second app's shutdown to close an already-closed session.
# `_AI_SESSION` itself is still updated, as the default for callers with no
# app handle (a bare module-level call, or a test driving `_ai_relay`
# directly).
def prewarm_ai(app=None, delay: float = 0.0):
    global _AI_SESSION
    _AI_SESSION = _AiSession()
    if delay:
        _AI_SESSION.prewarm_default(delay=delay)
    else:
        _AI_SESSION.prewarm_default()
    if app is not None:
        app.state.ai_session = _AI_SESSION

async def shutdown_ai_session(app=None):
    session = getattr(app.state, "ai_session", None) if app is not None else None
    if session is None:
        session = _AI_SESSION
        # A lean app never sets `app.state.ai_session`, so it lands here on
        # every teardown. Acquiring the global's asyncio.Lock binds it to
        # this loop (a later TestClient/app on another loop then hits "bound
        # to a different event loop"), so touch it only if something on the
        # global was actually started — a live process or a pending prewarm.
        if session._proc is None and session._spawn_task is None:
            session = None
    if session is not None:
        await session.shutdown()
    # The apple tier's helper is a child of this server too (host.py); it is
    # stopped here beside the Claude instance rather than left to die with the
    # pipe, so a transcription mid-run gets its cancel rather than a SIGPIPE.
    try:
        from fused_render.ai.apple import host as apple_host
        await asyncio.to_thread(apple_host.shutdown)
    except Exception:  # noqa: BLE001 - shutdown must not fail on a tier that never started
        pass


@router.post("/api/ai")
async def api_ai(request: Request, body: dict = Body(...),
                 x_fused: str | None = Header(default=None),
                 x_fused_page: str | None = Header(default=None),
                 x_fused_requester: str | None = Header(default=None),
                 x_fused_requester_label: str | None = Header(default=None)):
    # fused.ai.text() — validation and the claude CLI hop live in _ai_relay
    # (module-level so tests can drive it with the subprocess mocked).
    # `request.app.state.ai_session` is THIS app's own session, stashed by
    # `prewarm_ai(app)` at startup — not the module global, which a second,
    # overlapping app build may have already reassigned.
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    session = getattr(request.app.state, "ai_session", None)
    page = unquote(x_fused_page) if x_fused_page else ""
    # `X-Fused-Requester`/`X-Fused-Requester-Label` — attribution for
    # contention detection, not authorization: a missing header is simply an
    # anonymous requester, the same as every other caller this route never
    # trusted further than that.
    requester_id = unquote(x_fused_requester) if x_fused_requester else ""
    requester_label = unquote(x_fused_requester_label) if x_fused_requester_label else ""
    return await _ai_relay(body, session=session, page=page,
                           requester_id=requester_id, requester_label=requester_label)


@router.get("/api/ai/turns/{turn_id}/tools")
def api_ai_turn_tools(turn_id: str, x_fused: str | None = Header(default=None)):
    """The bridge's `tools/list` (D1460): the tools the turn's caller
    declared, as sent. 404 once the turn has ended."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    turn = _AI_TURNS.get(turn_id)
    if turn is None:
        return JSONResponse({"error": "no such AI turn"}, status_code=404)
    return {"tools": turn.tools}


@router.post("/api/ai/turns/{turn_id}/call")
async def api_ai_turn_call(turn_id: str, body: dict = Body(...),
                           x_fused: str | None = Header(default=None)):
    """The bridge's `tools/call` (D1460): emits the `tool_call` frame on the
    turn's stream and BLOCKS until the caller posts the result (or the
    relay's timeout, or the turn ends — both answer an `isError` text the
    model reads as a failed tool). Loopback only, like every `X-Fused`
    route; the turn id is the bridge's credential."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    turn = _AI_TURNS.get(turn_id)
    if turn is None:
        return JSONResponse({"error": "no such AI turn"}, status_code=404)
    name = body.get("name")
    if not isinstance(name, str) or not name:
        return JSONResponse({"error": "'name' must be a string"}, status_code=400)
    tool_input = body.get("input")
    if not isinstance(tool_input, dict):
        tool_input = {}
    return await turn.call(name, tool_input)


@router.post("/api/ai/turns/{turn_id}/results")
async def api_ai_turn_result(turn_id: str, body: dict = Body(...),
                             x_fused: str | None = Header(default=None)):
    """The caller's answer to one `tool_call` frame (D1460): `{id, content,
    isError?}`. 404 for a turn that ended, 409 for a call the turn is not
    waiting on (answered twice, or an id from another turn). `async` on
    purpose, though it awaits nothing: a sync route runs on a worker
    thread, and `Future.set_result` is not thread-safe."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    turn = _AI_TURNS.get(turn_id)
    if turn is None:
        return JSONResponse({"error": "no such AI turn"}, status_code=404)
    call_id = body.get("id")
    if not isinstance(call_id, str) or not call_id:
        return JSONResponse({"error": "'id' must be the tool_call frame's id"},
                            status_code=400)
    content = body.get("content")
    if not isinstance(content, str):
        content = json.dumps(content) if content is not None else ""
    if not turn.resolve(call_id, content, bool(body.get("isError"))):
        return JSONResponse({"error": "the turn is not waiting on that call"},
                            status_code=409)
    return {"ok": True}


@router.get("/api/ai/metrics")
def api_ai_metrics(minutes: float = 15):
    """What this process has generated, and when — SPEC AI-12.

    An UNGUARDED read, like every other read in this app: the `X-Fused` guard
    (D3) is on the routes that spend this machine's time, and there is nothing
    here but counters a page could have kept itself. It reads no disk and takes
    no lock anybody waits on, so the Usage tab can poll it.

    `minutes` is the width of the returned series; it is CLAMPED rather than
    refused (1 .. the ring's own retention), because a graph asking for two
    hours from a store that keeps one should get the hour, not a 400.
    """
    return ai_metrics.snapshot(minutes)
