// A STREAMED TAB (SPEC §58 BT-38, D1812): the page of a Chrome-backed browser tab,
// drawn in the tab's own slot. Where a native host lays a web view over the
// slot, this server's headless Chrome sends its frames here, and what the
// person does here goes to it as DevTools input. Mounted by BrowserPage only
// where the host streams (`WorkspaceBrowserApi.stream`).
//
// The bots' live view (apps/bots LiveView) is the same trick over a bot's tab;
// its pure half is used as it is (lib/live.ts: the key table, click counting;
// lib/live-probes.ts: what is under the pointer). Its socket and wiring are not:
// those are bound to the bots' store and to taking over.
//
// - FRAMES are painted on a canvas and each is acknowledged once painted: the
//   next comes only then, so a slow browser sees fewer, never late ones.
// - KEYS go to a hidden textarea (only an editable element composes dead keys
//   and IMEs). The shell's own shortcuts are taken in the capture phase
//   before it (⌘L, zoom, ⌘T), as in every page of the app.
// - WHAT HEADLESS CHROME NEVER PAINTS is drawn here: a select's menu, date and
//   colour pickers, the right-click menu, dialogs, sign-in prompts, the file
//   chooser (the person's own browser's, the files uploaded to this server).
// - COPY: headless Chrome's clipboard is its own, so what a press here made
//   the page copy is written to the person's.
import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import { BTN, CDP_MODS, heldButton, keyAction, nextDown, type KeyAction, type LastDown } from "@apps/bots/lib/live";
import { CTX_PROBE, HIT_PROBE, SEL_TEXT_PROBE, SET_VALUE } from "@apps/bots/lib/live-probes";
import { TOKEN_PROTOCOL, type ChromeStreamAt } from "@platform/lib/browser-chrome";
import { displayName } from "@platform/lib/flavor";
import { isMac } from "@platform/lib/platform";
import { cn } from "@platform/lib/utils";
import { Button } from "@platform/shadcn/ui/button";
import { Checkbox } from "@platform/shadcn/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@platform/shadcn/ui/dialog";
import { Input } from "@platform/shadcn/ui/input";
import { Label } from "@platform/shadcn/ui/label";
import ContextMenu, { type MenuEntry } from "@platform/ui/ContextMenu";
import { DIALOG_CLASS, FOOTER_CLASS, HEADER_CLASS, POPOVER_SIZE } from "@platform/ui/dialog-shell";
import { answersAsk, askTitle, copiedOf, type Copied, cursorOf, cutHit, cutPointed, hitOf, isExternalLink, navKey, pagePoint, pointedOf, readFrame, selectionOf, selectionProbe, type FrameHead, type PageAsk } from "./chrome-stream-lib";

/** How often the pointer's shape is asked of the page while it moves. */
const CURSOR_MS = 80;
/** After a press, when to look whether the page copied something (a site's
 *  Copy button may fetch first). */
const COPY_LOOKS_MS = [120, 500, 1200];
const SAVED_MS = 5000;
/** How long the stream may be gone before the tab says so (a reconnect takes
 *  less). */
const AWAY_MS = 1500;
const CURSOR_PROBE = (x: number, y: number) => `(() => { const el = document.elementFromPoint(${x}, ${y}); if (!el) return "default";
  const c = getComputedStyle(el).cursor; if (c !== "auto") return /^[a-z-]+$/.test(c) ? c : c.split(",").pop().trim();
  if (/^(INPUT|TEXTAREA)$/.test(el.tagName)) return "text";
  const r = document.caretRangeFromPoint && document.caretRangeFromPoint(${x}, ${y}); const n = r && r.startContainer;
  if (!n || n.nodeType !== 3 || !el.contains(n) || getComputedStyle(el).userSelect === "none") return "default";
  r.selectNodeContents(n); return [...r.getClientRects()].some((b) => ${x} >= b.left && ${x} <= b.right && ${y} >= b.top && ${y} <= b.bottom) ? "text" : "default"; })()`;
const COPIED_PROBE = `(() => { const f = window[Symbol.for("fused.copy")]; return f ? f() : null; })()`;

