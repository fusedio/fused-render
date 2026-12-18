// Pure formatting helpers. No DOM, no fetch. (The vanilla module also carried
// escapeHtml — dropped: JSX escapes text content itself.)
import { ORIGIN_BY_ROUTE } from "@platform/lib/originRoutes";
import { canonFsPath, isDriveAbs, isUncPath, parentFsPath } from "@platform/lib/path-url";

// THE CLIENT-SIDE COUNTERPART TO `origin_for_page` (fused_render/jobs.py) —
// found and reused for the SAME reason that function exists (a `.dl-origin`
// caption naming who raised a notification row), not a second,
// independently-invented labeller. `Job.origin` is computed server-side, at
// report time, with a closed shell-route table and a `projectenv`
// project-root lookup neither of which a client-raised message's `notify()`
// call (`platform/lib/notifications.ts`) or a waiting task's own row
// (`shell/tasks-lib.ts`'s `attentionRows`) can reach synchronously — no
// request round trip happens at either call site.
//
// Until this fix this function was basename-only and disagreed, visibly,
// with `origin_for_page` on the very sources it CAN name without a round
// trip: a source of `/tasks` labelled "tasks" here and "Scheduler" there. It
// now consults the SAME shared route table (`ORIGIN_BY_ROUTE`,
// `platform/lib/originRoutes.ts`, which `router.ts` and `jobs.py`'s
// `_ORIGIN_BY_ROUTE` also read/mirror) before falling back to the bare-path
// rule. The one thing this function still cannot replicate is
// `origin_for_page`'s PROJECT-name resolution for an ordinary fs path
// (`projectenv.project_root_for` + `projectenv.display_name`), which needs
// server-side filesystem access no client call site has — that remaining
// divergence (an fs path outside the closed route table labels by basename
// here, by project name there) is deliberate and bounded: every route this
// function CAN name authoritatively, it now names identically to the server.
//
// LIVES HERE, NOT in notifications.ts: `tasks-lib.ts` (shell/) needs it too,
// and notifications.ts imports router.ts, which reads `location` at module
// scope — importing notifications.ts from tasks-lib.ts broke every one of
// its tests that don't install a DOM shim before their own static imports
// evaluate (tasks-lib.test.ts had never needed one). format.ts has no
// imports and no side effects of its own, so both callers can reach this
// without dragging that module-init chain in. `originRoutes.ts` has the same
// property, so importing it here does not change that.
export function labelForSource(source: string | undefined): string {
  const trimmed = (source || "").trim();
  if (!trimmed) return "";
  // The full string is tried FIRST: a query-bearing route can itself be a
  // table key (`"/preferences?tab=indexing"` alongside the bare
  // `"/preferences"`) that is MORE specific than what stripping its query
  // string would leave — strip first and the indexing page mislabels as
  // "Preferences". Only once the full string misses is the query string (and
  // any hash) stripped and tried again, which is what turns a task
  // destination like `/explorer/view/Users/x/app?_side=claude&session_id=…`
  // into a clean route/basename lookup instead of carrying that junk tail
  // into either lookup or the basename fallback below.
  const routed = ORIGIN_BY_ROUTE[trimmed];
  if (routed) return routed;
  const withoutQuery = trimmed.split(/[?#]/)[0];
  const routedStripped = ORIGIN_BY_ROUTE[withoutQuery];
  if (routedStripped) return routedStripped;
  // fs-path fallback: basename, extension stripped. `origin_for_page`'s own
  // documented fallback for the same "not a known route" case — see the file
  // header comment above for why this function stops here rather than also
  // resolving a project name.
  const stripped = withoutQuery.replace(/[/\\]+$/, "");
  const segments = stripped.split(/[/\\]/).filter(Boolean);
  const base = segments[segments.length - 1] || stripped;
  const dot = base.lastIndexOf(".");
  const name = dot > 0 ? base.slice(0, dot) : base;
  // ADDITION 1's general case (live testing, 2026-09-17): the symptom was one
  // task ("Transcripto YouTube transcriber finished") captioned "index",
  // because its source was an app's ENTRY PAGE (".../Transcripto/index.html"
  // — see `folderHref`'s comment in schedule-lib.ts: every task made from
  // inside an app targets that entry page). Fixing the one call site that fed
  // this an entry page (`tasks-lib.ts`'s `attentionRows`, now project-first)
  // removes THAT symptom, but this fallback is shared by every caller
  // (notifications.ts too), any of which can still hand it a bare entry-page
  // path with no project name to prefer. "index" alone never identifies what
  // ran — it is the same basename for every app in the system — so when the
  // extension-stripped basename is exactly "index" (case-insensitive; the
  // only entry-file spelling this codebase uses, per folderHref), walk up one
  // segment to the containing folder name instead, which is what actually
  // varies between apps. Deliberately narrow: this does NOT generalize to
  // "any uninformative-looking basename" (e.g. "main", "app") — those are
  // guesses with no evidence behind them, whereas "index" is a documented,
  // closed convention. A path with nothing above the entry file (no parent
  // segment) falls through to "index" unchanged; there is nothing truer to
  // say without a project name, which this function cannot resolve (see the
  // file header comment).
  if (/^index$/i.test(name) && segments.length > 1) {
    const parent = segments[segments.length - 2];
    if (parent) return parent;
  }
  return name;
}

export function formatSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes;
  let u = -1;
  do {
    v /= 1024;
    u++;
  } while (v >= 1024 && u < units.length - 1);
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}

// Parameter counts, the unit models are compared in — "7.2B", "465M". Distinct
// from formatSize: these are counts, not bytes, so the steps are decimal (a
// "7B model" is 7e9 parameters, never 7 * 2^30) and the unit is never implied
// by the number alone.
export function formatParams(count: number | null | undefined): string {
  if (!count || count < 0) return "";
  // The threshold is against the ROUNDED value, not the raw one: a count like
  // 999,700,000 is under 1e9 so the naive check sends it through the M step,
  // where `Math.round(999_700_000 / 1e6)` is 1000 — "1000M" rather than the
  // "1.0B" a reader expects the moment a compact count rolls over three
  // digits (`gemma-3-1b-it`'s own real parameter count is exactly this
  // shape). Checking what the M-step would ROUND TO catches that before it
  // renders, without changing anything for a count nowhere near the boundary.
  if (count >= 1e9 || Math.round(count / 1e6) >= 1000) return `${Number((count / 1e9).toFixed(1))}B`;
  if (count >= 1e6) return `${Math.round(count / 1e6)}M`;
  if (count >= 1e3) return `${Math.round(count / 1e3)}K`;
  return `${count}`;
}

// Listing-grade stamp: locale date + hours:minutes. Seconds are noise in a
// column of file dates — and carrying them made MODIFIED the widest column in
// the table, which is backwards for the least important one. The full
// precision is still one hover away (the cells carry formatMtimeFull as their
// title) and one panel away (Preview's stat card uses it outright).
export function formatMtime(epochSeconds: number | null | undefined): string {
  if (!epochSeconds) return "";
  return new Date(epochSeconds * 1000).toLocaleString(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  });
}

