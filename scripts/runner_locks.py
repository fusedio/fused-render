"""Refresh the AI runners' uv.lock files, and prove a set of them installs.

    python scripts/runner_locks.py refresh [runner ...]      # rewrite the locks
    python scripts/runner_locks.py macos14 [runner ...]      # resolve for macOS 14
    python scripts/runner_locks.py install [runner ...]      # real installs + imports (a Mac)
    python scripts/runner_locks.py whisper                   # transcribe a spoken clip (a Mac)
    python scripts/runner_locks.py changed <base>            # runners a diff touches, one per line

.github/workflows/runner-locks.yml runs these (D1823). Stdlib only.

A lock is what a user's Mac installs on first use of an engine (D1821), so a
refresh must not take a version their macOS cannot run. GitHub no longer offers
a macOS 14 image, so uv answers that itself: a sync resolved for macOS 14 names
the package that has no wheel for it, and the refresh takes an older one.
"""
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUNNERS = os.path.join(ROOT, "fused_render", "ai", "runners")
FLOOR = "14.0"
WHISPER_MODEL = "mlx-community/whisper-tiny.en-8bit"

#: Versions a refresh must not pass for a reason uv cannot see: they install and
#: then fail. Remove a line once the engine runs on the newer version.
HOLDS = {
    # 5.26 needs PyTorch for EmbeddingGemma's processor, which this venv has not.
    "mlx_embed": ["transformers<5.25"],
}

#: What each Mac runner's worker imports from its venv. An install that cannot
#: import is the failure `uv sync` never reports.
IMPORTS = {
    "diffusers_image": "torch torchvision diffusers transformers PIL",
    "faster_whisper": "faster_whisper av sherpa_onnx",
    "laya_mlx": "laya_mlx",
    "laya_onnx": "onnxruntime laya_mlx",
    "llamacpp_text": "llama_cpp jinja2",
    "ltx_video": "ltx_core_mlx ltx_pipelines_mlx imageio_ffmpeg",
    "mflux_image": "mflux mlx.core PIL",
    "mlx_audio_tts": "mlx_audio mlx.core",
    "mlx_embed": "mlx_embeddings mlx_vlm pillow_heif",
    "mlx_text": "mlx_vlm jinja2 PIL",
    "mlx_whisper": "mlx_whisper av onnxruntime sherpa_onnx",
    "onnx_embed": "onnxruntime tokenizers pillow_heif",
    "sherpa_tts": "sherpa_onnx",
    "vision_torch": "torch transformers pillow_heif",
}


def all_runners():
    return sorted(d for d in os.listdir(RUNNERS)
                  if os.path.isfile(os.path.join(RUNNERS, d, "pyproject.toml")))


def mac_runners(names):
    return [n for n in names if not n.endswith(("_cuda", "_rocm", "_vulkan"))]


def uv(folder, *args, **env):
    return subprocess.run(["uv", *args], cwd=folder, text=True, capture_output=True,
                          env={**os.environ, **env})


def sync(name, venv, *extra, folder=None, **env):
    """The app's own install command (`_env_install_worker._build`), on the lock."""
    folder = folder or os.path.join(RUNNERS, name)
    with open(os.path.join(folder, "pyproject.toml"), encoding="utf-8") as f:
        builds = re.search(r"^allow_build = true", f.read(), re.M)
    no_build = [] if builds else ["--no-build", "--no-install-project"]
    return uv(folder, "sync", "--locked", "--no-default-groups", "--python", "3.12",
              *no_build, *extra, UV_PROJECT_ENVIRONMENT=venv, **env)


def macos14_error(name, folder=None):
    """uv's error for this lock on macOS 14, or None when it installs there."""
    with tempfile.TemporaryDirectory() as tmp:
        r = sync(name, os.path.join(tmp, "venv"), "--dry-run",
                 "--python-platform", "aarch64-apple-darwin",
                 folder=folder, MACOSX_DEPLOYMENT_TARGET=FLOOR)
    return None if r.returncode == 0 else r.stderr.strip()


def versions(lock):
    with open(lock, encoding="utf-8") as f:
        return set(re.findall(r'^\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"',
                              f.read(), re.M))


def refresh(name):
    """Upgrade one lock in place. Returns the lines for the PR body; on any
    failure the old lock stays and the error is raised."""
    src = os.path.join(RUNNERS, name)
    holds = list(HOLDS.get(name, []))
    with tempfile.TemporaryDirectory() as tmp:
        for f in ("pyproject.toml", "uv.lock"):
            shutil.copy(os.path.join(src, f), tmp)
        for _ in range(10):
            pins = [a for h in holds for a in ("--upgrade-package", h)]
            r = uv(tmp, "lock", "--python", "3.12", "--upgrade", *pins)
            if r.returncode:
                raise RuntimeError(r.stderr.strip()[-800:])
            err = macos14_error(name, tmp) if mac_runners([name]) else None
            if err is None:
                break
            bad = re.search(r"Distribution `([^=`]+)==([^ `]+)", err)
            if not bad:
                raise RuntimeError(err[-800:])
            holds = [h for h in holds if not h.startswith(bad[1] + "<")]
            holds.append(f"{bad[1]}<{bad[2]}")
        else:
            raise RuntimeError(f"no macOS {FLOOR} resolution after 10 tries: {holds}")
        old, new = versions(os.path.join(src, "uv.lock")), versions(os.path.join(tmp, "uv.lock"))
        shutil.copy(os.path.join(tmp, "uv.lock"), src)
    was = {}
    for pkg, v in sorted(old - new):
        was.setdefault(pkg, []).append(v)
    lines = [f"{p} {', '.join(was.get(p, ['new']))} → {v}" for p, v in sorted(new - old)]
    return lines, holds