type Menu = { x: number; y: number; items: MenuEntry[]; keys: boolean };
type Picker = { type: string; value: string; left: number; top: number; width: number; height: number };

export interface ChromeStreamHandle {
  /** The keyboard to the page. */
  focus(): void;
}

interface Props {
  /** The stream now; null while the window is not connected. */
  stream: () => ChromeStreamAt | null | undefined;
  /** The page's picture stands in for it (a comment round). */
  hidden: boolean;
  onNav: (step: "back" | "forward" | "reload") => void;
  canBack: boolean;
  canForward: boolean;
}

/** One tab's socket: frames in, DevTools calls out and their answers. */
class Link {
  private ws: WebSocket | null = null;
  private timer = 0;
  private wait = 60;
  private n = 0;
  private over = false;
  private waiting = new Map<number, (r: unknown) => void>();

  constructor(
    private readonly where: () => ChromeStreamAt | null | undefined,
    private readonly onFrame: (buf: ArrayBuffer) => void,
    private readonly onMessage: (m: { t: string } & Record<string, unknown>) => void,
  ) {
    this.open();
  }

  private open = (): void => {
    if (this.over) return;
    const at = this.where();
    if (!at) {
      this.timer = window.setTimeout(this.open, 60);
      return;
    }
    const ws = new WebSocket(at.url, TOKEN_PROTOCOL + at.token);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      this.wait = 60;
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      if (typeof e.data !== "string") return this.onFrame(e.data as ArrayBuffer);
      const m = JSON.parse(e.data) as { t: string } & Record<string, unknown>;
      if (m.t !== "reply") return this.onMessage(m);
      this.waiting.get(m.n as number)?.(m.r);
      this.waiting.delete(m.n as number);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      for (const done of this.waiting.values()) done(null);
      this.waiting.clear();
      this.onMessage({ t: "closed" });
      this.timer = window.setTimeout(this.open, this.wait);
      this.wait = Math.min(2000, this.wait * 2);
    };
  };

  send(m: object): void {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  cdp(m: string, p: object): void {
    this.send({ t: "cdp", m, p });
  }

  /** An expression's value in the page, UNCHECKED (chrome-stream-lib does);
   *  null when it has none. In a world of the app's own, where the page's
   *  scripts change nothing; `main`: in the page's. */
  async eval(js: string, main = false): Promise<unknown> {
    if (this.ws?.readyState !== 1) return null;
    const n = ++this.n;
    const r = await new Promise<unknown>((resolve) => {
      const t = window.setTimeout(() => {
        this.waiting.delete(n);
        resolve(null);
      }, 2000);
      this.waiting.set(n, (v) => {
        window.clearTimeout(t);
        resolve(v);
      });
      this.send({ t: "eval", n, js, main });
    });
    return (r as { value?: unknown } | null)?.value ?? null;
  }

  close(): void {
    this.over = true;
    window.clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }
}

/** Text to the person's clipboard. `later`: known only once the page
 *  answered — given as a promise, so a browser that ties the write to the key
 *  press itself (Safari) still takes it. */
function toClipboard(later: Promise<string | null>): Promise<boolean> {
  const blob = later.then((t) => {
    if (!t) throw new Error("nothing copied");
    return new Blob([t], { type: "text/plain" });
  });
  blob.catch(() => {});
  const plain = () => later.then((t) => (t && navigator.clipboard ? navigator.clipboard.writeText(t).then(() => true) : false)).catch(() => false);
  try {
    return navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]).then(() => true, () => false);
  } catch {
    return plain();
  }
}

const TOO_LONG = "That is too much text to copy at once";
const NOT_COPIED = "Couldn't copy that";

