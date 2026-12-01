// THE TASKS PAGE AS A WORKSPACE TAB, the pure half (SPEC §56 WS-49; D1552).
// In a workspace host the Tasks page is an ordinary tab on the left, the chat
// a task opens is the right panel's, and the page's dialogs cover the whole
// window — drawn by the host document, which mounts the page's own form for
// them (Scheduled `dialog`). What crosses between the two documents is the
// plain data below: which opening of the form, which task to erase, which
// question to ask. Nothing that holds a function or an element.
//
// DOM-FREE AT IMPORT, so bun can test it and the workspace's own pure half
// (workspace-lib) can read the seed address.

/** The Tasks page's route. */
export const TASKS_PATH = "/tasks";

/** THE SEEDED PAGE'S ADDRESS (a workspace rail's count item; owner,
 *  2026-11-30): `/tasks?seed=<folder>&seed=<folder>` — the Project view,
 *  filtered to those folders, for as long as the address names them, never
 *  written to the reader's saved view or filters (Scheduled `seed`). Its own
 *  param, not `project=`: a `?project=` on `/tasks` is the app page's SCOPED
 *  view (App `tasksScopeFromUrl`), which is another page. */
export const TASKS_SEED_PARAM = "seed";

/** The param that names one task's chat (task-peek-store `PEEK_PARAM`). */
export const TASKS_PEEK_PARAM = "peek";

/** An absolute folder path (a drive letter's, on Windows): what a seed is. */
export function isAbsoluteDir(dir: string): boolean {
  return /^(\/|[A-Za-z]:[\\/])/.test(dir);
}

function pathOf(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

function searchOf(url: string): string {
  const q = url.indexOf("?");
  if (q === -1) return "";
  const h = url.indexOf("#", q);
  return h === -1 ? url.slice(q) : url.slice(q, h);
}

/** Is `url` (a path, with or without its query) the Tasks page? */
export function isTasksUrl(url: string): boolean {
  return pathOf(url) === TASKS_PATH;
}

/** The folders a Tasks address seeds, in order — absolute ones only, any
 *  other value is no seed at all. */
export function tasksSeedOf(search: string): string[] {
  return new URLSearchParams(search).getAll(TASKS_SEED_PARAM).filter(isAbsoluteDir);
}

/** The seed a Tasks URL names, as one comparable string ("" for none). */
export function tasksSeedKey(url: string): string {
  return tasksSeedOf(searchOf(url)).join("\n");
}

/** The Tasks page's address: seeded with `seed`'s folders, `peek` naming the
 *  task whose chat to show. */
export function tasksPageUrl(o: { seed?: readonly string[]; peek?: string | null } = {}): string {
  const q = new URLSearchParams();
  for (const p of o.seed ?? []) q.append(TASKS_SEED_PARAM, p);
  if (o.peek) q.set(TASKS_PEEK_PARAM, o.peek);
  const s = q.toString();
  return TASKS_PATH + (s ? "?" + s : "");
}

// ---- the form's openings ----------------------------------------------------

/**
 * ONE OPENING OF THE NEW TASK FORM (Scheduled's `openForm` and the doors that
 * fetch before they call it), as data — every way the Tasks page opens its
 * form, so a tab can hand the opening to the host and the host's copy of the
 * page runs exactly the code the page would:
 *   - `new`: the "+ New task" button and `n` (`at` null: "blank"), a calendar
 *     slot (`at`, ms since the epoch), a Project section's + (`folder`), and
 *     `?new=1` with no chat key (`from`, the way back; `target`, a folder);
 *   - `edit`: an entry's rule, resolved once the schedule is there (`?edit=`
 *     and every row's edit arm);
 *   - `draft`: a task draft ROW, its stored form carried on the row;
 *   - `draftLink`: `?draft=<id>` — the form read from the drafts store
 *     (`hop`: pressed out of a composer, `&hop=1`);
 *   - `chat`: a chat record — `?new=1&draft=<key>`, a chat draft row, the
 *     thread line that quotes a bound form.
 */
export type TasksFormOpen =
  | { kind: "new"; at: number | null; folder?: string; from?: string; target?: string }
  | { kind: "edit"; entry: string }
  | { kind: "draft"; id: string; form: Record<string, unknown> | null }
  | { kind: "draftLink"; id: string; from: string; hop: boolean }
  | { kind: "chat"; key: string; from: string; at: string };

/**
 * THE PAGE'S DEEP LINKS, READ (Scheduled's `?new=1`, `?edit=`, `?draft=`):
 * the opening they ask for, and the query left once they are spent — or
 * `search` null when the URL names none (nothing to rewrite).
 *   - `?new=1` owns `draft` (a chat key), `target` and `from`;
 *   - `?draft=<id>` (no `new=1`) is a task draft, `from` and `hop` its own;
 *   - `?edit=<id>` travels alone too, and OUTRANKS the others: on the page it
 *     resolved last (once the schedule landed) and so was the card left up.
 *     Deliberately the ONE opening: `?new=1&edit=<id>` whose entry no longer
 *     exists opens nothing (the page used to leave a blank New task card up
 *     then) — the same as `?edit=<id>` alone for a run that fired or was
 *     cancelled meanwhile.
 */
export function tasksLinkOpen(search: string): { open: TasksFormOpen | null; search: string | null } {
  const q = new URLSearchParams(search);
  const edit = q.get("edit");
  let open: TasksFormOpen | null = null;
  let spent = false;
  if (q.get("new") === "1") {
    const key = q.get("draft") ?? "";
    const from = q.get("from") ?? "";
    const target = q.get("target") ?? "";
    open = key ? { kind: "chat", key, from, at: target } : { kind: "new", at: null, from, target };
    for (const k of ["new", "draft", "target", "from", "edit"]) q.delete(k);
    spent = true;
  } else {
    const id = q.get("draft");
    if (id) {
      open = { kind: "draftLink", id, from: q.get("from") ?? "", hop: q.get("hop") === "1" };
      for (const k of ["draft", "hop", "from"]) q.delete(k);
      spent = true;
    }
    if (edit) {
      q.delete("edit");
      spent = true;
    }
  }
  if (edit) open = { kind: "edit", entry: edit };
  if (!spent) return { open: null, search: null };
  const rest = q.toString();
  return { open, search: rest ? "?" + rest : "" };
}

// ---- what a tab asks the host to draw ---------------------------------------

/** A Tasks scope (the app page's Tasks tab), as data. */
export interface TasksDialogScope {
  project: string;
  entry: string | null;
}

/** A DIALOG THE TASKS PAGE IN A TAB ASKS THE HOST TO DRAW over the whole
 *  window: the form (one opening, whether the page is planning — on the
 *  calendar — and its app scope), a task's erase, or an archive question. */
export type TasksDialogRequest =
  | { kind: "form"; open: TasksFormOpen; planning: boolean; scope: TasksDialogScope | null }
  | { kind: "erase"; task: { key: string; task_id: string } }
  | { kind: "confirm"; title: string; message: string; confirmLabel: string; danger: boolean };

/** What the host says back, on the asking tab's window: the form saved or
 *  created something (`changed`, maybe more than once), the question was
 *  answered yes (`confirmed`) or the erase went through (`done`), the dialog
 *  went (`closed`), or the form went by a hop of its own — its task's chat,
 *  "Back to chat" — which took the keyboard with it (`left`: the tab does
 *  not take it back). */
export type TasksDialogAnswer = "changed" | "confirmed" | "done" | "closed" | "left";

/** The event the host dispatches on the asking tab's window (detail
 *  `{ id, answer }`). */
export const WS_TASKS_DIALOG_EVENT = "fused:ws-tasks-dialog";

const isStr = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";

function parseOpen(x: unknown): TasksFormOpen | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  switch (o.kind) {
    case "new": {
      const at = o.at === null || (typeof o.at === "number" && Number.isFinite(o.at)) ? (o.at as number | null) : undefined;
      if (at === undefined || !optStr(o.folder) || !optStr(o.from) || !optStr(o.target)) return null;
      return {
        kind: "new",
        at,
        ...(o.folder ? { folder: o.folder } : {}),
        ...(o.from ? { from: o.from } : {}),
        ...(o.target ? { target: o.target } : {}),
      };
    }
    case "edit":
      return isStr(o.entry) && o.entry ? { kind: "edit", entry: o.entry } : null;
    case "draft": {
      const form = o.form === null || o.form === undefined ? null : typeof o.form === "object" && !Array.isArray(o.form) ? (o.form as Record<string, unknown>) : undefined;
      if (!isStr(o.id) || !o.id || form === undefined) return null;
      return { kind: "draft", id: o.id, form };
    }
    case "draftLink":
      if (!isStr(o.id) || !o.id || !isStr(o.from) || typeof o.hop !== "boolean") return null;
      return { kind: "draftLink", id: o.id, from: o.from, hop: o.hop };
    case "chat":
      if (!isStr(o.key) || !o.key || !isStr(o.from) || !isStr(o.at)) return null;
      return { kind: "chat", key: o.key, from: o.from, at: o.at };
    default:
      return null;
  }
}

