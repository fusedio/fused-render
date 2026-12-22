// The one-switch settings: Chats & tasks, Sharing & sync, Experimental flags.
//
// Most of them publish after the PUT as well as saving: the surface the switch
// governs is usually already on screen (the sidebar beside this page, a grid
// in a split, an open composer) and reads the flag from its own module cache,
// so without the publish it would keep showing the old answer until the next
// navigation. Each flag module's header says why its reader caches.
import { useCallback, useEffect, useState } from "react";
import {
  putAppSharingEnabled,
  putCanvasesEnabled,
  putBrowserLearnEnabled,
  putBrowserPillsEnabled,
  putBrowserListenEnabled,
  putBrowserListenVoicesEnabled,
  fetchListenVoices,
  forgetListenVoices,
  type ListenVoice,
  putBrowserLivePillsEnabled,
  putBrowserCallAnswersEnabled,
  putBrowserCallLookupModel,
  putBrowserCallLookupToolsEnabled,
  putBrowserCallWakeEnabled,
  putBrowserCallScreenEnabled,
  putBrowserCallNotesEnabled,
  putBrowserTabsEnabled,
  putGitAutoSyncEnabled,
  putLivePreviewsEnabled,
  putMonitorEnabled,
  putProjectQueueEnabled,
  putReaderEnabled,
  putTaskNotifyTerminalSessionsEnabled,
  putChatRecapEnabled,
  putAutoRetryBlocked,
  putTaskSummaryTitlesEnabled,
  putClaudeDefaultPermission,
  putClaudeStrictMcpEnabled,
  putContribRemixEnabled,
} from "@platform/lib/api";
import { publishContribFlags } from "@platform/lib/contrib-flags";
import { publishCanvasesEnabled } from "@apps/canvases/feature-flag";
import { publishAppSharingEnabled } from "@platform/lib/share-app-flag";
import { publishLivePreviewsEnabled } from "@platform/lib/live-previews-flag";
import { publishMonitorEnabled } from "@platform/lib/monitor-flag";
import {
  publishDefaultPermission,
  publishProjectQueueEnabled,
  publishChatRecapEnabled,
} from "@apps/claude/feature-flag";
import { publishTaskNotifyTerminalSessions } from "../task-notify-terminal-flag";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { navigateUrl } from "@platform/lib/router";
import { timeAgo } from "@platform/lib/format";
import { ArrowRight } from "lucide-react";
import { Button } from "@platform/shadcn/ui/button";
import {
  profilesNeedRestart,
  profilesOn,
  profilesState,
  refreshProfiles,
  restartForProfiles,
  runningChatsLine,
  shouldAskRestart,
  useBrowserProfilesWhile,
} from "@platform/lib/browser-profiles";
import { readTasksRows } from "@shell/tasksPulse";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@platform/shadcn/ui/alert-dialog";
import { openProfileDialog } from "../workspace/browser/ProfileDialogs";
import { PERMISSION_LABELS } from "@apps/claude/protocol/summaries";
import { PrefToggleRow, SettingRow, SettingSelect, usePrefWrite, type PrefControlProps } from "./SettingRow";

// ── Tasks ──────────────────────────────────────────────────────────────────

// The project queue: one task at a time per folder, everything else waits.
// Opt-in while in beta. Its own row rather than a box inside a chat setting:
// the switch also governs Run now, the scheduler's dispatch and the Tasks
// board's Queued lane. `=== true` because a server that predates the field
// has no queue.
export function ProjectQueueControl({ prefs, onChange }: PrefControlProps) {
  const enabled = prefs.queue?.enabled === true;
  return (
    <PrefToggleRow
      id="project-queue"
      checked={enabled}
      put={() => putProjectQueueEnabled(!enabled)}
      // The chat's send path reads this from a module cache otherwise only
      // refreshed by a mount; a composer already on screen would keep
      // admitting (or not) by the old answer until a navigation.
      after={(next) => publishProjectQueueEnabled(next.queue?.enabled === true)}
      onChange={onChange}
    />
  );
}

// The in-chat recap fold. Default on: one haiku call per recap.
export function ChatRecapControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="chat-recap"
      checked={prefs.chat_recap?.enabled !== false}
      put={putChatRecapEnabled}
      after={(next) => publishChatRecapEnabled(next.chat_recap?.enabled !== false)}
      onChange={onChange}
    />
  );
}

// Blocked tasks retry themselves (D1717). Default on. The server's job reads
// the switch on every pass and the next listing carries the rows' words, so
// no publish.
export function AutoRetryControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="auto-retry"
      checked={prefs.auto_retry?.enabled !== false}
      put={putAutoRetryBlocked}
      onChange={onChange}
    />
  );
}