export const ChromeStream = forwardRef<ChromeStreamHandle, Props>(function ChromeStream({ stream, hidden, onNav, canBack, canForward }, ref) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const keysRef = useRef<HTMLTextAreaElement>(null);
  const filesRef = useRef<HTMLInputElement>(null);
  const link = useRef<Link | null>(null);
  const head = useRef<FrameHead | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [asks, setAsks] = useState<PageAsk[]>([]);
  const [saved, setSaved] = useState<string | null>(null);
  // The stream ended and has not come back: the picture is an old one, and says so.
  const [away, setAway] = useState(false);
  const awayTimer = useRef(0);
  const live = useRef({ onNav, canBack, canForward });
  live.current = { onNav, canBack, canForward };

  // Taking the keyboard can make this window hear its own `focus`, whose
  // answer is to hand the keyboard here again (BrowserPage `decide`), in the
  // same call: once is enough.
  const focusing = useRef(false);
  const focus = useCallback(() => {
    const keys = keysRef.current;
    if (!keys || focusing.current || (document.activeElement === keys && document.hasFocus())) return;
    focusing.current = true;
    try {
      keys.focus({ preventScroll: true });
    } finally {
      focusing.current = false;
    }
  }, []);
  useImperativeHandle(ref, () => ({ focus }), [focus]);

  // THE STREAM.
  useEffect(() => {
    let painting: Promise<void> = Promise.resolve();
    const l = new Link(
      stream,
      (buf) => {
        const f = readFrame(buf);
        if (!f) return;
        painting = painting.then(async () => {
          try {
            const pic = await createImageBitmap(new Blob([f.jpeg], { type: "image/jpeg" }));
            const canvas = canvasRef.current;
            if (canvas) {
              if (canvas.width !== pic.width || canvas.height !== pic.height) {
                canvas.width = pic.width;
                canvas.height = pic.height;
              }
              // At the page's own size, never stretched to a slot that has
              // moved on meanwhile.
              canvas.style.width = `${f.head.w * f.head.z}px`;
              canvas.style.height = `${f.head.h * f.head.z}px`;
              canvas.getContext("2d", { alpha: false })?.drawImage(pic, 0, 0);
              head.current = f.head;
              window.clearTimeout(awayTimer.current);
              setAway(false);
            }
            pic.close();
          } catch {
            /* a frame cut short: the next one paints */
          }
          l.send({ t: "ack", s: f.head.s });
        });
      },
      (m) => {
        if (m.t === "ask") {
          const ask = m as unknown as PageAsk;
          setAsks((was) => [...was.filter((a) => a.key !== ask.key), ask]);
        } else if (m.t === "unask") setAsks((was) => was.filter((a) => a.key !== m.key));
        else if (m.t === "closed") {
          setAsks([]);
          setMenu(null);
          setPicker(null);
          window.clearTimeout(awayTimer.current);
          awayTimer.current = window.setTimeout(() => setAway(true), AWAY_MS);
        } else if (m.t === "download") setSaved(m.ok ? `Saved ${String(m.name)} to Downloads` : `Couldn't download ${String(m.name)}`);
        else if (m.t === "event") onPageEvent.current(String(m.m), m.p as Record<string, unknown>);
      },
    );
    link.current = l;
    return () => {
      link.current = null;
      window.clearTimeout(awayTimer.current);
      l.close();
    };
  }, []);
  const onPageEvent = useRef<(method: string, p: Record<string, unknown>) => void>(() => {});

  useEffect(() => {
    if (!saved) return;
    const t = window.setTimeout(() => setSaved(null), SAVED_MS);
    return () => window.clearTimeout(t);
  }, [saved]);

  // INPUT. A left press first asks what is under it (a closed select opens a
  // menu of ours, never Chrome's unseen one), so presses are a chain and what
  // follows waits its turn: nothing reaches the page out of order.
  useEffect(() => {
    const stage = stageRef.current;
    const keys = keysRef.current;
    if (!stage || !keys) return;
    const cdp = (m: string, p: object) => link.current?.cdp(m, p);
    const ask = (js: string, main?: boolean): Promise<unknown> => link.current?.eval(js, main) ?? Promise.resolve(null);
    const copied = () => ask(COPIED_PROBE, true).then(copiedOf);
    const setValue = (v: string) => void ask(SET_VALUE(v, true));
    const where = (e: MouseEvent) => {
      const r = stage.getBoundingClientRect();
      return pagePoint(e.clientX - r.left, e.clientY - r.top, head.current);
    };
    const mouse = (type: string, p: { x: number; y: number }, e: MouseEvent, extra: object = {}) =>
      cdp("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, modifiers: CDP_MODS(e), buttons: e.buttons, ...extra });
    const sendKey = (a: KeyAction) => {
      if (a?.kind === "key") cdp("Input.dispatchKeyEvent", a.params);
      else if (a?.kind === "insert") cdp("Input.insertText", { text: a.text });
    };
    let queue: Promise<void> = Promise.resolve();
    const inTurn = (f: () => void | Promise<void>) => {
      queue = queue.then(f).catch(() => {});
    };
    /** A select or a picker at `p` (null: the one with the keyboard) → ours. */
    const openHit = async (p: { x: number; y: number } | null): Promise<boolean> => {
      const r = stage.getBoundingClientRect();
      const hit = hitOf(await ask(cutHit(HIT_PROBE(p ? `document.elementFromPoint(${p.x}, ${p.y})` : "document.activeElement"))), head.current?.z ?? 1, r);
      if (!hit || (!p && hit.kind !== "select")) return false;
      const box = hit.box;
      if (hit.kind === "picker") {
        setPicker({ type: hit.type, value: hit.value, ...box });
        return true;
      }
      setMenu({
        x: r.left + box.left,
        y: r.top + box.top + box.height,
        keys: true,
        items: hit.opts.map((o) => ({
          label: o.t || "\u00a0",
          active: o.s,
          disabled: o.d,
          onClick: () => setValue(o.v),
        })),
      });
      return true;
    };
    const openContext = async (p: { x: number; y: number }, e: MouseEvent) => {
      const info = pointedOf(await ask(cutPointed(CTX_PROBE(p))));
      const items: MenuEntry[] = [
        { label: "Back", disabled: !live.current.canBack, onClick: () => live.current.onNav("back") },
        { label: "Forward", disabled: !live.current.canForward, onClick: () => live.current.onNav("forward") },
        { label: "Reload", onClick: () => live.current.onNav("reload") },
      ];
      const href = info.href;
      if (href) {
        items.push("separator", { label: "Open link in new tab", onClick: () => link.current?.send({ t: "open", url: href }) }, { label: "Copy link address", onClick: () => void toClipboard(Promise.resolve(href)) });
      }
      if (info.sel || info.long || info.edit) items.push("separator");
      if (info.long) items.push({ label: "Copy", onClick: () => setSaved(TOO_LONG) });
      else if (info.sel) {
        items.push({ label: "Copy", onClick: () => void toClipboard(Promise.resolve(info.sel)).then((ok) => ok || setSaved(NOT_COPIED)) });
      }
      if (info.edit) {
        items.push({
          label: "Paste",
          onClick: () => void navigator.clipboard?.readText().then((text) => text && cdp("Input.insertText", { text }), () => {}),
        });
      }
      setMenu({ x: e.clientX, y: e.clientY, items, keys: false });
    };

    // --- pointer
    let last: LastDown = { t: 0, x: 0, y: 0, n: 0 };
    let press: { sent: boolean; button: string; n: number; copied: Promise<Copied | null> } | null = null;
    let drag: { data: unknown; entered: boolean } | null = null;
    let at = { x: 0, y: 0 };
    let move: { p: { x: number; y: number }; e: MouseEvent } | null = null;
    let wheel: { p: { x: number; y: number }; e: WheelEvent; dx: number; dy: number } | null = null;
    let shapeAt = 0;
    const shape = (p: { x: number; y: number }) => {
      const now = performance.now();
      if (press || now - shapeAt < CURSOR_MS) return;
      shapeAt = now;
      void ask(CURSOR_PROBE(p.x, p.y)).then((v) => {
        const c = cursorOf(v);
        if (c) stage.style.cursor = c;
      });
    };
    let shapeTimer = 0;
    const onMove = (e: MouseEvent) => {
      const p = where(e);
      if (!p) return;
      at = p;
      const first = !move;
      move = { p, e };
      if (!first) return;
      requestAnimationFrame(() => {
        const m = move;
        move = null;
        if (!m) return;
        inTurn(() => {
          // Chrome starts a drag only from moves naming the held button.
          const held = press ? m.e.buttons : 0;
          mouse("mouseMoved", m.p, m.e, { button: heldButton(held), buttons: held });
          if (!drag) return;
          cdp("Input.dispatchDragEvent", { type: drag.entered ? "dragOver" : "dragEnter", x: m.p.x, y: m.p.y, data: drag.data, modifiers: CDP_MODS(m.e) });
          drag.entered = true;
        });
        shape(m.p);
        window.clearTimeout(shapeTimer);
        shapeTimer = window.setTimeout(() => shape(at), CURSOR_MS);
      });
    };
    const onDown = (e: MouseEvent) => {
      const p = where(e);
      if (!p) return;
      e.preventDefault();
      keys.focus({ preventScroll: true });
      setMenu(null);
      setPicker(null);
      at = p;
      last = nextDown(last, performance.now(), p);
      const rec = { sent: false, button: BTN[e.button] || "left", n: last.n, copied: e.button === 0 ? copied() : Promise.resolve(null) };
      press = rec;
      inTurn(async () => {
        if (e.button === 0 && rec.n === 1 && (await openHit(p))) return;
        mouse("mousePressed", p, e, { button: rec.button, clickCount: rec.n });
        rec.sent = true;
        if (e.button === 2) void openContext(p, e);
      });
    };
    // Matched to our press, so a release anywhere ends it.
    const onUp = (e: MouseEvent) => {
      const rec = press;
      if (!rec) return;
      press = null;
      const p = where(e) ?? at;
      inTurn(() => {
        const d = drag;
        drag = null;
        if (!rec.sent) return;
        if (d) {
          if (!d.entered) cdp("Input.dispatchDragEvent", { type: "dragEnter", x: p.x, y: p.y, data: d.data, modifiers: CDP_MODS(e) });
          cdp("Input.dispatchDragEvent", { type: "drop", x: p.x, y: p.y, data: d.data, modifiers: CDP_MODS(e) });
        }
        mouse("mouseReleased", p, e, { button: rec.button, clickCount: rec.n });
        if (rec.button === "left") void mirrorCopy(rec.copied);
      });
    };
    const mirrorCopy = async (before: Promise<Copied | null>) => {
      const was = await before;
      if (!was) return;
      for (const ms of COPY_LOOKS_MS) {
        await new Promise((r) => window.setTimeout(r, ms));
        const now = await copied();
        if (now && now.n > was.n) return now.long ? setSaved(TOO_LONG) : void toClipboard(Promise.resolve(now.text));
      }
    };
    onPageEvent.current = (method, p) => {
      if (method !== "Input.dragIntercepted") return;
      if (press) drag = { data: p.data, entered: false };
      else cdp("Input.dispatchDragEvent", { type: "dragCancel", x: at.x, y: at.y, data: p.data });
    };
    const onWheel = (e: WheelEvent) => {
      const p = where(e);
      if (!p) return;
      e.preventDefault();
      if (e.ctrlKey) return; // a pinch: the page's zoom is ⌘+ / ⌘−
      const unit = e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? stage.clientHeight : 1;
      if (wheel) {
        wheel = { p, e, dx: wheel.dx + e.deltaX * unit, dy: wheel.dy + e.deltaY * unit };
        return;
      }
      wheel = { p, e, dx: e.deltaX * unit, dy: e.deltaY * unit };
      requestAnimationFrame(() => {
        const w = wheel;
        wheel = null;
        if (w) mouse("mouseWheel", w.p, w.e, { deltaX: w.dx, deltaY: w.dy });
      });
    };
    const onContext = (e: MouseEvent) => e.preventDefault();

    // --- keyboard
    let composed = { text: "", t: 0 };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const down = e.type === "keydown";
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (mod && !e.altKey && k === "v") return; // the paste event carries the text
      if (e.isComposing || e.keyCode === 229 || e.key === "Dead" || e.key === "Process") return;
      if (e.key === composed.text && performance.now() - composed.t < 100) return e.preventDefault(); // a composition's echo
      const step = navKey(e, isMac);
      if (step) {
        e.preventDefault();
        if (down && !e.repeat) live.current.onNav(step);
        return;
      }
      // The browser's own window keys (new tab, close, find…) stay its own.
      if (mod && !e.altKey && !["a", "c", "x", "z", "y", "b", "i", "u", "k", "enter", "backspace", "delete", "home", "end", "arrowleft", "arrowright", "arrowup", "arrowdown", "/", "meta", "control", "shift"].includes(k)) return;
      e.preventDefault();
      if (down && !mod && !e.altKey && [" ", "Enter", "ArrowDown", "ArrowUp"].includes(e.key)) {
        inTurn(async () => {
          if (!(await openHit(null))) sendKey(keyAction(e));
        });
        return;
      }
      if (down && mod && !e.altKey && (k === "c" || k === "x")) {
        // Read, and for a cut DELIVERED, before the key: a cut takes the text
        // out of the page, so nothing is cut that did not reach the clipboard.
        // An editor that keeps its own selection shows none to read: its own
        // copy handler says what it put there, after the key.
        const cut = k === "x";
        const say = (line: string) => setSaved(cut ? `${line}, so nothing was cut` : line);
        let done: (t: string | null) => void = () => {};
        const written = toClipboard(new Promise<string | null>((r) => (done = r)));
        inTurn(async () => {
          const was = await copied();
          const sel = selectionOf(await ask(selectionProbe(SEL_TEXT_PROBE)));
          if (!sel || sel.long) {
            done(null);
            return say(sel ? TOO_LONG : NOT_COPIED);
          }
          if (cut && sel.t) {
            done(sel.t);
            if (!(await written)) return say(NOT_COPIED);
          }
          sendKey(keyAction(e));
          const now = await copied();
          const own = now && now.n > (was?.n ?? 0) ? now : null;
          if (cut && sel.t) {
            if (own?.text && own.text !== sel.t) void toClipboard(Promise.resolve(own.text));
            return;
          }
          const got = own?.text || sel.t;
          done(got || null);
          if (own?.long) setSaved(TOO_LONG);
          else if (got && !(await written)) setSaved(NOT_COPIED);
        });
        return;
      }
      inTurn(() => sendKey(keyAction(e)));
    };
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData("text/plain");
      e.preventDefault();
      if (text) inTurn(() => cdp("Input.insertText", { text }));
    };
    const onCompose = (e: CompositionEvent) => {
      if (e.data) {
        const text = e.data;
        composed = { text, t: performance.now() };
        inTurn(() => cdp("Input.insertText", { text }));
      }
      keys.value = "";
    };
    // Whatever else reaches the textarea (a dictation, an autocorrect) is text.
    const onInput = (e: Event) => {
      const ie = e as InputEvent;
      if (ie.isComposing) return;
      if (keys.value && ie.inputType !== "insertCompositionText" && !(performance.now() - composed.t < 100)) {
        const text = keys.value;
        inTurn(() => cdp("Input.insertText", { text }));
      }
      keys.value = "";
    };

    const canvas = canvasRef.current!;
    canvas.addEventListener("mousemove", onMove);
    canvas.addEventListener("mousedown", onDown);
    window.addEventListener("mouseup", onUp);
    canvas.addEventListener("contextmenu", onContext);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    keys.addEventListener("keydown", onKey);
    keys.addEventListener("keyup", onKey);
    keys.addEventListener("paste", onPaste);
    keys.addEventListener("compositionend", onCompose);
    keys.addEventListener("input", onInput);
    return () => {
      window.clearTimeout(shapeTimer);
      window.removeEventListener("mouseup", onUp);
      canvas.removeEventListener("mousemove", onMove);
      canvas.removeEventListener("mousedown", onDown);
      canvas.removeEventListener("contextmenu", onContext);
      canvas.removeEventListener("wheel", onWheel);
      keys.removeEventListener("keydown", onKey);
      keys.removeEventListener("keyup", onKey);
      keys.removeEventListener("paste", onPaste);
      keys.removeEventListener("compositionend", onCompose);
      keys.removeEventListener("input", onInput);
    };
  }, []);

  // WHAT THE PAGE ASKS, one at a time.
  // A dialog first: it holds the page still.
  const ask = asks.find((a) => ["alert", "confirm", "prompt", "beforeunload"].includes(a.kind)) ?? asks[0] ?? null;
  const answer = (a: PageAsk, more: object) => {
    setAsks((was) => was.filter((x) => x.key !== a.key));
    link.current?.send({ t: "answer", key: a.key, ...more });
    focus();
  };
  const pickFiles = (a: PageAsk) => {
    const input = filesRef.current;
    if (!input) return;
    input.multiple = a.multiple === true;
    input.value = "";
    input.click();
  };
  // The press on the page's own file button is this document's too, so the
  // chooser opens at once; where the browser wants a press of its own, the
  // dialog below asks for one.
  const [asked, setAsked] = useState<string | null>(null);
  const filesAsk = ask?.kind === "files" ? ask : null;
  useEffect(() => {
    if (!filesAsk) return setAsked(null);
    if (navigator.userActivation?.isActive === false) return setAsked("dialog");
    setAsked("open");
    pickFiles(filesAsk);
  }, [filesAsk]);
  const filesRefused = () => filesAsk && answer(filesAsk, { ok: false });
  useEffect(() => {
    const input = filesRef.current;
    input?.addEventListener("cancel", filesRefused);
    return () => input?.removeEventListener("cancel", filesRefused);
  });
  const uploadFiles = async (files: FileList | null) => {
    const a = filesAsk;
    const at = stream();
    if (!a || !at || !files?.length) return;
    const q = new URLSearchParams({ v: at.view, key: a.key });
    const body = new FormData();
    for (const f of Array.from(files)) body.append("file", f, f.name);
    // Its field is filled by the server: nothing to answer.
    setAsks((was) => was.filter((x) => x.key !== a.key));
    focus();
    const ok = await fetch(`/api/browser/chrome/files?${q}`, { method: "POST", headers: { "X-Fused": "1", "X-Fused-Window": at.token }, body }).then(
      (r) => r.ok,
      () => false,
    );
    if (!ok) {
      setSaved("Couldn't give the page that file");
      link.current?.send({ t: "answer", key: a.key, ok: false });
    }
  };

  return (
    <div ref={stageRef} className="browser-stream" hidden={hidden}>
      <canvas ref={canvasRef} />
      <textarea ref={keysRef} className="browser-stream-keys" aria-label="Web page" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} tabIndex={-1} />
      <input ref={filesRef} type="file" hidden onChange={(e) => void uploadFiles(e.currentTarget.files)} />
      {picker && (
        <input
          className="browser-stream-picker"
          type={picker.type}
          defaultValue={picker.value}
          aria-label="Pick a value for the page's field"
          autoFocus
          style={{ left: picker.left, top: picker.top, width: picker.width, height: picker.height }}
          ref={(el) => {
            try {
              el?.showPicker?.();
            } catch {
              /* the field still takes typing */
            }
          }}
          onChange={(e) => void link.current?.eval(SET_VALUE(e.currentTarget.value, false))}
          onBlur={() => document.hasFocus() && setPicker(null)}
          onKeyDown={(e) => {
            if (e.key !== "Escape" && e.key !== "Enter") return;
            setPicker(null);
            focus();
          }}
        />
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menu.items}
          autoFocus={menu.keys}
          onClose={() => {
            setMenu(null);
            focus();
          }}
        />
      )}
      {saved && (
        <div className="browser-stream-saved" role="status">
          {saved}
        </div>
      )}
      {away && (
        <div className="browser-stream-away" role="status">
          <div className="browser-note">
            <div className="browser-note-title">Not connected to {displayName()}</div>
            <div className="browser-note-line">This page comes back when it is running again.</div>
          </div>
        </div>
      )}
      {ask && !(ask.kind === "files" && asked !== "dialog") && <AskDialog key={ask.key + (ask.text ?? "")} ask={ask} onAnswer={(more) => answer(ask, more)} onFiles={() => pickFiles(ask)} />}
    </div>
  );
});