def cmd_refresh(names):
    failed = False
    for name in names:
        try:
            lines, holds = refresh(name)
        except RuntimeError as e:
            failed = True
            print(f"- **`{name}`: not refreshed**\n  ```\n  " + str(e).replace("\n", "\n  ") + "\n  ```")
            continue
        if lines:
            held = f" (held: {', '.join(f'`{h}`' for h in holds)})" if holds else ""
            print(f"- **`{name}`**{held}: " + "; ".join(lines))
        sys.stdout.flush()
    return 1 if failed else 0


def cmd_macos14(names):
    bad = {n: e for n in mac_runners(names) if (e := macos14_error(n))}
    for n, e in bad.items():
        print(f"::error::{n} does not install on macOS {FLOOR}: {e.splitlines()[-1]}")
    print(f"{len(mac_runners(names)) - len(bad)} of {len(mac_runners(names))} install on macOS {FLOOR}")
    return 1 if bad else 0


def cmd_install(names):
    failed = False
    for n in mac_runners(names):
        venv = os.path.join(tempfile.mkdtemp(), "venv")  # a fresh one each: disk is small
        t = time.time()
        r = sync(n, venv)
        if r.returncode == 0:
            r = subprocess.run([os.path.join(venv, "bin", "python"), "-c",
                                "import " + ", ".join(IMPORTS[n].split())],
                               text=True, capture_output=True)
        shutil.rmtree(os.path.dirname(venv), ignore_errors=True)
        print(f"{'ok  ' if r.returncode == 0 else 'FAIL'} {n} ({time.time() - t:.0f}s)", flush=True)
        if r.returncode:
            failed = True
            print(f"::error::{n}: {(r.stderr.strip().splitlines() or ['no output'])[-1]}")
            print(r.stderr[-3000:], flush=True)
    return 1 if failed else 0


def cmd_whisper():
    """Install MLX Whisper from its lock, start its real worker, and have it
    write down a clip the Mac's own voice speaks."""
    tmp = tempfile.mkdtemp()
    venv, clip = os.path.join(tmp, "venv"), os.path.join(tmp, "clip.aiff")
    r = sync("mlx_whisper", venv)
    if r.returncode:
        print(r.stderr)
        return 1
    subprocess.run(["say", "-o", clip, "The quick brown fox jumps over the lazy dog."], check=True)
    token, status = secrets.token_hex(8), os.path.join(tmp, "status.json")
    log = open(os.path.join(tmp, "worker.log"), "w+", encoding="utf-8")
    worker = subprocess.Popen(
        [os.path.join(venv, "bin", "python"), os.path.join(RUNNERS, "mlx_whisper", "worker.py"),
         "--model", WHISPER_MODEL, "--status", status],
        env={**os.environ, "FUSED_AI_WORKER_TOKEN": token}, stdout=log, stderr=log)

    def call(path, body=None, timeout=30):
        with open(status, encoding="utf-8") as f:
            port = json.load(f)["port"]
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}", headers={"X-Fused-Worker": token},
            data=None if body is None else json.dumps(body).encode())
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.load(resp)

    try:
        state, deadline = {}, time.monotonic() + 300
        while state.get("state") != "ready":
            if worker.poll() is not None or state.get("state") == "error" or time.monotonic() > deadline:
                raise RuntimeError(f"the worker never became ready: {state}")
            time.sleep(1)
            if os.path.exists(status):
                state = call("/health")
        reply = call("/generate", {"path": clip, "out": os.path.join(tmp, "out.json"),
                                   "outText": os.path.join(tmp, "out.txt")}, timeout=180)
        if not reply.get("ok"):
            raise RuntimeError(f"transcription failed: {reply}")
        with open(os.path.join(tmp, "out.txt"), encoding="utf-8") as f:
            heard = f.read().strip()
        print(f"heard: {heard!r}")
        if "brown fox" not in heard.lower():
            raise RuntimeError("the transcript is not what was said")
        return 0
    except (RuntimeError, OSError) as e:
        log.seek(0)
        print(log.read()[-4000:])
        print(f"::error::MLX Whisper from its lock: {e}")
        return 1
    finally:
        worker.kill()
        worker.wait()
        shutil.rmtree(tmp, ignore_errors=True)


def cmd_changed(base):
    """The runners whose manifest or lock the branch changed; all of them when
    the script or its workflow did."""
    out = subprocess.run(["git", "diff", "--name-only", f"{base}...HEAD"], cwd=ROOT,
                         check=True, text=True, capture_output=True).stdout.split()
    if any(p in ("scripts/runner_locks.py", ".github/workflows/runner-locks.yml") for p in out):
        print("\n".join(all_runners()))
        return 0
    hit = {m[1] for p in out
           if (m := re.match(r"fused_render/ai/runners/([^/]+)/(pyproject\.toml|uv\.lock)$", p))}
    print("\n".join(n for n in all_runners() if n in hit))
    return 0


def main(argv):
    if not argv or argv[0] not in ("refresh", "macos14", "install", "whisper", "changed"):
        print(__doc__, file=sys.stderr)
        return 2
    cmd, args = argv[0], argv[1:]
    if cmd == "whisper":
        return cmd_whisper()
    if cmd == "changed":
        return cmd_changed(args[0])
    names = args or all_runners()
    return {"refresh": cmd_refresh, "macos14": cmd_macos14, "install": cmd_install}[cmd](names)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