// Stable AI titles for tasks, refreshed after each turn. The server names the
// row itself, so no publish: the next poll carries the new title.
export function TaskSummaryTitlesControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="task-summary-titles"
      checked={prefs.task_summary_titles?.enabled === true}
      put={putTaskSummaryTitlesEnabled}
      onChange={onChange}
    />
  );
}

// Lean Claude sessions: no user MCP servers / connectors in chat and tasks.
// OFF unless stored true, so `=== true` (an older server has no field).
export function ClaudeStrictMcpControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="claude-strict-mcp"
      checked={prefs.claude_strict_mcp?.enabled === true}
      put={putClaudeStrictMcpEnabled}
      onChange={onChange}
    />
  );
}

// The Approvals mode a new chat opens on. A select, not a switch; published so
// a composer already on screen (and the next send) reads the new default.
// "auto" when unset (an older server has no field).
const PERMISSION_CHOICES = ["plan", "prompt", "acceptEdits", "auto"] as const;
export function ClaudeDefaultPermissionControl({ prefs, onChange }: PrefControlProps) {
  const { busy, error, run } = usePrefWrite(onChange);
  const current = prefs.claude_default_permission ?? "auto";
  return (
    <SettingRow
      id="claude-default-permission"
      control={
        <SettingSelect
          id="claude-default-permission"
          value={PERMISSION_CHOICES.includes(current as (typeof PERMISSION_CHOICES)[number]) ? current : "auto"}
          options={PERMISSION_CHOICES.map((key) => ({ key, label: PERMISSION_LABELS[key] }))}
          disabled={busy}
          onChange={(v) =>
            void run(
              () => putClaudeDefaultPermission(v),
              (next) => publishDefaultPermission(next.claude_default_permission),
            )
          }
        />
      }
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </SettingRow>
  );
}

// A Finished notification is scoped to sessions started from fused-render's
// own Claude template; this opts a hand-started terminal session back in.
// `?? false`: a server that predates the switch sends nothing, which is off.
export function NotifyTerminalControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="notify-terminal"
      checked={prefs.task_notify?.terminal_sessions ?? false}
      put={putTaskNotifyTerminalSessionsEnabled}
      // Published so useTaskStatusNotify picks it up on its next tick.
      after={(next) => publishTaskNotifyTerminalSessions(next.task_notify?.terminal_sessions === true)}
      onChange={onChange}
    />
  );
}

// ── Sharing & sync ─────────────────────────────────────────────────────────

// Git auto-sync: default ON (`!== false` — an older server's silence is the
// default), an opt-OUT. Off is the Update card and the manual git flows only.
export function GitSyncControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow id="git-sync" checked={prefs.git?.auto_sync !== false} put={putGitAutoSyncEnabled} onChange={onChange} />
  );
}

// Public link (owner 2026-10-27): the Share sheet's Fused-account link card.
// The Share button is always there (share-app-flag.ts `useAppShareOffered`:
// the contribution loop is always on), the .fused file always. The GitHub
// install link rides on the loop — its own row is gone.
export function ShareSheetControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="share-sheet"
      checked={prefs.app_sharing.enabled}
      put={putAppSharingEnabled}
      after={(next) => publishAppSharingEnabled(next.app_sharing.enabled)}
      onChange={onChange}
    />
  );
}

// Live iframes in the /apps and explorer card thumbnails. OFF by default. The
// switch says it the positive way round now — on means live — where the old
// checkbox read "Hide live previews" and was checked when the pref was off.
export function LivePreviewsControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="live-previews"
      checked={prefs.live_previews?.enabled === true}
      put={putLivePreviewsEnabled}
      after={(next) => publishLivePreviewsEnabled(next.live_previews?.enabled === true)}
      onChange={onChange}
    />
  );
}

// ── Community (preview) ────────────────────────────────────────────────────
// Remix's switch. The contribution loop it rides on is always on since
// 2026-10-29 (its own switch — four phase switches until 2026-10-22 — is
// gone). Same publish-after-PUT as the rows above (contrib-flags.ts), so the
// cards and the share sheet already mounted follow.

export function ContribRemixControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="contrib-remix"
      checked={prefs.contrib?.remix === true}
      put={(next) => putContribRemixEnabled(next)}
      after={(next) => publishContribFlags(next.contrib)}
      onChange={onChange}
    />
  );
}

// ── Experimental flags ───────────────────────────────────────────────────────────────
// Each is off by default and this is the only place it turns on (Canvases:
// D427). Each one gates its ENTRY POINTS — a sidebar row, a status-bar chip, a
// file view — never the routes behind them.

