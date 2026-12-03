// THE CANVAS NODE UNDER A NOTE'S CLICK (SPEC §56 WS-55, D1574).
//
// A canvas page frames the workbench CROSS-ORIGIN, so a note on it is a spot
// on an overlay and nothing here can see which node the spot fell on. The
// workbench can: the canvas page relays the question to its frame
// (CanvasWorkspace `requestNodeAt`, `fused-embed-node-at`), and this module is
// the chat's side of that relay, same origin both ways:
//   chat → canvas page { type: "fused-canvas-node-at", req, x, y }
//   canvas page → chat { type: "fused-canvas-node-at-done", req, node }
// `x`/`y` are CSS px in the workbench frame's own viewport; `node` is
// `{ name, kind, folder? }` or null. A page that never answers (no canvas
// page, an older build) costs one wait and is then not asked again until its
// document is replaced (a reload).
import type { AnnStore } from "./store";
import type { Annotation } from "./types";

export const CANVAS_NODE_AT = "fused-canvas-node-at";
export const CANVAS_NODE_AT_DONE = "fused-canvas-node-at-done";

/** How long the chat waits for the canvas page's answer — above the page's
 *  own wait for the workbench, so the page's null always arrives first. */
export const NODE_AT_ASK_MS = 500;

/** A note is asked about only when it is this fresh at first sight: a note
 *  the URL or a chat's kept notes hand back was made on a canvas view that
 *  may have moved since, and a node read now could be the wrong one. */
export const NODE_AT_FRESH_MS = 2000;

/** The node under a point, as the workbench names it. `kind` is "udf" for a
 *  UDF node, another short word otherwise; `folder` the containing folder. */
export interface CanvasNodeAt {
  name: string;
  kind: string;
  folder?: string;
}

const KIND_WORD = /^[A-Za-z][\w-]{0,31}$/;

/** An answer, validated field by field: null for anything that is not a
 *  node with a name and a one-word kind. */
export function nodeAtOf(v: unknown): CanvasNodeAt | null {
  if (!v || typeof v !== "object") return null;
  const o = v as { name?: unknown; kind?: unknown; folder?: unknown };
  if (typeof o.name !== "string" || !o.name.trim()) return null;
  if (typeof o.kind !== "string" || !KIND_WORD.test(o.kind)) return null;
  const out: CanvasNodeAt = { name: o.name, kind: o.kind };
  if (typeof o.folder === "string" && o.folder.trim()) out.folder = o.folder;
  return out;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function originOf(win: Window): string | null {
  try {
    return win.location.origin;
  } catch {
    return null;
  }
}

/** One counter for every asker in the window: two chats kept mounted hear
 *  each other's answers, and only their own `req` may settle them. */
let nextReq = 0;

export interface NodeAtAsker {
  /** Ask the page whose document is `doc` (the document that owns the
   *  workbench frame). Never rejects. */
  ask(doc: Document, x: number, y: number): Promise<CanvasNodeAt | null>;
}

export function createNodeAtAsker(opts: { win: Window; timeoutMs?: number }): NodeAtAsker {
  const { win } = opts;
  const wait = opts.timeoutMs ?? NODE_AT_ASK_MS;
  /** Documents that did not answer at all: not asked again. A reload is a
   *  new document, asked afresh. */
  const silent = new WeakSet<Document>();
  return {
    ask(doc, x, y) {
      const origin = originOf(win);
      let target: Window | null = null;
      try {
        target = doc.defaultView;
      } catch {
        target = null;
      }
      if (!origin || !target || silent.has(doc) || !isNum(x) || !isNum(y)) return Promise.resolve(null);
      const to = target;
      return new Promise<CanvasNodeAt | null>((resolve) => {
        const req = ++nextReq;
        let done = false;
        const finish = (node: CanvasNodeAt | null, answered: boolean) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          win.removeEventListener("message", onMessage);
          if (!answered) silent.add(doc);
          resolve(node);
        };
        const onMessage = (event: MessageEvent) => {
          if (event.origin !== origin || event.source !== to) return;
          const d = event.data as { type?: unknown; req?: unknown; node?: unknown } | null;
          if (!d || d.type !== CANVAS_NODE_AT_DONE || d.req !== req) return;
          finish(nodeAtOf(d.node), true);
        };
        const timer = setTimeout(() => finish(null, false), wait);
        win.addEventListener("message", onMessage);
        try {
          to.postMessage({ type: CANVAS_NODE_AT, req, x, y }, origin);
        } catch {
          finish(null, false);
        }
      });
    },
  };
}

/** The canvas page's side: answer every same-origin ask with `lookup`'s
 *  node, to the window that asked. Returns the unsubscribe. */
