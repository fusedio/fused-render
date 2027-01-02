// THE APP-LEVEL ROWS of the explorer's menus — what a folder (or its entry
// page) offers because it is an APP: Open as App, Share…, Download app and App
// settings — plus the Embed row of "Open in ▸" on anything that is not an app.
//
// One export that matters: `useAppActionRows`, the hook. It owns the entry
// probe, the App Doctor's checks (for the dot) and the Share sheet's version
// logic, and returns the rows by role. It renders no menu of its own: the
// FOLDER LISTING and the FILE PREVIEW hand them to bar-menus' `entryMenu`
// with their own ops, so the same row is never spelled twice. A listing ROW
// that is an app folder (not the folder on screen) gets the same rows from
// the plain builders below (`appShareRows`, `appSettingsRow`). (The file is
// named after a thin `EntryActionsMenu` component that wrapped the hook once;
// every comment in the tree points here by name.)
//
// ONE ENTRY PROBE: /api/apps/entry says whether the page is its folder's app
// entry (the server's rule, never the filename); the app rows show together
// on its answer.
//
// The App Doctor's STATUS DOT rides the kebab trigger's corner while the menu
// is shut (OverflowMenu's `badge`) and repeats on App settings, the row that
// leads to the Doctor (owner, 2026-12-08: App Doctor, Community, MCP config,
// Set Current View as Preview and Open as project moved off the menu onto the
// app's page; App settings opens it).
import { canonFsPath } from "@platform/lib/path-url";
import { useEffect, useState, type ReactNode } from "react";
import { Cpu, Settings } from "lucide-react";
import { addCurrentApp, getAppEntry, type AppCheck } from "@platform/lib/api";
import { announceCurrentAppsChanged } from "@platform/lib/tasksChanged";
import { exportAppFileOnly, openShareApp } from "@platform/lib/share-app";
import { useAppShareOffered } from "@platform/lib/share-app-flag";
import { AppDoctorStatusDot } from "@platform/ui/AppDoctorStatusDot";
import {
  appDoctorChecks,
  peekAppDoctorChecks,
  useAppDoctorChecks,
  useCachedAppDoctorChecks,
} from "@platform/ui/useAppDoctorChecks";
import { appDeclaresModels, peekAppDeclaresModels, useAppDeclaresModels } from "@platform/ui/useAppDeclaresModels";
import { openInNewTab } from "@platform/lib/workspace-bridge";
import { embedUrlForFsPath } from "@platform/lib/router";
import { basename } from "@platform/lib/format";
import { useAppVersionLabel } from "@platform/lib/appVersionLabel";
import type { ResolvedSnapshot } from "@platform/lib/snapshot-param";
import { MenuIcons } from "@platform/ui/MenuIcons";
import type { MenuEntry, MenuItem } from "@platform/ui/ContextMenu";
import { appModelsUrl, appSettingsUrl } from "@apps/explorer/lib/bar-menus";

// lucide at MenuIcons' own weight (1.5 on a 24 grid, 16px), for the one row
// MenuIcons has no glyph for.
const LUCIDE = { size: 16, strokeWidth: 1.5, "aria-hidden": true } as const;

export interface EntryActionsMenuProps {
  // The app's ENTRY PAGE, or the page that might be one. Over a file preview
  // this is the previewed file and the hook asks the server whether it is
  // the entry; over a folder listing the caller has already asked (Listing's
  // `appEntryPath`) and passes the answer as `isEntry`, with `fsPath` the entry
  // page it found — or `<folder>/index.html` as a stand-in when there is none,
  // so the folder is still what `dir` resolves to.
  fsPath: string;
  // Skip the probe: the caller knows. Undefined means "ask /api/apps/entry".
  isEntry?: boolean;
  // The pane's own `_snapshot` resolution (`usePreviewSnapshot`, hoisted in the
  // parent so the picker and Download agree on what "the previewed version"
  // means) — export the snapshot's OWN extracted tree, never the live folder,
  // while one is previewed. Absent on a surface with no snapshot machinery.
  snapshotSha?: string | null;
  snapshotResolved?: ResolvedSnapshot | null;
  snapshotPending?: boolean;
  snapshotError?: boolean;
  // Opens this page under the chrome-free embed prefix in a new tab. The URL
  // (and its `_mode` stamp) is the caller's rule, so it builds it: "Open as
  // App", on an app only. Omitted, no row.
  onOpenEmbed?: () => void;
}

// What the hook hands back, by role (bar-menus' EntryMenuRows names):
//   openAs    "Open as App" — the entry page in the embed, an app only
//   share     Share… (flag on) and Download app — an app only
//   settings  App settings with the Doctor's dot — an app only
// `isEntry` is the probe's (or the caller's) answer, `badge` rides the kebab
// trigger while the menu is shut.
export interface AppActionRows {
  openAs: MenuEntry[];
  share: MenuEntry[];
  settings: MenuEntry[];
  isEntry: boolean;
  badge: ReactNode;
}

