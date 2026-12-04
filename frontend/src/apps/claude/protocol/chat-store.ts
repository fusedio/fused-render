// ONE CHAT CONTROLLER PER SESSION, shared by every mount that shows it
// (design.md "Model"). Pure TS, no React.
//
// A registry keyed by (file, session id) hands out a refcounted `SharedChat`. The
// controller inside is built ONCE, on a deps object whose mount-specific half
// is a ROUTER over the mounts currently attached ("host seats"):
//   * reads (model, effort, backend, hasPane, appStateBlock, startFileBlock,
//     terminalHint) → the seat whose bound send is in flight, else the FRONT
//     seat (newest attached, or the last `setFront`); focusComposer → the
//     front seat;
//   * a send's own callbacks → the seat that made that send (recorded by
//     `bindSender` under its sendId / clientId);
//   * run-wide events → every seat.
// Seats are read at CALL time: a mount may hand in one mutable object and
// update its methods every render.
//
// Refcount 0 does not dispose at once: a 30 s grace keeps the run loop alive so
// a popover closed and reopened lands on the same state.
import {
  createMemoryParamsStore,
  type ParamsSnapshot,
  type ParamsStore,
} from "../params/store";
import type {
  ChatController,
  ControllerDeps,
  SendOptions,
  StrandedLine,
} from "./controller-api";

export const CHAT_SHARED_KEYS = [
  "session_id",
  "run",
  "permission",
  "backend",
] as const;

/** Exactly `ControllerDeps.onSendReturned`'s argument. */
export type SendReturnedInfo = Parameters<
  NonNullable<ControllerDeps["onSendReturned"]>
>[0];

export interface HostSeat {
  id: string;
  model(): string;
  effort(): string;
  backend(): string;
  hasPane(): boolean | null;
  appStateBlock(): Promise<string>;
  /** A chat on no page names its file in its first message (`ControllerDeps.startFileBlock`). */
  startFileBlock(): string;
  terminalHint: ControllerDeps["terminalHint"];
  focusComposer(): void;
  onActivity?(): void;
  /** Optional: this mount shows a canvas (a mount asks "does any seat have one" via `seats()`). */
  hasCanvas?(): boolean;
  /** Optional: this mount is KEPT, HIDDEN (a rail card's or the side panel's
   *  kept chat behind another): it is never the front seat, so it never takes
   *  the caret, the send-time reads or a fired schedule. Re-read on
   *  `setHidden`. */
  hidden?(): boolean;
  /** Optional: Stop was pressed in SOME window on this chat — the run is
   *  ending for all of them, so this seat parks what it has not handed the
   *  controller yet (its outbox), as the pressing seat does. */
  onStopping?(): void;
  onStranded(lines: StrandedLine[]): void;
  /** Optional: take over lines another window on this chat parked and did
   *  not send before it closed or left (`SharedChat.handOffOutbox`). */
  adoptOutbox?(entries: readonly unknown[]): void;
  onSendDelivered(clientId: string): void;
  onSendReturned(info: SendReturnedInfo): void;
  onArtifactsTick(): void;
  onRunEnded(): void;
  onRunAbandoned(): void;
  onCommandsChanged(): void;
}

/** The deps the router owns; the rest comes from `AcquireOpts.config`. */
export type HostDepKeys =
  | "model"
  | "effort"
  | "backend"
  | "hasPane"
  | "appStateBlock"
  | "startFileBlock"
  | "terminalHint"
  | "focusComposer"
  | "onActivity"
  | "onStranded"
  | "onSendDelivered"
  | "onSendReturned"
  | "onArtifactsTick"
  | "onRunEnded"
  | "onRunAbandoned"
  | "onCommandsChanged";

