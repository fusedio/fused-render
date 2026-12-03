// "WHICH NODE IS AT THIS POINT", asked of the workbench frame (D1574;
// CanvasWorkspace's `requestNodeAt`, protocol at the top of that file):
//   parent → { type: "fused-embed-node-at", req, x, y }
//   iframe → { type: "fused-embed-node-at-done", req, node }
// Only of a workbench whose hello said `nodeAt: true` — an older build never
// answers — re-read on every hello. Several asks may be out at once, each
// matched to its answer by `req`; each settles null after the wait.
import { nodeAtOf, type CanvasNodeAt } from "@apps/claude/ann/node-at";

/** A hit test, answered in a frame; under the asking chat's own wait
 *  (`ann/node-at` NODE_AT_ASK_MS), so this page's null always arrives first. */
export const NODE_AT_WAIT_MS = 400;

export interface EmbedNodeAt {
  /** Every hello from the workbench frame: does this build answer? */
  hello(data: unknown): void;
  /** Ask the frame's window (null: the frame is not up) at `origin`. Null at
   *  once when the build does not answer or the tab is hidden. Never rejects. */
  ask(win: Window | null, origin: string | null, x: number, y: number, hidden: boolean): Promise<CanvasNodeAt | null>;
  /** A `fused-embed-node-at-done` from the workbench frame (the caller checks
   *  its source): settles the ask it names, if still out. */
  answer(data: unknown): void;
}

export function createEmbedNodeAt(opts: { timeoutMs?: number } = {}): EmbedNodeAt {
  const wait = opts.timeoutMs ?? NODE_AT_WAIT_MS;
  const pending = new Map<number, (n: CanvasNodeAt | null) => void>();
  let seq = 0;
  let able = false;
  return {
    hello(data) {
      able = !!data && typeof data === "object" && (data as { nodeAt?: unknown }).nodeAt === true;
    },
    ask(win, origin, x, y, hidden) {
      if (!win || !origin || !able || hidden) return Promise.resolve(null);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return Promise.resolve(null);
      return new Promise<CanvasNodeAt | null>((resolve) => {
        const req = ++seq;
        const settle = (n: CanvasNodeAt | null) => {
          clearTimeout(timer);
          pending.delete(req);
          resolve(n);
        };
        const timer = setTimeout(() => settle(null), wait);
        pending.set(req, settle);
        try {
          win.postMessage({ type: "fused-embed-node-at", req, x, y }, origin);
        } catch {
          settle(null);
        }
      });
    },
    answer(data) {
      const { req, node } = (data ?? {}) as { req?: unknown; node?: unknown };
      const settle = typeof req === "number" ? pending.get(req) : undefined;
      if (settle) settle(nodeAtOf(node));
    },
  };
}