// "Enable Fused Workbench" (Preferences > Integrations > Fused Workbench; owner, 2026-11-26):
// the old Canvases flag under a new name and page — turning Workbench on is
// turning Canvases on, so there is one switch and one pref.
//
// "Open canvases →" beside the switch while it is on (owner, 2026-12-15): turn
// it on and go straight to the catalog — the page the + tab's "+ Canvas"
// opens. Settings is a frame; a hop to /canvases closes it and runs in the
// window (settings-modal.ts).
export function CanvasesControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="canvases"
      checked={prefs.canvases.enabled}
      controlLead={
        prefs.canvases.enabled && (
          <button type="button" className="wb-open" onClick={() => void navigateUrl("/canvases")}>
            Open canvases
            <ArrowRight aria-hidden="true" />
          </button>
        )
      }
      put={putCanvasesEnabled}
      // The sidebar beside this page reads the flag from its own store; the
      // row and the Settings-menu entry appear (or go) with the switch.
      after={(next) => publishCanvasesEnabled(next.canvases.enabled)}
      onChange={onChange}
    />
  );
}

// BROWSER TABS (SPEC §58, D1578): the shell reads it from /api/config once,
// before its first render — so a saved change reloads the TOP window (this
// page is itself a tab inside it).
export function BrowserTabsControl({ prefs, onChange }: PrefControlProps) {
  // BROWSER PROFILES (D1741, BT-15): the second door to Manage profiles,
  // while the tabs are on and this server has profiles. Read only while the
  // switch is on: off, Settings never asks the server about profiles.
  const on = prefs.browser_tabs?.enabled === true;
  const profiles = useBrowserProfilesWhile(on);
  // Switched on after this run's engine started without profiles (D1749):
  // ask to restart at once; "Later" reloads into tabs without profiles.
  const [ask, setAsk] = useState<string | null>(null);
  const reloadTop = () => {
    try {
      (window.top ?? window).location.reload();
    } catch {
      window.location.reload();
    }
  };
  const restartNeeded = !!profiles && profilesNeedRestart(profiles);
  return (
    <>
      <PrefToggleRow
        id="browser-tabs"
        checked={on}
        // Turned on after this run's engine started: profiles wait for the
        // next start (the one-time sign-in copy runs before the engine, D1741).
        status={restartNeeded ? "Restart the app to use profiles." : undefined}
        controlLead={
          restartNeeded ? (
            <Button variant="outline" size="sm" onClick={() => restartForProfiles()}>
              Restart now
            </Button>
          ) : (
            profiles &&
            profilesOn(profiles) && (
              <Button variant="outline" size="sm" onClick={() => openProfileDialog({ kind: "manage" })}>
                Profiles
              </Button>
            )
          )
        }
        put={putBrowserTabsEnabled}
        after={async (next) => {
          const now = next.browser_tabs?.enabled === true;
          if (now && !on) {
            await refreshProfiles().catch(() => {});
            if (shouldAskRestart(on, now, profilesState())) {
              const running = readTasksRows().filter((r) => r.status === "in_progress").length;
              setAsk("Profiles and sign-ins start working after a restart. Your tabs and chats come back as they were." + runningChatsLine(running));
              return;
            }
          }
          reloadTop();
        }}
        onChange={onChange}
      />
      <AlertDialog open={ask !== null} onOpenChange={(o) => { if (!o && ask !== null) { setAsk(null); reloadTop(); } }}>
        <AlertDialogContent data-browser-restart="1">
          <AlertDialogHeader>
            <AlertDialogTitle>Restart to finish turning on Browser tabs?</AlertDialogTitle>
            <AlertDialogDescription>{ask}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Later</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                setAsk(null);
                restartForProfiles();
              }}
            >
              Restart now
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** "Learn from my browsing" (D1747): on unless switched off. */
export function BrowserLearnControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="browser-learn" checked={prefs.browser_learn?.enabled !== false} put={putBrowserLearnEnabled} onChange={onChange} />;
}

/** "Suggestion pills" (D1780): on unless switched off. */
export function BrowserPillsControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="browser-pills" checked={prefs.browser_pills?.enabled !== false} put={putBrowserPillsEnabled} onChange={onChange} />;
}

/** "Listen to calls in browser tabs" (D1781): off unless switched on. */
export function BrowserListenControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="browser-listen" checked={prefs.browser_listen?.enabled === true} put={putBrowserListenEnabled} onChange={onChange} />;
}

/** "Remember voices across calls" (D1799, BT-33): off unless switched on.
 *  "Forget all voices" beside the switch, on or off (deleting reads
 *  nothing); while on, the people remembered, each with its Forget. Names
 *  and times only: a signature never reaches the page. */