export interface SharedChat {
  /** The session id this chat is registered under (null = private). The registry key itself is
   *  `sharedChatKey(file, key)`. */
  readonly key: string | null;
  controller: ChatController;
  /** The controller-owned store the controller was built on (CHAT_SHARED_KEYS live here). */
  params: ParamsStore;
  /** Register a mount. The newest attached seat becomes front. Returns detach. */
  attachHost(seat: HostSeat): () => void;
  setFront(id: string): void;
  frontId(): string | null;
  /** Wrap the two send roads so this host receives the returns for ITS sends. Records
   *  opts.sendId and opts.clientId → host id before delegating; also remembers "last sender". */
  bindSender(id: string): Pick<ChatController, "sendMessage" | "sendFollowUp">;
  /** refcount--; at 0 the controller is disposed after GRACE_MS (30_000) unless re-acquired —
   *  or at once with `{ now: true }` (a SWAP: the mount went to another chat, so a loop kept
   *  polling this one for 30 s is a second poller on a conversation nobody shows). */
  release(opts?: { now?: boolean }): void;
  /** A seat's `hidden()` changed: a hidden front seat hands front to the newest shown seat;
   *  a seat shown while no shown seat is front takes it. */
  setHidden(id: string): void;
  /** Stop, for every window: each seat's `onStopping`, then the controller's `stopRun`. */
  stop(): Promise<void>;
  /**
   * A window is closing or leaving this chat with lines it parked and has not
   * sent: they are the CHAT's, not the window's (queue-drops, 2026-12-04).
   * Another seat takes them (the front one, else the newest); with none they
   * wait here and the next seat to attach takes them. Answers whether a seat
   * took them now.
   */
  handOffOutbox(fromId: string, lines: readonly OutboxHandoff[]): boolean;
  /** Disposed (released past its grace, or `release({ now })`): acquire again. */
  isDisposed(): boolean;
  /** Read-only snapshot of the attached seats, in attach order (newest last). */
  seats(): readonly HostSeat[];
  /** Any seat attached? A host holds auto-sends while this is false (reads answer "" then). */
  hasSeats(): boolean;
  /** The seat that answers canvas shots: the first attached seat whose `hasCanvas()` is true,
   *  else the front seat. */
  canvasResponderId(): string | null;
  /** Fires on attach / detach / setFront (and dispose). `seats()` keeps its identity between
   *  changes, so it is a valid `useSyncExternalStore` snapshot. */
  onSeatsChange(cb: () => void): () => void;
}

/** One parked line on its way from a closing window to another
 *  (`SharedChat.handOffOutbox`): the window's own entry, opaque here, and the
 *  journal id the registry below keeps track of. */
export interface OutboxHandoff {
  clientId?: string;
  entry: unknown;
}

/**
 * WHICH LIVE HOLDER HAS EACH JOURNALLED LINE, by client id — a seat id, or a
 * chat holding orphans. Module state, one per document, like the registry: a
 * window that mounts on a chat re-sends the lines a previous page left in
 * sessionStorage (ClaudeChat's reload re-send), and must never re-send one
 * another live window still holds — that is a second copy of the same line.
 */
const lineHolders = new Map<string, string>();
export function holdLine(id: string, holder: string): void {
  if (id) lineHolders.set(id, holder);
}
export function releaseLine(id: string, holder?: string): void {
  if (!id) return;
  if (holder === undefined || lineHolders.get(id) === holder) lineHolders.delete(id);
}
export function lineHolder(id: string): string | undefined {
  return lineHolders.get(id);
}

/** Registry key: one chat per SESSION, whatever file a mount names it by. The
 *  sites that open a chat spell its file differently (the rail card: the task's
 *  entry or target; the side panel: the view's folder — the server treats a
 *  folder and its entry as one target), and keyed on file they built two
 *  controllers for one conversation. The first mount's `file` is the one the
 *  controller sends with. `file` stays in the signature for the callers. */
export function sharedChatKey(_file: string | null, sessionId: string): string {
  return sessionId;
}

/** Most send records kept for return routing; the oldest is dropped beyond this. */
export const SEND_RECORD_CAP = 512;

