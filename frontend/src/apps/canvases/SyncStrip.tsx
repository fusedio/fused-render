// The canvas workspace's sync strip: one line under the title bar, coloured
// by the worst of the four sync legs (sync-state.ts), with the server_to_disk
// leg's Pull button inside it. Clicking it opens the log drawer.
//
// Also `SyncFramePoster`: the render-nothing component that posts the merged
// state to the workbench frame (`fused-embed-sync-state`). Both own their own
// clock tick so the ageing embed_to_disk leg and "Published 12 s ago" never
// re-render the whole workspace (and its two iframes' parents) every second.
import { ArrowLeftIcon } from "lucide-react";
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { FIXED_WORKBENCH_ENVS, envInfo, type WorkbenchEnv } from "./api";
import { EnvChip, useWorkbenchEnvs } from "./EnvChip";
import { CanvasBookmarkStar } from "./CanvasBookmarkStar";
import {
  LEG_LABEL,
  legVerdicts,
  mergeEmbedLeg,
  ownedText,
  pullChangesNothing,
  serverChangesText,
  stripText,
  type EmbedFailure,
  type MergedSyncState,
  type RelayEntry,
  type SyncLevel,
  type SyncOwner,
  type SyncState,
} from "./sync-state";

/** Re-render every `ms` while `ms` is non-null; returns Date.now(). */
function useNow(ms: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (ms === null) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return ms === null ? Date.now() : now;
}

/** How often the merged state needs re-deriving: fast while a snapshot is
 *  in flight (its age crosses the 100 ms budget), once a second while the
 *  strip shows "Published N s ago", otherwise never. */
function tickFor(queue: readonly RelayEntry[], server: SyncState | null, ageText: boolean): number | null {
  if (queue.length > 0) return 100;
  if (ageText && server?.legs.disk_to_server.last_push_at != null) return 1000;
  return null;
}

const LEVEL_STYLE: Record<SyncLevel, { border: string; bg: string; dot: string }> = {
  ok: { border: "rgba(46,160,90,0.30)", bg: "rgba(46,160,90,0.06)", dot: "rgb(46,160,90)" },
  warn: { border: "rgba(200,140,30,0.4)", bg: "rgba(200,140,30,0.10)", dot: "rgb(200,140,30)" },
  error: { border: "rgba(220,60,60,0.35)", bg: "rgba(220,60,60,0.08)", dot: "rgb(220,60,60)" },
};

/** The strip's level dot. */
export function Dot({ level, size = 8 }: { level: SyncLevel; size?: number }) {
  return (
    <span
      aria-hidden
      style={{
        display: "inline-block",
        flex: "none",
        width: size,
        height: size,
        borderRadius: "50%",
        background: LEVEL_STYLE[level].dot,
      }}
    />
  );
}

export interface PullControl {
  busy: boolean;
  disabled: boolean;
  error: string | null;
  onPull: () => void;
}

export interface PublishControl {
  busy: boolean;
  error: string | null;
  onPublish: () => void;
}