// "Open in New Tab"'s own door: a tab of the host in a workspace (§56 WS-51),
// else a browser tab (a native window in the desktop app).
function openTab(url: string): void {
  if (!openInNewTab(url)) window.open(url, "_blank", "noopener");
}

// App settings: open the folder's app page in a NEW TAB — on the Doctor tab
// when the Doctor has a warning or worse, else on Overview (bar-menus'
// appSettingsUrl). It also puts the folder on the sidebar's desk, as the
// "Open as project" row it replaces did (POST /api/current-apps/add, a no-op
// when the row is there already) — fire-and-forget, so the tab opens within
// the click's user gesture.
export function openAppSettings(dir: string, checks: AppCheck[] | null): void {
  openTab(appSettingsUrl(dir, checks));
  addCurrentApp(dir).then(announceCurrentAppsChanged, () => {
    /* the page still opened; the desk row shows up on the next task under it */
  });
}

// How long a click waits for a folder's checks nobody has read yet before it
// opens Overview anyway — short, so the tab still opens within the click's
// user activation (a window.open long after it is a popup a browser refuses).
const CHECKS_WAIT_MS = 800;

// The click: the checks the dot showed (the hook's, or the cache's for a
// listing row), else the passive read — joined if one is already in flight —
// for at most CHECKS_WAIT_MS.
function openAppSettingsFor(dir: string, known: AppCheck[] | null | undefined): void {
  const checks = known ?? peekAppDoctorChecks(dir);
  if (checks) {
    openAppSettings(dir, checks);
    return;
  }
  void Promise.race([
    appDoctorChecks(dir),
    new Promise<null>((r) => setTimeout(() => r(null), CHECKS_WAIT_MS)),
  ]).then((c) => openAppSettings(dir, c));
}

// A listing row's dot: the cache, and the passive read (no git fetch) asked
// the moment the menu shows it — so the dot says where App settings will land
// before the click, not only after the app was opened once.
function CachedDoctorDot({ dir }: { dir: string }) {
  useEffect(() => {
    void appDoctorChecks(dir);
  }, [dir]);
  return <AppDoctorStatusDot checks={useCachedAppDoctorChecks(dir)} />;
}

// The cache's dot with no read of its own: the hook's row, whose folder the
// hook already reads. A menu stores its rows, so a dot drawn from the hook's
// state would stay as it was when the menu opened.
function KnownDoctorDot({ dir }: { dir: string }) {
  return <AppDoctorStatusDot checks={useCachedAppDoctorChecks(dir)} />;
}

// THE APP SETTINGS ROW, the app menu's last. `trailing` is the Doctor's dot;
// a listing row's menu (no hook for that folder) omits it and gets the
// cache's dot (`CachedDoctorDot`).
export function appSettingsRow(args: {
  dir: string;
  name: string;
  checks?: AppCheck[] | null;
  trailing?: ReactNode;
}): MenuItem {
  return {
    label: "App settings",
    icon: <Settings {...LUCIDE} />,
    title: "Open " + args.name + "'s page — its Doctor, tasks, files and API",
    trailing: args.trailing ?? <CachedDoctorDot dir={args.dir} />,
    onClick: () => openAppSettingsFor(args.dir, args.checks),
  };
}

// AI models: the app page's Models tab, in a new tab like App settings. Only
// an app that declares models has the row (`declares` true); unknown (null) and
// false both omit it, so the menu never waits on the read.
export function appModelsRow(args: { dir: string; name: string; declares: boolean | null }): MenuItem[] {
  if (args.declares !== true) return [];
  return [
    {
      label: "AI models",
      icon: <Cpu {...LUCIDE} />,
      title: "Choose which AI models " + args.name + " uses",
      onClick: () => openTab(appModelsUrl(args.dir)),
    },
  ];
}

// Share… (the sheet: public link and `.fused` file, behind
// `app_sharing_enabled`) and Download app (the `.fused` straight to
// Downloads, always). Flag off, Download app alone.
export function appShareRows(args: {
  sharing: boolean;
  onShare: () => void;
  onDownload: () => void;
  disabled?: boolean;
  exporting?: boolean;
  shareTitle?: string;
  downloadTitle?: string;
}): MenuEntry[] {
  const rows: MenuEntry[] = [];
  if (args.sharing) {
    rows.push({
      label: "Share…",
      icon: MenuIcons.share,
      title: args.shareTitle,
      disabled: args.disabled,
      onClick: args.onShare,
    });
  }
  rows.push({
    label: args.exporting ? "Exporting…" : "Download app",
    icon: args.exporting ? <span className="mode-icon-spinner" /> : MenuIcons.download,
    title: args.downloadTitle,
    disabled: args.disabled || args.exporting,
    onClick: args.onDownload,
  });
  return rows;
}

// No hook here, so the cache answers: a folder never asked about starts its
// read now and shows the row from the next menu open on.
function declaresFromCache(dir: string): boolean | null {
  const known = peekAppDeclaresModels(dir);
  if (known === null) void appDeclaresModels(dir);
  return known;
}