/** How long a chat nobody shows keeps running: a close and a quick reopen land
 *  on the same state. Short: the rail card and the side panel keep their last
 *  chats mounted anyway, and every graced chat is a poll loop. */
export const GRACE_MS = 5_000;

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(h: unknown): void;
}

export interface AcquireOpts {
  /** Session id; null = private (never registered). Registered under
   *  `sharedChatKey(config.file, key)`. */
  key: string | null;
  /** `createChatController` (injected for tests). */
  make: (deps: ControllerDeps) => ChatController;
  /** file, breakout, history, historyCache, schedule*, now, run, sleep… */
  config: Omit<ControllerDeps, "params" | HostDepKeys>;
  /** Initial values for the shared store (session_id, run, backend…). */
  seed?: ParamsSnapshot;
  /** For tests. */
  timers?: Timers;
}

interface Entry {
  key: string | null;
  file: string | null;
  regKey: string | null;
  shared: SharedChat;
  refcount: number;
  grace: unknown;
  graceArmed: boolean;
  disposed: boolean;
  timers: Timers;
  dispose(): void;
}

const registry = new Map<string, Entry>();
const entries = new WeakMap<SharedChat, Entry>();
/** Every live chat, registered or private — what `_registry().disposeAll()` reaches. */
const live = new Set<Entry>();

const defaultTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

function cancelGrace(entry: Entry): void {
  if (!entry.graceArmed) return;
  entry.timers.clear(entry.grace);
  entry.grace = null;
  entry.graceArmed = false;
}