/**
 * A REQUEST FROM ANOTHER DOCUMENT, read as the host takes it: a JSON copy (so
 * nothing of the frame's realm is held — a form's stored object included),
 * shape-checked. Null for anything else, and the tab keeps its own dialog.
 */
export function parseTasksDialogRequest(raw: unknown): TasksDialogRequest | null {
  let x: unknown;
  try {
    x = JSON.parse(JSON.stringify(raw ?? null));
  } catch {
    return null;
  }
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  switch (r.kind) {
    case "form": {
      const open = parseOpen(r.open);
      if (!open || typeof r.planning !== "boolean") return null;
      let scope: TasksDialogScope | null = null;
      if (r.scope !== null && r.scope !== undefined) {
        const s = r.scope as Record<string, unknown>;
        if (typeof s !== "object" || !isStr(s.project) || !s.project || !(s.entry === null || s.entry === undefined || isStr(s.entry))) return null;
        scope = { project: s.project, entry: (s.entry as string | null | undefined) || null };
      }
      return { kind: "form", open, planning: r.planning, scope };
    }
    case "erase": {
      const t = r.task as Record<string, unknown> | null | undefined;
      if (!t || typeof t !== "object" || !isStr(t.key) || !t.key || !isStr(t.task_id)) return null;
      return { kind: "erase", task: { key: t.key, task_id: t.task_id } };
    }
    case "confirm":
      if (!isStr(r.title) || !isStr(r.message) || !isStr(r.confirmLabel) || typeof r.danger !== "boolean") return null;
      return { kind: "confirm", title: r.title, message: r.message, confirmLabel: r.confirmLabel, danger: r.danger };
    default:
      return null;
  }
}

/** Is `x` an answer the host may send? */
export function isTasksDialogAnswer(x: unknown): x is TasksDialogAnswer {
  return x === "changed" || x === "confirmed" || x === "done" || x === "closed" || x === "left";
}

/** THE HOST'S COPY OF THE PAGE GIVES UP ON ITS FORM only when the schedule
 *  never loaded — the form needs its permission modes. A later failed poll
 *  (every 20 s, on a poke, on return) is the page's banner, never a reason
 *  to take a form away mid-typing. */
export function dialogCannotOpen(o: { loadError: string | null; loaded: boolean }): boolean {
  return o.loadError !== null && !o.loaded;
}