// AN APP FOLDER'S OWN ROWS where no hook reads it — a listing row that is an
// app, and the sidebar rail's app icon: Open as App (its entry page in the
// embed; none without one), Share… / Download app of the live folder, and
// App settings with the cache's dot.
export function appMenuRows(args: {
  dir: string;
  name: string;
  entry: string | null;
  sharing: boolean;
}): { open: MenuEntry[]; share: MenuEntry[]; settings: MenuEntry[] } {
  const { dir, name, entry } = args;
  const app = { path: dir, name };
  return {
    open: entry
      ? [
          {
            label: "Open as App",
            icon: MenuIcons.open,
            onClick: () => void window.open(embedUrlForFsPath(canonFsPath(entry)), "_blank", "noopener"),
          },
        ]
      : [],
    share: appShareRows({
      sharing: args.sharing,
      onShare: () => openShareApp(app),
      onDownload: () => void exportAppFileOnly(app),
    }),
    settings: [appSettingsRow({ dir, name }), ...appModelsRow({ dir, name, declares: declaresFromCache(dir) })],
  };
}

export function useAppActionRows({
  fsPath,
  isEntry: isEntryKnown,
  snapshotSha = null,
  snapshotResolved = null,
  snapshotPending = false,
  snapshotError = false,
  onOpenEmbed,
}: EntryActionsMenuProps): AppActionRows {
  const dir = fsPath.slice(0, fsPath.lastIndexOf("/")) || "/";
  const name = basename(dir);
  const [isEntryProbed, setIsEntry] = useState(false);
  const isEntry = isEntryKnown ?? isEntryProbed;
  useEffect(() => {
    let alive = true;
    setIsEntry(false);
    if (isEntryKnown !== undefined) return; // the caller answered; nothing to ask
    getAppEntry(dir)
      .then((r) => {
        if (alive) setIsEntry(r.entry != null && canonFsPath(r.entry) === fsPath);
      })
      .catch(() => {
        /* indeterminate reads as "not an entry" — no rows for nothing */
      });
    return () => {
      alive = false;
    };
  }, [fsPath, dir, isEntryKnown]);
  // Fetched after first paint, never blocking it — see useAppDoctorChecks.
  const doctorChecks = useAppDoctorChecks(isEntry ? dir : null);
  const declaresModels = useAppDeclaresModels(isEntry ? dir : null);
  // Gated on `isEntry` like the doctor checks: only the app rows read it.
  const versionLabel = useAppVersionLabel(dir, isEntry ? snapshotSha : null);

  // Mirrors AppPage.tsx's `shareDisabled`: a click landing mid-resolve, before
  // `snapshotResolved.dir` exists, must not fall through to exporting the LIVE
  // folder while the pane still shows the version being resolved.
  const sharing = useAppShareOffered();
  const [exporting, setExporting] = useState(false);
  const shareDisabled = snapshotPending || snapshotError;
  const isLive = snapshotSha === null;
  // The snapshot's OWN extracted tree (`snap.dir`), never `snap.app_dir` (the
  // LIVE folder the sha resolved from) — exporting that would silently ship
  // the live app labelled as the picked commit. The filename carries the
  // version so a v7 export beside a live one in Downloads is never ambiguous.
  const live = { path: dir, name };
  const file = isLive ? live : { path: snapshotResolved ? snapshotResolved.dir : dir, name: `${name}-${versionLabel}` };
  const doDownload = async () => {
    if (shareDisabled || exporting) return;
    setExporting(true);
    try {
      await exportAppFileOnly(file);
    } finally {
      setExporting(false);
    }
  };
  const doShare = () => {
    if (shareDisabled) return;
    openShareApp(live, {
      file,
      // Live only — the shared canvas is named after the app's id and always
      // carries "the app", so a snapshot published under it would downgrade
      // every link out there. The sheet says so instead.
      link: isLive,
      versionLabel,
    });
  };

  const share: MenuEntry[] = isEntry
    ? appShareRows({
        sharing,
        onShare: doShare,
        onDownload: () => void doDownload(),
        disabled: shareDisabled,
        exporting,
        shareTitle: isLive
          ? "Share " + name + " — public link or .fused file"
          : "Share " + name + " as of " + versionLabel + " as a .fused file",
        downloadTitle: isLive
          ? "Save " + name + " to Downloads as a single .fused app file"
          : "Save " + name + " as of " + versionLabel + " to Downloads as a .fused file",
      })
    : [];

  const settings: MenuEntry[] = isEntry
    ? [
        appSettingsRow({ dir, name, trailing: <KnownDoctorDot dir={dir} /> }),
        ...appModelsRow({ dir, name, declares: declaresModels }),
      ]
    : [];

  const openAs: MenuEntry[] =
    isEntry && onOpenEmbed
      ? [
          {
            label: "Open as App",
            icon: MenuIcons.open,
            title: "Open " + name + " in a new tab, without the sidebar and toolbar",
            onClick: onOpenEmbed,
          },
        ]
      : [];

  return {
    openAs,
    share,
    settings,
    isEntry,
    badge: isEntry ? <AppDoctorStatusDot checks={doctorChecks} /> : undefined,
  };
}
