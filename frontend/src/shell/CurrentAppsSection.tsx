// The DESK — the apps and canvases on the user's desk, read from a STORE of
// their own (`GET /api/current-apps`, fused_render/current_apps.py): every
// kind of app, workspace or linked, and the canvas clones (a row's `canvas`
// stamp). Read here for the sidebar rail's Recent (GlobalSidebar) and the
// workspace host's + menu (shell/workspace/newtab-rows), with the verbs they
// share: a Recent icon's right-click menu, a canvas's door, and the New-app composer.
//
// The ORDER is the server's: `apps` arrives BY RECENCY — newest task activity
// under each folder first, a row with no tasks by when it was added — and is
// handed on as it arrives (current-apps-lib.ts, current_apps.py `list_apps`).
// Nothing here numbers, sorts, drags or remembers an order of its own (owner,
// 2026-10-23: "only by recency, no user order, no dragging").
import React, { useEffect, useRef, useState } from "react";
import {
  archiveCurrentAppTasks,
  getCurrentApps,
  readCurrentAppTasks,
  removeCurrentApp,
  type CurrentAppEntry,
} from "@platform/lib/api";
import ContextMenu from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { notify } from "@platform/lib/notifications";
import { fsPathFromLocation, navigateUrl, urlForFsPath } from "@platform/lib/router";
import { openShareBot } from "@platform/lib/share-bot";
import { useAppShareOffered } from "@platform/lib/share-app-flag";
import { Modal } from "@platform/ui/modal/Modal";
import { HeroComposer } from "@apps/builder/HomeHero";
import { pokeTasks } from "@shell/tasksPulse";
import { announceCurrentAppsChanged, CURRENT_APPS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import {
  DESK_MEMO_KEY,
  currentApps,
  deskMemoText,
  parseDeskMemo,
  type CurrentApp,
} from "@shell/current-apps-lib";
import {
  canvasPagePath,
  isEnvSlug,
  lastKnownEnvs,
  type WorkbenchEnv,
} from "@apps/canvases/api";
import { RenameCanvasDialog } from "@apps/canvases/RenameCanvasDialog";
import { appMenuRows } from "@apps/explorer/EntryActionsMenu";
import { PromptDialog } from "@apps/explorer/FsDialogs";
import { revealRow, type EntryMenuRows } from "@apps/explorer/lib/bar-menus";
import { canvasMenuRows } from "@apps/explorer/lib/canvas-rows";
import { shareBotRow } from "@apps/explorer/lib/share-bot-row";
import { friendlyFsError } from "@apps/explorer/lib/fs-actions";
import { duplicateApp, renameFolder, revealInFinder } from "@apps/explorer/lib/app-folder-actions";
import { railRowMenu } from "@shell/rail-menu-lib";

// A cross-window nudge, not a store: set to the stamp after POST
// /api/current-apps/open lands, so the other windows refetch the
// desk (the server row is the truth; this only says "look again").
export const DESK_CHANGED_KEY = "fused-render:current-apps-changed";

// The last table this document fetched, kept at module level so the rail does
// not blink empty on a remount while the fetch round-trips. Before the first
// answer of this document it is the last table this ORIGIN was answered
// (current-apps-lib "the first paint's memo"), so a reload paints the desk in
// its place at once instead of inserting it ~600 ms later.
function readDeskMemo(): CurrentAppEntry[] {
  try {
    return parseDeskMemo(localStorage.getItem(DESK_MEMO_KEY));
  } catch {
    return []; // no storage (a blocked origin, a test runtime): no first guess
  }
}
let knownApps: CurrentAppEntry[] = readDeskMemo();
/** The memo text last written from here: an unchanged table (the common
 *  refetch) writes nothing, so no other document gets a `storage` event for it. */
let memoWritten: string | null = null;

/** A server answer: the rows from now on, and the next load's first guess. */
function rememberDesk(apps: CurrentAppEntry[]): void {
  knownApps = apps;
  const text = deskMemoText(apps);
  if (text === memoWritten) return;
  memoWritten = text;
  try {
    localStorage.setItem(DESK_MEMO_KEY, text);
  } catch {
    /* no store: the next load paints as a first visit does */
  }
}

/** Tell the OTHER windows the desk changed — `storage` fires only in other
 *  documents, and their readers refetch on it. The value is a stamp so two
 *  changes in one second still differ. */
export function announceDeskChanged(stamp: number): void {
  try {
    localStorage.setItem(DESK_CHANGED_KEY, String(stamp));
  } catch {
    /* no store: this window is up to date, the others catch up on their own */
  }
}

/** The desk's table, fetched on mount and again whenever `refreshEpoch`
 *  changes. Errors keep the last answer: a failed read is not an empty desk.
 *  `enabled` false skips the fetch. */
function useCurrentApps(refreshEpoch: number, enabled = true): CurrentAppEntry[] {
  const [apps, setApps] = useState<CurrentAppEntry[]>(knownApps);
  // Every table this hook shows is SEQUENCED: a read applies only if nothing
  // newer was issued while it was in flight. Without this a slow fetch started
  // before an open could land after the open's answer and put the pre-stamp
  // row back on screen (Bugbot, 2026-09-07). Latest issued wins; a stale
  // answer is dropped, not merged.
  const seq = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const mine = ++seq.current;
    getCurrentApps().then(
      (r) => {
        if (mine !== seq.current) return;
        rememberDesk(r.apps ?? []);
        setApps(knownApps);
      },
      () => {},
    );
  }, [refreshEpoch, enabled]);
  return apps;
}