/** A dialog of the page's, as a dialog of ours: the site named, its words
 *  plain text. */
function AskDialog({ ask, onAnswer, onFiles }: { ask: PageAsk; onAnswer: (more: object) => void; onFiles: () => void }) {
  const [text, setText] = useState(ask.value ?? "");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [mute, setMute] = useState(false);
  // A key meant for the page must not answer for the site for good: a
  // permission question starts with no button focused.
  const cardId = useId();
  // …nor a click under way as the question appeared (`answersAsk`). One
  // question, one card: the next is mounted anew and waits anew.
  const shownAt = useRef(0);
  const downAt = useRef(0);
  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => (shownAt.current = performance.now()));
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const counts = (e: { detail: number }) => ask.kind !== "permission" || answersAsk(shownAt.current, e.detail === 0 ? performance.now() : downAt.current);
  const refuse = () => onAnswer({ ok: ask.kind === "alert", mute });
  const accept = () => {
    if (ask.kind === "files") return onFiles();
    if (ask.kind === "external" && isExternalLink(ask.url)) window.location.href = ask.url;
    onAnswer({ ok: true, mute, ...(ask.kind === "prompt" ? { text } : {}), ...(ask.kind === "auth" ? { user, password } : {}) });
  };
  const yes = { alert: "OK", confirm: "OK", prompt: "OK", beforeunload: "Leave", auth: "Sign in", external: "Open", files: "Choose file", permission: "Allow" }[ask.kind];
  const words = ask.kind === "external" ? ask.url?.slice(0, 300) : ask.kind === "beforeunload" ? "Changes you made may not be saved." : ask.text;
  return (
    <Dialog open onOpenChange={(open) => !open && refuse()}>
      <DialogContent showCloseButton={false} id={cardId} tabIndex={-1} initialFocus={ask.kind === "permission" ? () => document.getElementById(cardId) : undefined} className={cn(DIALOG_CLASS, POPOVER_SIZE, "max-h-[90vh]")} aria-label={askTitle(ask)}>
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            accept();
          }}
        >
          <DialogHeader className={HEADER_CLASS}>
            <DialogTitle className="break-words">{askTitle(ask)}</DialogTitle>
            {words && <DialogDescription className="max-h-[40vh] overflow-y-auto whitespace-pre-wrap break-words">{words}</DialogDescription>}
          </DialogHeader>
          {(ask.kind === "prompt" || ask.kind === "auth" || ask.again) && (
            <div className="flex flex-col gap-3 px-6 pb-5">
              {ask.kind === "prompt" && <Input autoFocus aria-label="Your answer" value={text} onFocus={(e) => e.currentTarget.select()} onChange={(e) => setText(e.currentTarget.value)} />}
              {ask.kind === "auth" && (
                <>
                  <Input autoFocus aria-label="User name" placeholder="User name" autoComplete="off" value={user} onChange={(e) => setUser(e.currentTarget.value)} />
                  <Input aria-label="Password" placeholder="Password" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.currentTarget.value)} />
                </>
              )}
              {ask.again && (
                <Label className="flex cursor-pointer items-center gap-2.5 text-[13px] font-normal">
                  <Checkbox checked={mute} onCheckedChange={(v) => setMute(v === true)} />
                  Don&apos;t let this page show more dialogs
                </Label>
              )}
            </div>
          )}
          <DialogFooter className={FOOTER_CLASS} onPointerDownCapture={() => (downAt.current = performance.now())}>
            {ask.kind !== "alert" && (
              // Only the two buttons answer for the site for good: closing the dialog refuses this once.
              <Button type="button" variant="outline" onClick={(e) => (ask.kind !== "permission" ? refuse() : counts(e) && onAnswer({ ok: false, no: true }))}>
                {ask.kind === "permission" ? "Don’t Allow" : "Cancel"}
              </Button>
            )}
            <Button type="submit" onClick={(e) => counts(e) || e.preventDefault()} autoFocus={ask.kind !== "prompt" && ask.kind !== "auth" && ask.kind !== "permission"}>
              {yes}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