// Full precision, seconds included — for tooltips and the stat panel.
export function formatMtimeFull(epochSeconds: number | null | undefined): string {
  if (!epochSeconds) return "";
  return new Date(epochSeconds * 1000).toLocaleString();
}

// "3d ago" style stamp; null when no time is known.
export function timeAgo(epochSeconds: number | null | undefined): string | null {
  if (!epochSeconds) return null;
  const s = Math.max(0, Date.now() / 1000 - epochSeconds);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(mo / 12)}y ago`;
}

// Compact, right-aligned relative-time stamp (status-popovers R5) — "now",
// "4m", "2h", "3d", no "ago" suffix: this sits in a notification row's meta
// line, a glance rather than a sentence, unlike `timeAgo` above (which reads
// fine standing alone in a sidebar but doubles the row's own width here).
// Takes epoch MILLISECONDS — every R5 caller already has one
// (`StoredNotification.updatedAt`, the seen store's `firstSeenAt`); a job's
// `finished_at` is server SECONDS, so that one caller multiplies by 1000
// first rather than this function growing a second unit convention.
export function compactAge(epochMs: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.floor((now - epochMs) / 1000));
  if (s < 60) return "now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${mo}mo`;
  return `${Math.floor(mo / 12)}y`;
}

// A Windows drive or UNC path is split on its backslashes too (canonFsPath);
// a POSIX path keeps a backslash as an ordinary filename character.
export function basename(fsPath: string): string {
  const parts = canonFsPath(fsPath).split("/").filter((s) => s.length > 0);
  return parts.length ? parts[parts.length - 1] : "/";
}

/** The half of a Hugging Face repo id that names the MODEL: `FLUX.2-klein-4B`
 *  out of `black-forest-labs/FLUX.2-klein-4B`.
 *
 *  Deliberately not `basename()` above, even though both split on "/" — that
 *  one is about filesystem paths and answers `"/"` for a root, which is not a
 *  meaningful model name. An id with no owner prefix (a local alias, a bare
 *  name) passes through untouched, and so does a trailing slash rather than
 *  becoming an empty label.
 *
 *  The owner is dropped for DISPLAY only, never from the value: two models with
 *  the same name under different owners are indistinguishable once shortened,
 *  so every call site keeps the full id in a `title` attribute. */
export function repoName(modelId: string): string {
  const parts = modelId.split("/").filter((s) => s.length > 0);
  return parts.length ? parts[parts.length - 1] : modelId;
}

// "a and b" for two, "a, b, and c" for three or more — the same Oxford-comma
// rule `supervisor.py`'s own `_join_names` uses for `ModelSlotConflict`'s
// message, so a model-slot conflict's contenders read the same way whether
// they're named by the server's own string or assembled here for a toast/
// row that wants its OWN wording around them.
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

export function dirname(fsPath: string): string {
  if (isDriveAbs(fsPath) || canonFsPath(fsPath) !== fsPath || isUncPath(fsPath)) {
    return parentFsPath(fsPath);
  }
  const idx = fsPath.replace(/\/+$/, "").lastIndexOf("/");
  if (idx <= 0) return idx === 0 ? "/" : "";
  return fsPath.slice(0, idx);
}

/** A release's date as people say it: "Mar 4", with the year only when it is
 *  not this year ("Mar 4, 2025"). Null for a missing or unreadable ISO date.
 *  The Marketplace's "release of <date>" wording (stage B) reads it. */
export function releaseDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}