export function SyncStrip({
  env,
  name,
  server,
  queue,
  failure,
  owned,
  live,
  pull,
  publish = null,
  open,
  onToggle,
  onBack,
  workbenchUrl,
  explorerLink = null,
  pushErrors = null,
}: {
  /** The canvas's environment, shown as a chip beside the way back: with a
   *  prod and an unstable canvas open at once, the strip is the one place on
   *  the page that says which this is. */
  env: WorkbenchEnv;
  name: string;
  server: SyncState | null;
  queue: readonly RelayEntry[];
  failure: EmbedFailure | null;
  /** Another process owns the clone (sync/start 409 `owned`). */
  owned: SyncOwner | null;
  /** The events socket is up (else the page is polling). */
  live: boolean;
  pull: PullControl;
  /** "Publish now", shown while the publish waits on a Claude session's turn
   *  (`waiting_on_session`). Null: never shown. */
  publish?: PublishControl | null;
  open: boolean;
  onToggle: () => void;
  /** Back to the canvases listing, on this canvas's environment
   *  (/canvases?env=<env>). The strip is the page's only top chrome, so the
   *  way out lives at its left end. */
  onBack: () => void;
  /** The hosted workbench editor for this canvas (no embed flags); null
   *  until the base URL and handle are known. Shown as "Open in workbench"
   *  while every leg is green. */
  workbenchUrl: string | null;
  /** The canvas's folder on this machine, in the explorer (router
   *  `spaLinkProps`): an anchor, so a plain click hops in place and
   *  Cmd/middle-click opens a tab. Null until the folder is known. Shown
   *  whatever the sync state — the folder is there either way. */
  explorerLink?: { href: string; onClick: (e: ReactMouseEvent<HTMLAnchorElement>) => void } | null;
  /** A failed push's errors, as a count pill at the strip's right: click
   *  folds the detail panel (reason, Fix with Claude, the CLI's lines) open
   *  and shut under the strip. Null while the push leg is not in error. */
  pushErrors?: { count: number; open: boolean; onToggle: () => void } | null;
}) {
  const now = useNow(tickFor(queue, server, true));
  useWorkbenchEnvs(!FIXED_WORKBENCH_ENVS.includes(env));
  const envName = envInfo(env);
  const merged: MergedSyncState = mergeEmbedLeg(server, name, queue, failure, now);
  const level: SyncLevel = owned ? "error" : merged.worst.level;
  const text = owned ? ownedText(owned) : server ? stripText(merged, now) : "Connecting…";
  const style = LEVEL_STYLE[level];
  const s2d = merged.legs.server_to_disk;
  const pulling = pull.busy || s2d.state === "pulling";
  const pullFailed = s2d.state === "error" && s2d.changed.length > 0;
  const nothingChanges = pullChangesNothing(s2d);
  const pushState = merged.legs.disk_to_server.state;
  const inFlight =
    pushState === "pending" || pushState === "pushing" || s2d.state === "pulling" || queue.length > 0;
  const showPull = s2d.state === "stale" || s2d.state === "pulling" || pullFailed || pull.busy;
  const d2s = merged.legs.disk_to_server;
  const showPublish =
    !!publish && (publish.busy || (d2s.state === "pending" && d2s.waiting_on_session === true));
  // This page's own pull error first (it is the click the user just made),
  // else the server's reason for the failed pull leg.
  const pullErrorText = pulling
    ? null
    : (pull.error ?? (pullFailed ? (s2d.reason ?? "Pull failed") : null));
  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={open}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle();
        }
      }}
      title={open ? "Hide the sync log" : "Show the sync log"}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        minWidth: 0,
        padding: "4px 12px",
        // Fixed, so the strip does not jump when Pull / Open in workbench
        // come and go — at a tab page's own bar height (owner, 2026-12-09:
        // "increase height to match"): the explorer's path bar and the side
        // panel's row 2 beside it end on the same line (`--topbar-h`).
        height: 48,
        flex: "none",
        boxSizing: "border-box",
        borderBottom: `1px solid ${style.border}`,
        background: style.bg,
        fontSize: 12,
        cursor: "pointer",
        userSelect: "none",
      }}
    >
      <button
        type="button"
        style={{
          display: "inline-flex",
          alignItems: "center",
          flex: "none",
          padding: 0,
          margin: 0,
          border: "none",
          background: "none",
          color: "inherit",
          cursor: "pointer",
          opacity: 0.7,
        }}
        aria-label="Back to canvases"
        title="Back to canvases"
        onClick={(e) => {
          e.stopPropagation();
          onBack();
        }}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <ArrowLeftIcon size={14} />
      </button>
      {/* A named deployment wears its coloured chip too: two deployments'
          same-named canvases must never look like one. */}
      <span
        className="canvases-env-chip"
        title={`${name} syncs with ${envName.label}${envName.host ? ` (${envName.host})` : ""}`}
        style={envName.hue !== null ? { display: "inline-flex", alignItems: "center", gap: 5, paddingLeft: 3 } : undefined}
      >
        {envName.hue !== null && <EnvChip env={env} />}
        {envName.tag}
      </span>
      <Dot level={level} />
      <span
        style={{
          flex: "1 1 auto",
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          fontWeight: level === "ok" ? 400 : 600,
        }}
        title={text}
      >
        {text}
      </span>
      {!owned && server && showPull && (
        // The server_to_disk segment: what changed, and the user's Pull —
        // for as long as the server-changed flag is up: stale, mid-pull
        // ("Pulling…", disabled) and after a FAILED pull (the push stays
        // held until a pull lands, so the button must stay).
        <span
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          // `none`: the status text is the strip's only shrinking item — a
          // shrinkable wrapper lost width in proportion to its basis and
          // the Pull button read "P" beside the errors pill.
          style={{ display: "flex", alignItems: "center", gap: 8, flex: "none", cursor: "default" }}
          title={
            serverChangesText(s2d) +
            ". Held while Claude works in this folder and merged when its turn ends; Pull merges " +
            "them now, with your local edits kept where it can; anything it has to overwrite is " +
            "kept in the canvas trash."
          }
        >
          {nothingChanges && !pullErrorText && (
            <span style={{ opacity: 0.7, whiteSpace: "nowrap" }} title="Every file the server changed is already what this folder holds">
              Nothing will change
            </span>
          )}
          {pullErrorText && (
            <span
              style={{
                color: "rgb(200,60,60)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: 240,
              }}
              title={pullErrorText}
            >
              {pullErrorText}
            </span>
          )}
          <button
            className="btn btn-primary"
            style={{ padding: "1px 10px", fontSize: 12 }}
            disabled={pull.disabled || pulling}
            onClick={() => pull.onPull()}
            title="Bring the server's changes into this canvas; anything it overwrites is kept in the canvas trash"
          >
            {pulling ? "Pulling…" : "Pull"}
          </button>
        </span>
      )}
      {!owned && server && showPublish && publish && (
        // The publish waits on a Claude session's turn (another session's
        // half-done change set, or this folder's own live run): the user
        // may publish anyway, unfinished changes included.
        <span
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          style={{ display: "flex", alignItems: "center", gap: 8, flex: "none", cursor: "default" }}
        >
          {publish.error && !publish.busy && (
            <span
              style={{
                color: "rgb(200,60,60)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: 240,
              }}
              title={publish.error}
            >
              {publish.error}
            </span>
          )}
          <button
            type="button"
            className="btn"
            style={{ padding: "1px 10px", fontSize: 12 }}
            disabled={publish.busy}
            onClick={() => publish.onPublish()}
            title="Publish this folder now, including changes a Claude session has not finished yet"
          >
            {publish.busy ? "Publishing…" : "Publish now"}
          </button>
        </span>
      )}
      {explorerLink && (
        <a
          href={explorerLink.href}
          className="btn"
          style={{ padding: "1px 10px", fontSize: 12, flex: "none", textDecoration: "none" }}
          onClick={(e) => {
            e.stopPropagation();
            explorerLink.onClick(e);
          }}
          onKeyDown={(e) => e.stopPropagation()}
          title="Open this canvas's folder in the explorer"
        >
          Open in Explorer
        </a>
      )}
      {!owned && server && level === "ok" && !inFlight && workbenchUrl && (
        // All green and nothing moving: the canvas on the server is what
        // this folder holds, so the hosted editor is worth a look. A plain
        // link in a new tab. (A pending/pushing push is "ok" to worstLeg but
        // reads "Publishing…", so it is held out here.)
        <a
          href={workbenchUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="btn"
          style={{ padding: "1px 10px", fontSize: 12, flex: "none", textDecoration: "none" }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          title="Open this canvas in the Fused workbench, in a new tab"
        >
          Open in workbench
        </a>
      )}
      {pushErrors && (
        <button
          type="button"
          className="btn"
          aria-expanded={pushErrors.open}
          aria-label={`Push failed: ${pushErrors.count} ${pushErrors.count === 1 ? "error" : "errors"}`}
          style={{
            padding: "1px 8px",
            fontSize: 12,
            flex: "none",
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            color: "rgb(220,60,60)",
            borderColor: "rgba(220,60,60,0.45)",
          }}
          onClick={(e) => {
            e.stopPropagation();
            pushErrors.onToggle();
          }}
          onKeyDown={(e) => e.stopPropagation()}
          title={pushErrors.open ? "Hide the push errors" : "Show the push errors"}
        >
          {pushErrors.count} {pushErrors.count === 1 ? "error" : "errors"}
          <span aria-hidden style={{ fontSize: 9, opacity: 0.8 }}>{pushErrors.open ? "▲" : "▼"}</span>
        </button>
      )}
      {/* The canvas's bookmark star, where the four leg dots stood (they
          sit beside the Sync log's title now, `SyncLegDots`). */}
      <CanvasBookmarkStar env={env} name={name} />
      {!live && server && (
        <span style={{ flex: "none", color: "var(--fg-muted)" }} title="Polling every 2 s">
          · polling
        </span>
      )}
    </div>
  );
}