export function BrowserListenVoicesControl({ prefs, onChange }: PrefControlProps) {
  const on = prefs.browser_listen_voices?.enabled === true;
  const [voices, setVoices] = useState<ListenVoice[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => {
    fetchListenVoices().then(
      (r) => setVoices(r.voices),
      () => setVoices([]),
    );
  }, []);
  useEffect(() => {
    if (on) load();
    else setVoices([]);
  }, [on, load]);
  const forget = (one?: { profile: string; name: string }) => {
    setBusy(true);
    setNote(null);
    forgetListenVoices(one)
      .then(
        () => {
          if (!one) setNote("Every remembered voice is forgotten.");
          if (on) load();
        },
        () => setNote("The voices could not be forgotten. Try again."),
      )
      .finally(() => setBusy(false));
  };
  const profiles = new Set(voices.map((v) => v.profile)).size;
  return (
    <PrefToggleRow
      id="browser-listen-voices"
      checked={on}
      put={putBrowserListenVoicesEnabled}
      onChange={onChange}
      status={note ?? undefined}
      controlLead={
        <Button variant="outline" size="sm" disabled={busy} onClick={() => forget()}>
          Forget all voices
        </Button>
      }
    >
      {on &&
        voices.map((v) => (
          <div className="settings-subrow" key={`${v.profile}\n${v.name}`}>
            <span className="settings-subrow-main">
              <b>{v.name}</b> · heard {timeAgo(v.last) ?? "before"}
              {profiles > 1 ? ` · ${v.profile_name}` : ""}
            </span>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => forget({ profile: v.profile, name: v.name })}>
              Forget
            </Button>
          </div>
        ))}
    </PrefToggleRow>
  );
}

/** "Suggestions from calls" (D1782): on unless switched off. */
export function BrowserLivePillsControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="browser-live-pills" checked={prefs.browser_live_pills?.enabled !== false} put={putBrowserLivePillsEnabled} onChange={onChange} />;
}

/** "Answer questions on calls" (D1791): on unless switched off. */
export function BrowserCallAnswersControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="browser-call-answers" checked={prefs.browser_call_answers?.enabled !== false} put={putBrowserCallAnswersEnabled} onChange={onChange} />;
}

/** "Call lookups use" (D1798): Fast (Haiku) or Smarter (Sonnet, the default). */
export function BrowserCallLookupModelControl({ prefs, onChange }: PrefControlProps) {
  const { busy, error, run } = usePrefWrite(onChange);
  return (
    <SettingRow
      id="browser-call-lookup-model"
      control={
        <SettingSelect
          id="browser-call-lookup-model"
          value={prefs.browser_call_lookup?.model === "fast" ? "fast" : "smarter"}
          options={[
            { key: "fast", label: "Fast (Haiku)" },
            { key: "smarter", label: "Smarter (Sonnet)" },
          ]}
          disabled={busy}
          onChange={(v) => void run(() => putBrowserCallLookupModel(v === "fast" ? "fast" : "smarter"))}
        />
      }
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </SettingRow>
  );
}

/** "Let call lookups use my connected tools" (D1798): on unless switched off. */
export function BrowserCallLookupToolsControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="browser-call-lookup-tools" checked={prefs.browser_call_lookup?.tools !== false} put={putBrowserCallLookupToolsEnabled} onChange={onChange} />;
}

/** "Answer when I say 'Claude, …' on a call" (D1798): on unless switched off. */
export function BrowserCallWakeControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="browser-call-wake" checked={prefs.browser_call_lookup?.wake !== false} put={putBrowserCallWakeEnabled} onChange={onChange} />;
}

/** "Look at what's shared on calls" (D1798): on unless switched off. */
export function BrowserCallScreenControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="browser-call-screen" checked={prefs.browser_call_lookup?.screen !== false} put={putBrowserCallScreenEnabled} onChange={onChange} />;
}

/** "Meeting notes after calls" (D1792): on unless switched off. */
export function BrowserCallNotesControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="browser-call-notes" checked={prefs.browser_call_notes?.enabled !== false} put={putBrowserCallNotesEnabled} onChange={onChange} />;
}

export function MonitorControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="monitor"
      checked={prefs.monitor?.enabled === true}
      put={putMonitorEnabled}
      after={(next) => publishMonitorEnabled(next.monitor?.enabled === true)}
      onChange={onChange}
    />
  );
}

// Reader: the reader template's condition.py gate consults only this.
export function ReaderControl({ prefs, onChange }: PrefControlProps) {
  return <PrefToggleRow id="reader" checked={prefs.reader.enabled} put={putReaderEnabled} onChange={onChange} />;
}
