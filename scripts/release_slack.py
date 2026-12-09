#!/usr/bin/env python3
"""Post release-pipeline events to Slack (#fused-render-releases).

Run by the notify-* jobs in .github/workflows/release.yml. Stdlib only, so the
job needs nothing but a checkout and the runner's python3.

  release_slack.py failure   one message naming each failed job among the
                             calling job's `needs`, with the failed step, the
                             error text from its log and a link to the job.
  release_slack.py released  one message once every release job succeeded
                             (or was skipped by a single-platform dispatch).

Inputs come from the environment: NEEDS_JSON (the caller's `toJSON(needs)`),
RELEASE_TAG, SLACK_WEBHOOK_URL, GITHUB_TOKEN and GitHub's own GITHUB_*
variables. With no webhook configured it warns and exits 0, so a missing
secret never turns a release red. --dry-run prints the payload instead of
posting it; with --run-id it reads a past run, which is how to try a change:

  GITHUB_TOKEN=$(gh auth token) python3 scripts/release_slack.py failure \\
    --dry-run --run-id 48352144810 --jobs verify
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request

API = "https://api.github.com"
REPO_DEFAULT = "fusedio/fused-render"
MAX_JOBS = 5  # failed jobs shown in one message; the rest are counted
EXCERPT_CHARS = 1400  # per job; a Slack section holds 3000
CONTEXT_LINES = 18

# Labels for the released message, in the order they are listed.
RELEASE_PARTS = [
    ("build-sign-notarize-release", "macOS (Apple silicon)"),
    ("build-sign-notarize-release-intel", "macOS (Intel)"),
    ("build-linux-release", "Linux"),
    ("publish-pypi", "PyPI"),
    ("bump-homebrew", "Homebrew"),
    ("publish-download-page", "Download page"),
]

_TS = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?")
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_GENERIC_ERROR = re.compile(r"^Process completed with exit code \d+\.?$")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # noqa: ANN002, ANN003
        return None


def _gh(path: str, token: str) -> urllib.request.Request:
    return urllib.request.Request(
        path if path.startswith("http") else API + path,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )


def gh_json(path: str, token: str) -> dict:
    with urllib.request.urlopen(_gh(path, token), timeout=30) as resp:
        return json.load(resp)


def run_jobs(repo: str, run_id: str, attempt: str, token: str) -> list[dict]:
    """Every job of this run attempt. The attempt matters: after "Re-run
    failed jobs" the earlier attempt's failures are history, not news."""
    jobs: list[dict] = []
    page = 1
    while True:
        data = gh_json(
            f"/repos/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs"
            f"?per_page=100&page={page}",
            token,
        )
        jobs += data.get("jobs", [])
        if len(jobs) >= data.get("total_count", 0) or not data.get("jobs"):
            return jobs
        page += 1


def job_log(repo: str, job_id: int, token: str) -> str:
    """The job's plain-text log. The API answers with a redirect to signed
    blob storage, which must be fetched WITHOUT our Authorization header."""
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        opener.open(_gh(f"/repos/{repo}/actions/jobs/{job_id}/logs", token), timeout=30)
        return ""  # a 200 here would be unexpected; treat as no log
    except urllib.error.HTTPError as err:
        location = err.headers.get("Location") if err.code in (301, 302, 303, 307, 308) else None
        if not location:
            raise
    with urllib.request.urlopen(location, timeout=60) as resp:
        return resp.read().decode("utf-8", "replace")


def error_excerpt(log: str) -> str:
    """The part of a failed job's log that says what went wrong.

    In order: messages a step raised with ::error:: (minus the generic "exit
    code 1" line every failing step gets), then pytest's short summary when
    the job ran tests, otherwise the last lines the failing step printed.
    """
    lines = [_ANSI.sub("", _TS.sub("", raw)).rstrip() for raw in log.splitlines()]
    # Everything after the failing step is runner housekeeping.
    end = len(lines)
    for i, line in enumerate(lines):
        if line == "Post job cleanup." or (
            line.startswith("##[end-action") and "outcome=failure" in line
        ):
            end = i
            break
    body = lines[:end]

    errors = []
    for line in body:
        if line.startswith("##[error]"):
            msg = line[len("##[error]"):].strip()
            if msg and not _GENERIC_ERROR.match(msg) and msg not in errors:
                errors.append(msg)

    summary_at = next(
        (i for i, line in enumerate(body) if "short test summary info" in line), None
    )
    if summary_at is not None:
        detail = [
            line for line in body[summary_at + 1:]
            if line.strip() and not line.startswith("##[")
        ][:CONTEXT_LINES]
    else:
        # Stop at the generic exit-code line: what precedes it is the output
        # of the command that failed.
        stop = next(
            (i for i, line in enumerate(body)
             if line.startswith("##[error]") and _GENERIC_ERROR.match(line[9:].strip())),
            len(body),
        )
        detail = [
            line for line in body[:stop]
            if line.strip() and not line.startswith("##[")
        ][-CONTEXT_LINES:]

    text = "\n".join(errors + ([""] if errors and detail else []) + detail).strip()
    if len(text) > EXCERPT_CHARS:
        text = "…" + text[-(EXCERPT_CHARS - 1):]
    return text or "(no error output found in the log)"


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, "") or default


def _context(args: argparse.Namespace) -> dict:
    repo = _env("GITHUB_REPOSITORY", REPO_DEFAULT)
    server = _env("GITHUB_SERVER_URL", "https://github.com")
    run_id = args.run_id or _env("GITHUB_RUN_ID")
    return {
        "repo": repo,
        "server": server,
        "run_id": run_id,
        "attempt": args.attempt or _env("GITHUB_RUN_ATTEMPT", "1"),
        "run_url": f"{server}/{repo}/actions/runs/{run_id}",
        "tag": _env("RELEASE_TAG", "(unknown tag)"),
        "actor": _env("GITHUB_ACTOR"),
        "token": _env("GITHUB_TOKEN"),
    }