/** The four legs, local first, as bare dots (each names itself in its
 *  tooltip; the drawer's legend line spells out the order). Drawn beside the
 *  Sync log's title (SyncDrawer `legDots`); the strip's right end is the
 *  canvas's bookmark star. Its own clock, as the strip's: the ageing
 *  embed_to_disk leg re-renders the dots, not the drawer. */
export function SyncLegDots({
  name,
  server,
  queue,
  failure,
}: {
  name: string;
  server: SyncState;
  queue: readonly RelayEntry[];
  failure: EmbedFailure | null;
}) {
  const now = useNow(tickFor(queue, server, false));
  const merged = mergeEmbedLeg(server, name, queue, failure, now);
  return (
    <span style={{ display: "flex", alignItems: "center", gap: 6, flex: "none" }}>
      {legVerdicts(merged).map((v) => (
        <span
          key={v.leg}
          title={`${LEG_LABEL[v.leg]}: ${merged.legs[v.leg].state}${v.reason ? ` — ${v.reason}` : ""}`}
          style={{ display: "inline-flex" }}
        >
          <Dot level={v.level} size={6} />
        </span>
      ))}
    </span>
  );
}

/** Posts `{ type: "fused-embed-sync-state", state }` to the frame whenever
 *  the merged state changes, at most every 100 ms (trailing edge: the last
 *  state always lands), and re-posts an unchanged one at least every 10 s
 *  (heartbeat). `repost` forces a post (the frame just loaded or
 *  re-hydrated and has nothing). Renders nothing. */