export function acquireSharedChat(opts: AcquireOpts): SharedChat {
  const file = opts.config.file ?? null;
  const regKey = opts.key === null ? null : sharedChatKey(file, opts.key);
  if (regKey !== null) {
    const existing = registry.get(regKey);
    if (existing && !existing.disposed) {
      existing.refcount++;
      cancelGrace(existing);
      return existing.shared;
    }
  }

  const timers = opts.timers ?? defaultTimers;
  const params = createMemoryParamsStore(opts.seed ?? {});
  /** Insertion order = attach order; the last entry is the newest. */
  const seats = new Map<string, HostSeat>();
  let front: string | null = null;
  let lastSender: string | null = null;
  /** The last seat that detached: what the model/effort/backend reads answer
   *  from while no seat is attached (the grace), so a send the controller
   *  makes on its own then (a queued follow-up's drain) keeps the reader's
   *  last pick rather than falling to the defaults. */
  let lastSeat: HostSeat | null = null;
  /** One record per bound send, indexed by its sendId and/or clientId. Dropped once returned
   *  and (delivered, or it has no clientId) — or when `SEND_RECORD_CAP` is passed. */
  interface SendRecord {
    seat: string;
    sendId?: string;
    clientId?: string;
    delivered: boolean;
    returned: boolean;
  }
  const records = new Set<SendRecord>();
  const bySendId = new Map<string, SendRecord>();
  const byClientId = new Map<string, SendRecord>();
  const dropRecord = (rec: SendRecord) => {
    records.delete(rec);
    if (rec.sendId !== undefined && bySendId.get(rec.sendId) === rec)
      bySendId.delete(rec.sendId);
    if (rec.clientId !== undefined && byClientId.get(rec.clientId) === rec)
      byClientId.delete(rec.clientId);
  };
  const addRecord = (rec: SendRecord) => {
    records.add(rec);
    if (rec.sendId !== undefined) bySendId.set(rec.sendId, rec);
    if (rec.clientId !== undefined) byClientId.set(rec.clientId, rec);
    while (records.size > SEND_RECORD_CAP) {
      const oldest = records.values().next().value;
      if (!oldest) break;
      dropRecord(oldest);
    }
  };
  /** Bound sends in flight, newest last; the newest is the "current sender" reads go to. */
  const inFlight: Array<{ id: string }> = [];
  /** Lines a closing window handed over with no seat to take them yet. */
  const orphans: OutboxHandoff[] = [];
  const orphanHolder = `chat:${Math.random().toString(36).slice(2)}`;
  /** A seat that can take parked lines, other than `except`: the front seat,
   *  else the newest shown one, else the newest at all. */
  const adopterFor = (except: string): HostSeat | null => {
    const can = (s: HostSeat | null | undefined): s is HostSeat => !!s && s.id !== except && !!s.adoptOutbox;
    const f = frontSeat();
    if (can(f)) return f;
    let shown: HostSeat | null = null;
    let any: HostSeat | null = null;
    for (const s of seats.values()) {
      if (!can(s)) continue;
      any = s;
      if (!isHidden(s)) shown = s;
    }
    return shown ?? any;
  };
  const giveLines = (to: HostSeat, lines: readonly OutboxHandoff[]) => {
    for (const l of lines) if (l.clientId) holdLine(l.clientId, to.id);
    to.adoptOutbox?.(lines.map((l) => l.entry));
  };
  let disposed = false;
  const seatListeners = new Set<() => void>();
  let seatsSnapshot: readonly HostSeat[] = [];
  const seatsChanged = () => {
    seatsSnapshot = disposed ? [] : [...seats.values()];
    for (const cb of [...seatListeners]) cb();
  };

  const seat = (id: string | null | undefined): HostSeat | null =>
    id == null ? null : (seats.get(id) ?? null);
  const frontSeat = () => seat(front);
  const isHidden = (s: HostSeat) => !!s.hidden?.();
  /** The newest attached seat that is not hidden, or null. */
  const newestShownId = (except?: string): string | null => {
    let last: string | null = null;
    for (const [id, s] of seats) if (id !== except && !isHidden(s)) last = id;
    return last;
  };
  /** The newest attached seat, hidden or not, or null. */
  const newestSeat = (): HostSeat | null => {
    let last: HostSeat | null = null;
    for (const s of seats.values()) last = s;
    return last;
  };
  /** Reads: the seat whose bound send is in flight, else front, else (every
   *  seat hidden) the newest seat. */
  const readSeat = (): HostSeat | null => {
    if (disposed) return null;
    for (let i = inFlight.length - 1; i >= 0; i--) {
      const s = seat(inFlight[i].id);
      if (s) return s;
    }
    return frontSeat() ?? newestSeat();
  };
  const broadcast = (call: (s: HostSeat) => void) => {
    if (disposed) return;
    let first: unknown = null;
    let threw = false;
    for (const s of [...seats.values()]) {
      try {
        call(s);
      } catch (e) {
        if (!threw) {
          threw = true;
          first = e;
        }
      }
    }
    if (threw) throw first;
  };

  const router: Pick<ControllerDeps, HostDepKeys> = {
    model: () => (readSeat() ?? lastSeat)?.model() ?? "",
    effort: () => (readSeat() ?? lastSeat)?.effort() ?? "",
    backend: () => (readSeat() ?? lastSeat)?.backend() ?? "",
    hasPane: () => readSeat()?.hasPane() ?? null,
    appStateBlock: () => {
      const s = readSeat();
      return s ? s.appStateBlock() : Promise.resolve("");
    },
    startFileBlock: () => readSeat()?.startFileBlock() ?? "",
    // Absent dep = no `terminal_hint` param; an empty answer means the same.
    terminalHint: () => {
      const hint = readSeat()?.terminalHint;
      return hint ? hint() : Promise.resolve("");
    },
    focusComposer: () => {
      if (disposed) return;
      const s = frontSeat();
      if (s && !isHidden(s)) s.focusComposer();
    },
    onActivity: () => broadcast((s) => s.onActivity?.()),
    // EACH LINE TO THE SEAT THAT SENT IT (its send record, by sendId or
    // clientId): a stop hands back every window's unconfirmed follow-ups at
    // once, and a line posted as "not sent" in a window that never typed it
    // would show twice — once there without its pictures, once in its own
    // window with them. Unrecorded lines go to the last sender, else front.
    onStranded: (lines) => {
      if (disposed) return;
      const fallback = seat(lastSender) ?? frontSeat() ?? newestSeat();
      const groups = new Map<HostSeat, StrandedLine[]>();
      for (const line of lines) {
        const rec =
          (line.sendId !== undefined ? bySendId.get(line.sendId) : undefined) ??
          (line.clientId !== undefined ? byClientId.get(line.clientId) : undefined);
        const to = seat(rec?.seat) ?? fallback;
        if (!to) continue;
        const g = groups.get(to);
        if (g) g.push(line);
        else groups.set(to, [line]);
      }
      for (const [to, g] of groups) to.onStranded(g);
    },
    onSendDelivered: (clientId) => {
      if (disposed) return;
      const rec = byClientId.get(clientId);
      const target = seat(rec?.seat) ?? seat(lastSender) ?? frontSeat();
      if (rec) {
        rec.delivered = true;
        if (rec.returned) dropRecord(rec);
      }
      target?.onSendDelivered(clientId);
    },
    onSendReturned: (info) => {
      if (disposed) return;
      const bySend =
        info.sendId !== undefined ? bySendId.get(info.sendId) : undefined;
      const byClient =
        info.clientId !== undefined ? byClientId.get(info.clientId) : undefined;
      const target =
        seat(bySend?.seat) ??
        seat(byClient?.seat) ??
        seat(lastSender) ??
        frontSeat();
      for (const rec of new Set([bySend, byClient])) {
        if (!rec) continue;
        rec.returned = true;
        if (rec.clientId === undefined || rec.delivered) dropRecord(rec);
      }
      target?.onSendReturned(info);
    },
    onArtifactsTick: () => broadcast((s) => s.onArtifactsTick()),
    onRunEnded: () => broadcast((s) => s.onRunEnded()),
    onRunAbandoned: () => broadcast((s) => s.onRunAbandoned()),
    onCommandsChanged: () => broadcast((s) => s.onCommandsChanged()),
  };

  const controller = opts.make({ ...opts.config, params, ...router });
  // A PRIVATE CHAT IS FILED THE MOMENT ITS CONTROLLER NAMES A SESSION — in the
  // same tick as the `start` answer, not in a React effect a render later. In
  // that gap a second mount on the new session (the rail ring, the panel door)
  // built its own controller, the private one lost the key, and the mount that
  // owned the live run swapped off it (review, 05a573746). A fork that moves
  // the chat to a new id is re-filed the same way. A breakout stays private.
  if (!opts.config.breakout) {
    controller.subscribe(() => {
      const sid = controller.getState().sessionId;
      if (sid && sid !== entry.key && !entry.disposed) adoptKey(shared, sid);
    });
  }

  const bound =
    (id: string, road: "sendMessage" | "sendFollowUp") =>
    (text: string, sendOpts?: SendOptions) => {
      if (disposed) {
        // The controller is gone: hand the words back to the box that typed them.
        seat(id)?.onSendReturned({
          text,
          attachments: sendOpts?.attachments,
          sendId: sendOpts?.sendId,
          clientId: sendOpts?.clientId,
          refused: true,
        });
        return Promise.resolve();
      }
      if (sendOpts?.sendId !== undefined || sendOpts?.clientId !== undefined) {
        addRecord({
          seat: id,
          sendId: sendOpts.sendId,
          clientId: sendOpts.clientId,
          delivered: false,
          returned: false,
        });
      }
      lastSender = id;
      // Reads made while this send is in flight answer from THIS seat, not the front one.
      const token = { id };
      inFlight.push(token);
      const done = () => {
        const i = inFlight.indexOf(token);
        if (i >= 0) inFlight.splice(i, 1);
      };
      let p: Promise<void>;
      try {
        p = controller[road](text, sendOpts);
      } catch (e) {
        done();
        throw e;
      }
      return p.finally(done);
    };

  const entry: Entry = {
    key: opts.key,
    file,
    regKey,
    refcount: 1,
    grace: null,
    graceArmed: false,
    disposed: false,
    timers,
    shared: null as unknown as SharedChat,
    dispose() {
      if (entry.disposed) return;
      cancelGrace(entry);
      entry.disposed = true;
      live.delete(entry);
      disposed = true;
      if (entry.regKey !== null && registry.get(entry.regKey) === entry)
        registry.delete(entry.regKey);
      // Seats are kept: a bound send after dispose hands its words back to them.
      // Orphaned lines nobody took stay in the journal (sessionStorage): the
      // next window on this chat re-sends them once nothing holds them.
      for (const l of orphans.splice(0)) if (l.clientId) releaseLine(l.clientId, orphanHolder);
      // A line a seat still held when the chat went (its POST pending, no seat
      // left to hear a refusal) is nobody's now: release it, only if that seat
      // is still the holder (a transferred line is not touched).
      for (const [cid, rec] of byClientId) releaseLine(cid, rec.seat);
      records.clear();
      bySendId.clear();
      byClientId.clear();
      inFlight.length = 0;
      front = null;
      lastSender = null;
      controller.dispose();
      seatsChanged();
      seatListeners.clear();
    },
  };

  const shared: SharedChat = {
    get key() {
      return entry.key;
    },
    controller,
    params,
    attachHost(s) {
      if (disposed) return () => {};
      const id = s.id;
      seats.delete(id); // re-attach moves it to newest
      seats.set(id, s);
      // A KEPT, HIDDEN seat arriving never takes front from a shown one.
      if (!isHidden(s) || front === null || !seats.has(front)) front = isHidden(s) ? newestShownId() : id;
      seatsChanged();
      // LINES A CLOSED WINDOW LEFT ARE THIS SEAT'S NOW — after the mount has
      // finished attaching (its drain is wired in a later effect).
      if (orphans.length && s.adoptOutbox) {
        timers.set(() => {
          if (disposed || seats.get(id) !== s || !orphans.length) return;
          giveLines(s, orphans.splice(0));
        }, 0);
      }
      let attached = true;
      return () => {
        if (!attached) return;
        attached = false;
        if (seats.get(id) !== s) return;
        seats.delete(id);
        if (front === id) front = newestShownId();
        if (lastSender === id) lastSender = null;
        lastSeat = s;
        seatsChanged();
      };
    },
    setFront(id) {
      if (disposed) return;
      const s = seats.get(id);
      if (!s || front === id || isHidden(s)) return;
      front = id;
      seatsChanged();
    },
    setHidden(id) {
      if (disposed) return;
      const s = seats.get(id);
      if (!s) return;
      let next = front;
      if (isHidden(s)) {
        if (front === id) next = newestShownId(id);
      } else if (front === null || isHidden(seats.get(front) ?? s)) {
        next = id;
      }
      if (next === front) return;
      front = next;
      seatsChanged();
    },
    stop() {
      if (disposed) return Promise.resolve();
      try {
        broadcast((s) => s.onStopping?.());
      } catch {
        // A seat that failed to park its outbox never keeps the run going.
      }
      return controller.stopRun();
    },
    handOffOutbox(fromId, lines) {
      if (!lines.length) return true;
      if (disposed) return false;
      const to = adopterFor(fromId);
      if (to) {
        giveLines(to, lines);
        return true;
      }
      for (const l of lines) {
        if (l.clientId) holdLine(l.clientId, orphanHolder);
        orphans.push(l);
      }
      return false;
    },
    frontId: () => (disposed ? null : front),
    isDisposed: () => disposed,
    seats: () => seatsSnapshot,
    hasSeats: () => !disposed && seats.size > 0,
    canvasResponderId() {
      if (disposed) return null;
      for (const s of seats.values()) if (s.hasCanvas?.()) return s.id;
      return front;
    },
    onSeatsChange(cb) {
      if (disposed) return () => {};
      seatListeners.add(cb);
      return () => {
        seatListeners.delete(cb);
      };
    },
    bindSender(id) {
      return {
        sendMessage: bound(id, "sendMessage"),
        sendFollowUp: bound(id, "sendFollowUp"),
      };
    },
    release(opts) {
      if (entry.disposed || entry.refcount === 0) return;
      entry.refcount--;
      if (entry.refcount > 0) return;
      cancelGrace(entry);
      // A PRIVATE chat nobody can acquire again by key goes at once too.
      if (opts?.now || entry.regKey === null) {
        entry.dispose();
        return;
      }
      entry.graceArmed = true;
      entry.grace = timers.set(() => {
        entry.graceArmed = false;
        entry.grace = null;
        if (entry.refcount === 0) entry.dispose();
      }, GRACE_MS);
    },
  };
  entry.shared = shared;
  entries.set(shared, entry);
  live.add(entry);
  if (regKey !== null) registry.set(regKey, entry);
  return shared;
}