/** The desk in the server's order — for the rail's Recent icons and the +
 *  menu's rows. Fetches only while `enabled`, on mount and on the add/open
 *  nudges (this window's event, another window's `storage`); no
 *  running/queued/unread state (the readers draw icons and names only). The
 *  order is the server's array as fetched (by recency); the rail splits it on
 *  `canvas` (sidebar-rail-lib railRecents). */
export function useDeskAppsOrdered(enabled: boolean, nonce = 0): CurrentApp[] {
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  // `nonce`: a caller's own "look again" (the strip's + menu, each time it
  // opens).
  const entries = useCurrentApps(refreshEpoch + nonce, enabled);
  useEffect(() => {
    if (!enabled) return;
    const refetch = () => setRefreshEpoch((n) => n + 1);
    const onStorage = (e: StorageEvent) => {
      if (e.key === DESK_CHANGED_KEY) refetch();
    };
    window.addEventListener(CURRENT_APPS_CHANGED_EVENT, refetch);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CURRENT_APPS_CHANGED_EVENT, refetch);
      window.removeEventListener("storage", onStorage);
    };
  }, [enabled]);
  if (!enabled) return [];
  return currentApps(entries);
}

/** A RECENT ICON'S RIGHT-CLICK MENU on the sidebar rail (GlobalSidebar): the
 *  explorer's menu for the app or canvas plus the rail's own group
 *  (rail-menu-lib `railRowMenu`), and the dialog its Rename opens — the
 *  canvas's own (server + clone together, owner 2026-11-13), or the
 *  explorer's prompt for an app's folder. No Delete: hiding is the rail's
 *  gesture; a canvas is the workbench's to delete. */
export function RailRowMenu({
  x,
  y,
  app,
  home,
  bots,
  onClose,
}: {
  x: number;
  y: number;
  app: CurrentApp;
  home: string | undefined;
  bots: boolean;
  onClose: () => void;
}) {
  const [renaming, setRenaming] = useState<{ env: WorkbenchEnv; name: string } | "app" | null>(null);
  const [menuUp, setMenuUp] = useState(true);
  // Set by Rename's pick.
  const renamingRef = useRef(false);
  const sharing = useAppShareOffered();
  const dir = app.path;
  const startRename = (r: { env: WorkbenchEnv; name: string } | "app") => {
    renamingRef.current = true;
    setRenaming(r);
  };
  const folder: EntryMenuRows = {
    reveal: revealRow(() => revealInFinder(dir, true)),
    bot: shareBotRow({
      botsAvailable: bots,
      isDir: true,
      onClick: () => openShareBot({ path: dir, name: app.name, isDir: true }),
    }),
  };
  const rows: EntryMenuRows = app.canvas
    ? { ...canvasMenuRows(dir, home), ...folder }
    : {
        ...appMenuRows({ dir, name: app.name, entry: app.entry, sharing }),
        duplicate: [{ label: "Duplicate", icon: MenuIcons.duplicate, onClick: () => void duplicateApp(dir) }],
        rename: [{ label: "Rename…", icon: MenuIcons.rename, onClick: () => startRename("app") }],
        ...folder,
      };
  const canvas = app.canvas && canvasEnvOpenable(app.canvas.env) ? { env: app.canvas.env, name: app.canvas.name } : null;
  const items = railRowMenu({ canvas: !!app.canvas, exists: app.exists }, rows, {
    onRenameCanvas: canvas ? () => startRename(canvas) : undefined,
    onRead: () => {
      readCurrentAppTasks(dir)
        .catch(() => {})
        .finally(() => pokeTasks());
    },
    onArchive: () => {
      archiveCurrentAppTasks(dir)
        .catch(() => {})
        .finally(() => pokeTasks());
    },
    onHide: () => {
      removeCurrentApp(dir)
        .catch(() => {})
        .finally(() => {
          pokeTasks();
          announceCurrentAppsChanged();
        });
    },
  });
  const renamed = () => {
    pokeTasks();
    announceCurrentAppsChanged();
  };
  const closeDialog = () => {
    setRenaming(null);
    onClose();
  };
  return (
    <>
      {menuUp && (
        <ContextMenu
          x={x}
          y={y}
          items={items}
          onClose={() => {
            setMenuUp(false);
            // The menu closes BEFORE it runs the pick (ContextMenu): look once
            // the pick has run — Rename keeps this mounted for its dialog.
            queueMicrotask(() => {
              if (!renamingRef.current) onClose();
            });
          }}
        />
      )}
      {renaming === "app" && (
        <PromptDialog
          title="Rename"
          initialValue={app.name}
          confirmLabel="Rename"
          onCancel={closeDialog}
          onConfirm={(name) => {
            closeDialog();
            if (name === app.name) return;
            renameFolder(dir, name).then(
              (dst) => {
                // An open view of the renamed folder (or inside it) would be
                // left on a path that is gone — follow it.
                const cur = fsPathFromLocation();
                if (cur === dir || cur?.startsWith(`${dir}/`)) {
                  void navigateUrl(urlForFsPath(dst + cur.slice(dir.length), location.search));
                }
                renamed();
              },
              (e: unknown) =>
                notify({ title: friendlyFsError(e, { verb: "rename", name: app.name }), tone: "error" }),
            );
          }}
        />
      )}
      {renaming && renaming !== "app" && (
        <RenameCanvasDialog env={renaming.env} name={renaming.name} onClose={closeDialog} onRenamed={renamed} />
      )}
    </>
  );
}

