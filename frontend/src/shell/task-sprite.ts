// THE TASK ICON SPRITE, IN THE DOCUMENT (owner, 2026-12-03: "when I turn the
// flag on/off it flickers").
//
// A task's face (task-icons.ts) is drawn as `<use href="task-icons.svg#ti-…">`
// — an EXTERNAL reference into one 460 KB file of 299 symbols. The browser
// fetches that file the first time a face is drawn, and until it has it the
// `<use>` draws nothing: a face ring is then only its corner mark (the green
// unread dot, schedule.css `.schedule-ring--glyph`). On a reload the file is
// asked for late — after the frames of every open tab have taken WebKit's six
// connections, and revalidated each time (it is not under the immutable
// `assets/` prefix: fused_render/server/common.py) — so the Claude rail
// painted a column of small green dots at ~350 ms and turned them into faces
// at ~600 ms.
//
// So the boot (main.tsx) asks for the file FIRST, before the config and the
// frames, and puts its symbols into this document once (a 0×0 svg at the end
// of <body>). From then on a face is a LOCAL reference (`#ti-…`,
// task-icons.ts `taskIconHref`), which draws in the same paint as its ring.
// The rail holds its rings until the sprite is in (`useTaskSpriteSettled`),
// so a reload shows them once, as faces — bounded, so a slow or failed read
// costs the old two steps, never the rings.
//
// Where it cannot be inlined (no DOMParser — a test runtime — or a failed
// read) the reference stays external, exactly as before.
import { useEffect, useState } from "react";

// The sprite sits in frontend/public, so Vite copies it next to the shell
// bundle: under `base` (/static/shell-dist/ packaged, the dev server's root
// in dev) — the same resolution the favicon uses (platform/lib/hooks.ts).
export const TASK_ICON_SPRITE = `${import.meta.env.BASE_URL}task-icons.svg`;

/** How long a waiter (the rail's rings) waits for the sprite before drawing
 *  without it: past the ~600 ms a busy reload measured, short enough that a
 *  wedged read never reads as rings missing. */
export const TASK_SPRITE_WAIT_MS = 1200;

type State = "idle" | "loading" | "inline" | "external";
let state: State = "idle";
/** The wait is over (the sprite settled, or `TASK_SPRITE_WAIT_MS` passed). */
let waitOver = false;
const listeners = new Set<() => void>();

function release(): void {
  if (waitOver) return;
  waitOver = true;
  for (const l of [...listeners]) l();
}

/** The sprite's symbols, appended to this document; false when the text is not
 *  the sprite (an error page, a parse failure). */
export function inlineSprite(text: string, doc: Document = document): boolean {
  try {
    const parsed = new DOMParser().parseFromString(text, "image/svg+xml");
    const root = parsed.documentElement;
    if (!root || root.nodeName.toLowerCase() !== "svg") return false;
    if (parsed.getElementsByTagName("parsererror").length > 0) return false;
    if (!root.querySelector("symbol")) return false;
    const svg = doc.importNode(root, true) as unknown as SVGSVGElement;
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("data-task-sprite", "");
    // Not `display: none`: a symbol's clip paths (26 of the faces have one)
    // stop resolving in some engines when their svg is not rendered.
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
    (doc.body ?? doc.documentElement).appendChild(svg);
    return true;
  } catch {
    return false;
  }
}

/** Ask for the sprite and inline it — once per document; later calls are
 *  no-ops. Called by the boot for the top document, and by the first waiter
 *  anywhere else (an embed's own rail). */
export function loadTaskSprite(): void {
  if (state !== "idle") return;
  if (typeof document === "undefined" || typeof DOMParser === "undefined" || typeof fetch !== "function") {
    state = "external";
    release();
    return;
  }
  state = "loading";
  const bound = setTimeout(release, TASK_SPRITE_WAIT_MS);
  fetch(TASK_ICON_SPRITE)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then(
      (text) => {
        state = inlineSprite(text) ? "inline" : "external";
      },
      () => {
        state = "external";
      },
    )
    .finally(() => {
      clearTimeout(bound);
      release();
    });
}

/** Are the symbols in this document (so a face may be a local reference)? */
export function taskSpriteInline(): boolean {
  return state === "inline";
}

/** May a waiter draw now: the sprite is in, or will not be, or the wait is
 *  over. */
export function taskSpriteSettled(): boolean {
  return waitOver;
}

/** `taskSpriteSettled`, followed — and the read started if nobody has. */
export function useTaskSpriteSettled(): boolean {
  const [settled, setSettled] = useState(() => {
    loadTaskSprite();
    return waitOver;
  });
  useEffect(() => {
    if (waitOver) {
      setSettled(true);
      return;
    }
    const on = () => setSettled(true);
    listeners.add(on);
    return () => {
      listeners.delete(on);
    };
  }, []);
  return settled;
}

/** Test seam: back to a document that has not asked. */
export function resetTaskSpriteForTests(): void {
  state = "idle";
  waitOver = false;
  listeners.clear();
}