export function SyncFramePoster({
  name,
  server,
  queue,
  failure,
  repost,
  post,
}: {
  name: string;
  server: SyncState | null;
  queue: readonly RelayEntry[];
  failure: EmbedFailure | null;
  repost: number;
  post: (state: MergedSyncState) => void;
}) {
  const now = useNow(tickFor(queue, server, false));
  const merged = mergeEmbedLeg(server, name, queue, failure, now);
  const json = JSON.stringify(merged);
  const lastJsonRef = useRef<string | null>(null);
  const lastRepostRef = useRef(repost);
  const lastAtRef = useRef(0);
  const pendingRef = useRef<MergedSyncState | null>(null);
  const timerRef = useRef<number | null>(null);
  const postRef = useRef(post);
  postRef.current = post;

  useEffect(() => {
    const forced = lastRepostRef.current !== repost;
    lastRepostRef.current = repost;
    if (!server) return; // nothing true to say yet
    if (!forced && json === lastJsonRef.current) return;
    lastJsonRef.current = json;
    pendingRef.current = merged;
    const flush = () => {
      timerRef.current = null;
      const m = pendingRef.current;
      pendingRef.current = null;
      if (!m) return;
      lastAtRef.current = Date.now();
      postRef.current(m);
    };
    const wait = 100 - (Date.now() - lastAtRef.current);
    if (wait <= 0 || forced) {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      flush();
    } else if (timerRef.current === null) {
      timerRef.current = window.setTimeout(flush, wait);
    }
    // `merged` is derived from `json`'s inputs; keyed on the string.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [json, repost, server]);

  // HEARTBEAT: the frame drops a host state older than 30 s (so a dead host
  // cannot pin its chip red), so an unchanged state — a steady "held" or
  // "error" — is re-posted every FRAME_HEARTBEAT_MS. The frame skips
  // identical states, so a repeat costs it nothing.
  const latestRef = useRef<MergedSyncState | null>(null);
  latestRef.current = server ? merged : null;
  useEffect(() => {
    const id = window.setInterval(() => {
      const m = latestRef.current;
      if (!m || Date.now() - lastAtRef.current < FRAME_HEARTBEAT_MS) return;
      lastAtRef.current = Date.now();
      postRef.current(m);
    }, FRAME_HEARTBEAT_MS / 2);
    return () => {
      window.clearInterval(id);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);
  return null;
}

/** Re-post an unchanged state at least this often (the frame's staleness
 *  cutoff is 30 s; this stays well inside it). */
const FRAME_HEARTBEAT_MS = 10_000;
