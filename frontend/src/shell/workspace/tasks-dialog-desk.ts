// THE HOST'S DESK FOR THE TASKS PAGE'S DIALOGS (SPEC §56 WS-49), the pure
// half of WorkspaceHost's ask / answer / close protocol: one dialog at a time,
// each with its id, the tab's window that asked and the document that asked.
// Every change answers with what to tell which tab — the host dispatches
// those (`WS_TASKS_DIALOG_EVENT`) once the dialog has gone from the screen.
// Generic in the window type, and DOM-free, so bun can test it.
import { parseTasksDialogRequest, type TasksDialogAnswer, type TasksDialogRequest } from "@shell/tasks-tab-lib";

/** The dialog up: its id, who asked (the tab's window and the document that
 *  was in it then), and what it asked. */
export interface DeskDialog<W> {
  id: string;
  win: W;
  doc: unknown;
  req: TasksDialogRequest;
}

/** One answer for one tab. `focus`: the asking tab's frame takes the keyboard
 *  back first (its page then puts it on what had it). */
export interface DeskTell<W> {
  win: W;
  id: string;
  answer: TasksDialogAnswer;
  focus: boolean;
}

export class TasksDialogDesk<W> {
  current: DeskDialog<W> | null = null;
  private seq = 0;

  constructor(private readonly prefix: string) {}

  /** A tab asks (`raw`, from its realm). Refused (id null) when the request
   *  is not one, or `known` says the window is no tab of this host. A dialog
   *  still up is replaced, and its tab hears "closed". */
  ask(win: W, doc: unknown, raw: unknown, known: boolean): { id: string | null; told: DeskTell<W>[] } {
    const req = known ? parseTasksDialogRequest(raw) : null;
    if (!req) return { id: null, told: [] };
    const was = this.current;
    const id = `${this.prefix}${++this.seq}`;
    this.current = { id, win, doc, req };
    return { id, told: was ? [{ win: was.win, id: was.id, answer: "closed", focus: false }] : [] };
  }

  /** The dialog answered. "changed" is told and keeps it up; any other answer
   *  ends it — once: an id no longer up is not answered again. */
  answer(id: string, answer: TasksDialogAnswer): DeskTell<W>[] {
    const d = this.current;
    if (!d || d.id !== id) return [];
    if (answer !== "changed") this.current = null;
    return [{ win: d.win, id, answer, focus: answer !== "changed" }];
  }

  /** The tab let its request go: the dialog goes, unanswered. True when it
   *  did. */
  close(win: W, id: string): boolean {
    const d = this.current;
    if (!d || d.id !== id || d.win !== win) return false;
    this.current = null;
    return true;
  }

  /** THE FORM LEFT BY A HOP OF ITS OWN ("Back to chat", its task's chat, Open
   *  in Tasks): the hop takes the reader and the keyboard elsewhere, so the
   *  form goes and its tab hears "left" — no focus back to the tab. A
   *  question (erase, archive) never hops; it stays. */
  leave(): DeskTell<W>[] {
    const d = this.current;
    if (!d || d.req.kind !== "form") return [];
    this.current = null;
    return [{ win: d.win, id: d.id, answer: "left", focus: false }];
  }

  /** THE ASKING PAGE IS GONE — its tab closed (`docNow` undefined), or its
   *  frame holds another document now: a question it asked has nobody to act
   *  on its answer ("Archive" would close and do nothing), so it goes. The
   *  form stays: the reader's words are in it, and it acts on its own. */
  drop(win: W, docNow?: unknown): boolean {
    const d = this.current;
    if (!d || d.win !== win || d.req.kind === "form") return false;
    if (docNow !== undefined && docNow === d.doc) return false;
    this.current = null;
    return true;
  }
}