export function answerNodeAtAsks(
  win: Window,
  lookup: (x: number, y: number) => Promise<CanvasNodeAt | null>,
): () => void {
  const onMessage = (event: MessageEvent) => {
    const origin = originOf(win);
    if (!origin || event.origin !== origin) return;
    const d = event.data as { type?: unknown; req?: unknown; x?: unknown; y?: unknown } | null;
    if (!d || d.type !== CANVAS_NODE_AT) return;
    const source = event.source as Window | null;
    if (!source || typeof source.postMessage !== "function") return;
    const { req, x, y } = d;
    if (!isNum(req) || !isNum(x) || !isNum(y)) return;
    void lookup(x, y)
      .catch(() => null)
      .then((node) => {
        try {
          source.postMessage({ type: CANVAS_NODE_AT_DONE, req, node: nodeAtOf(node) }, origin);
        } catch {
          /* the asker went */
        }
      });
  };
  win.addEventListener("message", onMessage);
  return () => win.removeEventListener("message", onMessage);
}

/** Where a note can be asked about NOW: the canvas page on screen (its page
 *  key), the document that owns its workbench frame, and the frame. */
export interface NodeAtWhere {
  page: string;
  doc: Document;
  frame: HTMLIFrameElement;
}

export interface NodeAtLookups {
  /** Every change of the list: a fresh point note on the canvas page on
   *  screen (or one whose point moved) is asked about. */
  see(list: readonly Annotation[]): void;
  /** Resolves once the lookups in flight for these notes have landed, or
   *  after `waitMs`, whichever is first. */
  settled(ids: Iterable<string>): Promise<void>;
}

const pointKey = (n: Pick<Annotation, "x" | "y">) => n.x + "," + n.y;

/**
 * THE LOOKUPS, per note. Asked once per point, never blocking the note: the
 * answer is patched onto the note when it lands, only while the note is
 * still there, unsent and at the point it was asked for.
 */
export function createNodeAtLookups(opts: {
  store: Pick<AnnStore, "list" | "merge">;
  where(): NodeAtWhere | null;
  ask(doc: Document, x: number, y: number): Promise<CanvasNodeAt | null>;
  now?: () => number;
  waitMs?: number;
}): NodeAtLookups {
  const now = opts.now ?? (() => Date.now());
  const waitMs = opts.waitMs ?? NODE_AT_ASK_MS;
  /** The point each note was last seen at (asked about or not). */
  const seen = new Map<string, string>();
  const inflight = new Map<string, Promise<void>>();

  const land = (id: string, key: string, node: CanvasNodeAt | null) => {
    const cur = opts.store.list().find((a) => a.id === id);
    if (!cur || cur.sent || pointKey(cur) !== key) return;
    const next: Annotation = { ...cur };
    delete next.pageNodeAt;
    delete next.pageNodeAtKind;
    delete next.pageNodeAtFolder;
    if (node) {
      next.pageNodeAt = node.name;
      next.pageNodeAtKind = node.kind;
      if (node.folder) next.pageNodeAtFolder = node.folder;
    }
    if (
      next.pageNodeAt === cur.pageNodeAt &&
      next.pageNodeAtKind === cur.pageNodeAtKind &&
      next.pageNodeAtFolder === cur.pageNodeAtFolder
    ) {
      return;
    }
    opts.store.merge([next]);
  };

  return {
    see(list) {
      let w: NodeAtWhere | null | undefined;
      for (const n of list) {
        if (n.sent || n.kind !== "point" || n.pageKind !== "canvas" || n.page === undefined) continue;
        if (!isNum(n.x) || !isNum(n.y)) continue;
        const key = pointKey(n);
        const was = seen.get(n.id);
        if (was === key) continue;
        // First sight of a note that is not fresh: handed back, not made.
        if (was === undefined && now() - (n.createdAt || 0) > NODE_AT_FRESH_MS) {
          seen.set(n.id, key);
          continue;
        }
        if (w === undefined) {
          try {
            w = opts.where();
          } catch {
            w = null;
          }
        }
        // No canvas view of its page yet: not seen, so a later change asks.
        if (!w || w.page !== n.page) continue;
        seen.set(n.id, key);
        const { doc, frame } = w;
        const id = n.id;
        let x = n.x;
        let y = n.y;
        try {
          // The overlay's spot is relative to the frame's border box; the
          // workbench wants its own viewport.
          x -= frame.clientLeft || 0;
          y -= frame.clientTop || 0;
        } catch {
          /* a frame we cannot measure: its box is its viewport */
        }
        const p: Promise<void> = opts
          .ask(doc, x, y)
          .catch(() => null)
          .then((node) => land(id, key, node))
          .finally(() => {
            if (inflight.get(id) === p) inflight.delete(id);
          });
        inflight.set(id, p);
      }
    },
    settled(ids) {
      const ps: Promise<void>[] = [];
      for (const id of ids) {
        const p = inflight.get(id);
        if (p) ps.push(p);
      }
      if (!ps.length) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        void Promise.all(ps).then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}