/** Whether a clone of `env` has an editor route: a key's shape, and — once
 *  any status read named the environments — one the server knows. A removed
 *  deployment's clones stay on disk; their door is the folder page then. */
function canvasEnvOpenable(env: string): boolean {
  if (!isEnvSlug(env)) return false;
  const known = lastKnownEnvs();
  return !known || Object.prototype.hasOwnProperty.call(known, env);
}

/** A canvas's door: the canvas's editor (/canvases/<env>/<name>). Null
 *  for a clone of an unknown environment, which has no editor route — the
 *  caller falls back to the folder's app page. For the rail's canvas doors
 *  (GlobalSidebar) and the + menu's rows (newtab-rows). */
export function canvasRowHref(app: CurrentApp): string | null {
  const c = app.canvas;
  if (!c || !canvasEnvOpenable(c.env)) return null;
  return canvasPagePath(c.env, c.name);
}

/** The New-app composer's two parts — the optional name field and the
 *  composer — with the state between them, for the modal (`NewAppModal`). */
function useNewAppCompose(onCreated: () => void): { nameInput: React.ReactNode; composer: React.ReactNode } {
  const [name, setName] = useState("");
  const [nameNeeded, setNameNeeded] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  // Enter in the name field is Build: the composer fills this with its own
  // submit, so a name typed after onNameNeeded resumes the create from the
  // keyboard, as the ask row it replaces did.
  const submitRef = useRef<(() => void) | null>(null);
  return {
    nameInput: (
      <input
        ref={nameRef}
        className="current-apps-compose-name"
        aria-label="App name (optional)"
        aria-invalid={nameNeeded || undefined}
        placeholder={nameNeeded ? "Type a name" : "Untitled (optional)"}
        value={name}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => {
          setName(e.target.value);
          setNameNeeded(false);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          submitRef.current?.();
        }}
      />
    ),
    composer: (
      <HeroComposer
        onCreated={onCreated}
        givenName={name}
        submitRef={submitRef}
        onNameNeeded={() => {
          setNameNeeded(true);
          requestAnimationFrame(() => nameRef.current?.focus());
        }}
      />
    ),
  };
}

/** The "New app" composer, in a modal. Opened by the workspace host's
 *  New app entries (shell/workspace WorkspaceHost, NewTab). */
export function NewAppModal({ onClose }: { onClose: () => void }) {
  // The SAME composer /apps and /home show (apps/builder/HomeHero.tsx):
  // it names, scaffolds and navigates into the new app's chat itself.
  // `onCreated` closes it for the case where the composer stays put (no
  // chat run started).
  //
  // The heading IS the optional name field: a muted "Untitled (optional)"
  // placeholder says it is an input, and whatever is typed there becomes the
  // folder name, verbatim — any name the server takes, spaces and capitals
  // included — with the AI naming step skipped. Left alone, the composer
  // names the app as it does everywhere else; when it cannot (haiku refused,
  // or the typed name is taken) it calls `onNameNeeded` and THIS field goes
  // red and takes focus — the composer's own ask row never unfolds here, so
  // the dialog has one name input, not two. Typing clears the red. The
  // dialog's accessible name stays "New app" (`ariaLabel`), since an input
  // cannot be the heading it is labelled by.
  const { nameInput, composer } = useNewAppCompose(onClose);
  return (
    <Modal
      title={nameInput}
      ariaLabel="New app"
      onClose={onClose}
      width={640}
      dialogClassName="current-apps-compose"
      // The composer arrives with its own skin (chips, pickers, the round
      // send button); the chassis' form vocabulary would re-style every
      // button in it. Owner: "we should not be redesigning anything".
      plainBody
    >
      {composer}
    </Modal>
  );
}