def _needs() -> dict:
    try:
        return json.loads(_env("NEEDS_JSON", "{}"))
    except json.JSONDecodeError:
        return {}


def _section(text: str) -> dict:
    return {"type": "section", "text": {"type": "mrkdwn", "text": text[:3000]}}


def _belongs_to(job_name: str, key: str) -> bool:
    # A reusable workflow's jobs are named "<caller job> / <job>".
    return job_name == key or job_name.startswith(key + " / ")


def failure_payload(ctx: dict, keys: list[str]) -> dict | None:
    jobs = [
        j for j in run_jobs(ctx["repo"], ctx["run_id"], ctx["attempt"], ctx["token"])
        if j.get("conclusion") == "failure" and any(_belongs_to(j["name"], k) for k in keys)
    ]
    # test.yml's "Test Status" gate fails whenever another test job did; it
    # adds nothing next to the job that actually failed.
    real = [j for j in jobs if not j["name"].endswith("/ Test Status")]
    jobs = real or jobs
    if not jobs:
        return None

    names = ", ".join(j["name"] for j in jobs[:MAX_JOBS])
    blocks = [
        _section(
            f":x: *fused-render {ctx['tag']} release failed* — {names}\n"
            f"<{ctx['run_url']}|Open the run>"
            + (f" · started by {ctx['actor']}" if ctx["actor"] else "")
        )
    ]
    for job in jobs[:MAX_JOBS]:
        step = next(
            (s["name"] for s in job.get("steps") or [] if s.get("conclusion") == "failure"),
            None,
        )
        try:
            excerpt = error_excerpt(job_log(ctx["repo"], job["id"], ctx["token"]))
        except (urllib.error.URLError, TimeoutError) as err:
            excerpt = f"(could not read the job log: {err})"
        excerpt = excerpt.replace("```", "'''")
        blocks.append({"type": "divider"})
        blocks.append(_section(
            f"*<{job['html_url']}|{job['name']}>*"
            + (f"\nFailed step: *{step}*" if step else "")
            + f"\n```{excerpt}```"
        ))
    if len(jobs) > MAX_JOBS:
        blocks.append(_section(f"…and {len(jobs) - MAX_JOBS} more failed job(s) in the run."))
    return {"text": f"fused-render {ctx['tag']} release failed: {names}", "blocks": blocks}


def released_payload(ctx: dict, needs: dict) -> dict:
    mac = (needs.get("build-sign-notarize-release") or {}).get("outputs") or {}
    linux = (needs.get("build-linux-release") or {}).get("outputs") or {}
    version = mac.get("version") or linux.get("version") or ctx["tag"].lstrip("v")
    release_url = f"{ctx['server']}/{ctx['repo']}/releases/tag/{ctx['tag']}"

    shipped, skipped = [], []
    for key, label in RELEASE_PARTS:
        result = (needs.get(key) or {}).get("result")
        if result == "success":
            shipped.append(label)
        elif result:
            skipped.append(label)

    links = [f"<{release_url}|GitHub Release>"]
    if (needs.get("publish-pypi") or {}).get("result") == "success":
        links.append(f"<https://pypi.org/project/fused-render/{version}/|PyPI>")
    if (needs.get("publish-download-page") or {}).get("result") == "success":
        links.append("<https://render.fused.io|Download page>")
    links.append(f"<{ctx['run_url']}|Run>")

    lines = [
        f":white_check_mark: *fused-render {ctx['tag']} released*",
        "Shipped: " + (", ".join(shipped) or "nothing"),
    ]
    if skipped:
        lines.append("Not in this run: " + ", ".join(skipped))
    if _env("IGNORE_TEST_FAILURES") == "true":
        lines.append(
            ":warning: Released with ignore_test_failures: tests did not gate this "
            "release (see verify-nonblocking in the run)"
        )
    lines.append(" · ".join(links))
    return {"text": f"fused-render {ctx['tag']} released", "blocks": [_section("\n".join(lines))]}


def post(webhook: str, payload: dict) -> None:
    req = urllib.request.Request(
        webhook,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        resp.read()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("event", choices=["failure", "released"])
    parser.add_argument("--dry-run", action="store_true", help="print the payload, post nothing")
    parser.add_argument("--run-id", help="read this run instead of GITHUB_RUN_ID")
    parser.add_argument("--attempt", help="run attempt (default GITHUB_RUN_ATTEMPT or 1)")
    parser.add_argument(
        "--jobs", nargs="+",
        help="job keys to report on (default: those that failed in NEEDS_JSON)",
    )
    args = parser.parse_args()

    webhook = _env("SLACK_WEBHOOK_URL")
    if not webhook and not args.dry_run:
        print("::warning::SLACK_RELEASES_WEBHOOK_URL is not set; no Slack message sent")
        return 0

    ctx = _context(args)
    needs = _needs()
    if args.event == "failure":
        keys = args.jobs or [k for k, v in needs.items() if (v or {}).get("result") == "failure"]
        payload = failure_payload(ctx, keys) if keys else None
        if payload is None:
            print(f"no failed job found for {keys}; nothing to send")
            return 0
    else:
        payload = released_payload(ctx, needs)

    if args.dry_run:
        print(json.dumps(payload, indent=2))
        return 0
    post(webhook, payload)
    print("Slack message sent")
    return 0


if __name__ == "__main__":
    sys.exit(main())
