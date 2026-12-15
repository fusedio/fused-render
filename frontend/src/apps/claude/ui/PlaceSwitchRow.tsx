// THE CHAT IS FOR ANOTHER PLACE (D1689; Akshil, 2026-12-15: "users think another
// chat is open when they switch tab and talk and then find out they were
// talking to another session"). The right panel's chat stays on its task when
// the tab on the left moves to another place, so its composer says so in its
// first row — "This task is for [folder/file]. Create + New Task in <tab's
// place>" — and the card grows from the top; the box and the tool row stay put.
//
// WHEN THE ROW SHOWS is a trial (owner, same day: "try out variants like
// hiding it unless we click on composer … or when focus on right sidebar then
// it becomes active"): a right-click on the row picks one, kept in this
// browser (`localStorage`), read by every panel chat at once.
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

import { Info, TriangleAlert } from "lucide-react";

import ContextMenu, { type MenuEntry } from "@platform/ui/ContextMenu";
import { MidName } from "@shell/claude-rail/PlaceTags";

export type PlaceSwitchVariant = "always" | "composer" | "panel" | "quiet";

const KEY = "fr.placeSwitchRow.variant";
const VARIANTS: { id: PlaceSwitchVariant; label: string }[] = [
  { id: "always", label: "Always show" },
  { id: "composer", label: "Show while typing in the composer" },
  { id: "panel", label: "Show while the side panel has focus" },
  { id: "quiet", label: "Always show, accent while the side panel has focus" },
];
const listeners = new Set<() => void>();
/** The row's rungs (composer.css `[data-rung]`): 0 the whole sentence, 1 "Task
 *  for [pill]. + New Task in X", 2 "⚠ [pill]. + New Task", 3 the pill's file
 *  alone. */
const RUNGS = 4;

function readVariant(): PlaceSwitchVariant {
  try {
    const v = window.localStorage.getItem(KEY);
    return VARIANTS.some((x) => x.id === v) ? (v as PlaceSwitchVariant) : "always";
  } catch {
    return "always";
  }
}

function writeVariant(v: PlaceSwitchVariant): void {
  try {
    window.localStorage.setItem(KEY, v);
  } catch {
    /* private mode: this mount's choice only */
  }
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) fn();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

export function usePlaceSwitchVariant(): PlaceSwitchVariant {
  return useSyncExternalStore(subscribe, readVariant, () => "always");
}

export interface PlaceSwitchRowProps {
  /** `place`: another place than the tab's — the warning. `where`: the same
   *  place, another part of it (a node, a file, the whole) — the quiet note. */
  tone: "place" | "where";
  /** The chat's own place, as one `folder/file` door (PlaceTags `joined`). */
  place: ReactNode;
  /** The chat's place in full, for the row's hint. */
  placePath: string;
  /** The active tab's place by name — null on a page with no place of its own
   *  (Home, Tasks, Bots…), where the new task still opens on the default
   *  folder but the row does not name it (Akshil, 2026-12-15). */
  here: string | null;
  /** Opens a new chat on the active tab's place (the panel's Claude home),
   *  carrying the words in this box. */
  onNewTask: () => void;
}

export function PlaceSwitchRow({ tone, place, placePath, here, onNewTask }: PlaceSwitchRowProps) {
  const variant = usePlaceSwitchVariant();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const items: MenuEntry[] = VARIANTS.map((v) => ({
    label: v.label,
    active: v.id === variant,
    onClick: () => writeVariant(v.id),
  }));
  const onContextMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY });
  };
  // ONE LINE, ALWAYS (Akshil, 2026-12-15: "should be one line only, never two
  // line"), and A LADDER WHEN IT IS SHORT OF ROOM ("think about how we can
  // break it into pieces … hover click … to show parts of information when
  // space is less"): the panel's width picks the rung (container queries,
  // composer.css) — the words go first ("This task is for" → "Task for", then
  // "Create"), then "in <place>" (it moves into the action's hint), then the
  // pill's folder half; the names cut in the middle and never below a few
  // letters. Whatever a rung leaves out, the row's hint says whole, at once.
  const whereNew = here ?? "the default folder";
  // WHAT A SHORT RUNG LEAVES OUT, in plain words (Akshil, 2026-12-15: "on
  // hover very simple worded tooltip that shows the message we intended but
  // couldn't show because of less space"): on the warning mark, and on the
  // row itself.
  const chatName = placePath.replace(/\/+$/, "").split("/").pop() || placePath;
  // The quiet tone (same place, another part of it) says so as gently.
  const plain =
    tone === "where"
      ? `This chat is for ${chatName}, not what you have open. + New Task starts one in ${here ?? "Fused"}.`
      : `This chat is for ${chatName}, not the tab you're on. + New Task starts one in ${here ?? "Fused"}.`;
  // THE RUNG IS MEASURED, NOT GUESSED FROM THE WIDTH: two short names fit the
  // whole sentence in a narrow panel, two long ones do not in a wide one. On
  // every resize (and new names) the row tries each rung from the fullest,
  // with nothing allowed to shrink below its cap (`is-measuring`), and keeps
  // the first that fits; the last rung always stands, its names cut in the
  // middle. Written straight to the DOM, before paint: no re-render, no jump.
  const rowRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const row = rowRef.current;
    const line = row?.firstElementChild as HTMLElement | null;
    if (!row || !line) return;
    const fit = () => {
      row.classList.add("is-measuring");
      let rung = 0;
      for (; rung < RUNGS; rung += 1) {
        row.dataset.rung = String(rung);
        if (line.scrollWidth <= line.clientWidth + 1) break;
      }
      row.dataset.rung = String(Math.min(rung, RUNGS - 1));
      row.classList.remove("is-measuring");
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let last = row.clientWidth;
    const ro = new ResizeObserver(() => {
      if (row.clientWidth === last) return;
      last = row.clientWidth;
      fit();
    });
    ro.observe(row);
    return () => ro.disconnect();
    // …and on a change of tone: the quiet one is a size smaller (Bugbot on
    // #3005).
  }, [placePath, here, tone]);
  return (
    <div
      ref={rowRef}
      className={`c-place-switch is-${variant} tone-${tone}`}
      data-rung="0"
      role="note"
      aria-label={`This task is for ${placePath}. Create a new task in ${whereNew}.`}
      data-hint={plain}
      data-testid="place-switch-row"
      onContextMenu={onContextMenu}
      // A press anywhere on the row keeps the keyboard where it is: the box
      // keeps its focus (the "composer" variant hides the row on blur), and
      // the pill and the action still answer their click.
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="c-place-switch-line">
        <span className="c-place-switch-icon" data-hint={plain} aria-hidden="true">
          {tone === "where" ? <Info size={14} strokeWidth={2} /> : <TriangleAlert size={14} strokeWidth={2} />}
        </span>
        <span className="c-place-switch-words is-long">This task is for</span>
        <span className="c-place-switch-words is-short">Task for</span>
        {/* The full stop hugs the pill (no gap between them). */}
        <span className="c-place-switch-seat">
          {place}
          <span className="c-place-switch-words">.</span>
        </span>
        <span className="c-place-switch-words is-create">Create</span>
        <button type="button" className="c-place-switch-new" onClick={onNewTask} data-hint={`New task in ${whereNew}`}>
          + New Task
        </button>
        {here ? (
          <span className="c-place-switch-in">
            <span className="c-place-switch-words">in</span>
            <span className="c-place-switch-here">
              <MidName name={here} />
            </span>
          </span>
        ) : null}
      </div>
      {menu ? <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}
