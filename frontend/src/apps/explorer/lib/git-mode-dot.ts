// THE GIT MODE'S DOT (owner, 2026-12-08): the explorer's view-mode control
// marks its `git` entry with the repository's state — red for a conflict or a
// status git could not read, yellow for something to pull, green for
// something to push or staged (shell/git-dock-lib `gitModeDot` decides).
//
// Read off the rail's own route (`GET /api/git/rail`, routers/git_rail.py) on
// the rail's own cadence (shell/claude-rail/rail-git.ts): when the path
// changes, a beat after a task in this repository changes status (a run that
// ended may have committed), and when the tab comes back into view — plus
// when `refreshKey` moves (the view's mode: leaving the Git view after a
// commit or a stage re-reads). No timer of its own. One commit asked for —
// the dot reads only the counts — and through api's `readRailGit`, so a read
// the rail is making of the same path on the same beat is joined, not repeated.
import { useEffect, useMemo, useRef, useState } from "react";
import { readRailGit, type RailGitRepo } from "@platform/lib/api";
import { useTasksPulseRows } from "@shell/tasksPulse";
import { gitModeDot, type GitModeDot } from "@shell/git-dock-lib";

const PULSE_SETTLE_MS = 2500;

/** The dot for the repository `path` sits in; `path` null = nothing asked. */
export function useGitModeDot(path: string | null, refreshKey?: string): GitModeDot | null {
  const [repo, setRepo] = useState<RailGitRepo | null>(null);
  const seq = useRef(0);
  // "fresh": skip any shared read; "live": join one in flight, never a settled one.
  const reloadRef = useRef<(how?: "fresh" | "live") => void>(() => {});
  reloadRef.current = (how) => {
    if (!path) return;
    const mine = ++seq.current;
    readRailGit(path, 1, { fresh: how === "fresh", live: how === "live" }).then(
      (r) => {
        if (mine === seq.current) setRepo(r.repo);
      },
      () => {
        /* a failed read keeps what is on screen */
      },
    );
  };
  useEffect(() => {
    setRepo(null);
    reloadRef.current();
    return () => {
      ++seq.current;
    };
  }, [path]);
  const keyed = useRef(true);
  useEffect(() => {
    if (keyed.current) {
      keyed.current = false;
      return;
    }
    // Fresh: leaving the Git view may follow a commit made inside it, which
    // a read shared from a moment ago would not have seen.
    reloadRef.current("fresh");
  }, [refreshKey]);
  const rows = useTasksPulseRows();
  const root = repo?.root ?? null;
  const statusKey = useMemo(() => {
    if (!root) return "";
    const base = root.replace(/\/+$/, "");
    const under = (p: string | undefined) => !!p && (p === base || p.startsWith(base + "/"));
    return rows
      .filter((t) => under(t.project) || under(t.target))
      .map((t) => t.key + ":" + t.status)
      .join("\n");
  }, [rows, root]);
  // SEEDED PER ROOT: the first key a root yields is the baseline, not a
  // change — the "" before the first answer names the root would otherwise
  // read as a move and fire a second read a beat after every mount.
  const seen = useRef<{ root: string | null; key: string } | null>(null);
  useEffect(() => {
    const was = seen.current;
    seen.current = { root, key: statusKey };
    if (!root || !was || was.root !== root || was.key === statusKey) return;
    const t = window.setTimeout(() => reloadRef.current(), PULSE_SETTLE_MS);
    return () => window.clearTimeout(t);
  }, [statusKey, root]);
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") reloadRef.current("live");
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);
  return path ? gitModeDot(repo) : null;
}