/** A private (key null) chat learned its session id: register it so later mounts share it.
 *  `key` is the session id; it is registered under `sharedChatKey(<this chat's file>, key)`.
 *  If that is already registered to ANOTHER controller, leave the registry alone and return false. */
export function adoptKey(shared: SharedChat, key: string): boolean {
  const entry = entries.get(shared);
  if (!entry || entry.disposed) return false;
  const regKey = sharedChatKey(entry.file, key);
  const existing = registry.get(regKey);
  if (existing && existing !== entry && !existing.disposed) return false;
  if (
    entry.regKey !== null &&
    entry.regKey !== regKey &&
    registry.get(entry.regKey) === entry
  )
    registry.delete(entry.regKey);
  entry.key = key;
  entry.regKey = regKey;
  registry.set(regKey, entry);
  return true;
}

/** One live chat, as `_registry().list()` reports it. */
export interface RegistryRow {
  key: string | null;
  file: string | null;
  refcount: number;
  /** Counting down its grace (refcount 0, not yet disposed). */
  grace: boolean;
  seats: number;
  hiddenSeats: number;
  front: string | null;
}

/** test/debug: registry size; `list()` every live chat (registered or private); `clear()`
 *  forgets the registered keys WITHOUT disposing anything (controllers and grace timers live
 *  on); `disposeAll()` disposes every live chat, registered or private, at once — grace timers
 *  cancelled, `controller.dispose()` called. */
export function _registry(): {
  size(): number;
  list(): RegistryRow[];
  /** The live chats themselves (debug: subscribe to a controller from devtools). */
  chats(): SharedChat[];
  clear(): void;
  disposeAll(): void;
} {
  return {
    size: () => registry.size,
    list: () =>
      [...live].map((e) => {
        const seats = e.shared.seats();
        return {
          key: e.key,
          file: e.file,
          refcount: e.refcount,
          grace: e.graceArmed,
          seats: seats.length,
          hiddenSeats: seats.filter((x) => x.hidden?.()).length,
          front: e.shared.frontId(),
        };
      }),
    chats: () => [...live].map((e) => e.shared),
    clear: () => registry.clear(),
    disposeAll: () => {
      for (const entry of [...live]) entry.dispose();
      registry.clear();
    },
  };
}

// THE BROWSER'S VIEW OF THE REGISTRY (QA): `__fusedChatRegistry().list()` in a
// devtools console says how many controllers are live and who sits on each.
// Dev builds only: it never ships.
if (typeof window !== "undefined" && import.meta.env?.DEV) {
  (window as unknown as { __fusedChatRegistry?: typeof _registry }).__fusedChatRegistry = _registry;
}
