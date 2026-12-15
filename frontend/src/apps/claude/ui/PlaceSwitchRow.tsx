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
import { useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

import ContextMenu, { type MenuEntry } from "@platform/ui/ContextMenu";

export type PlaceSwitchVariant = "always" | "composer" | "panel" | "quiet";

const KEY = "fr.placeSwitchRow.variant";
const VARIANTS: { id: PlaceSwitchVariant; label: string }[] = [
  { id: "always", label: "Always show" },
  { id: "composer", label: "Show while typing in the composer" },
  { id: "panel", label: "Show while the side panel has focus" },
  { id: "quiet", label: "Always show, accent while the side panel has focus" },
];
const listeners = new Set<() => void>();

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
  /** The chat's own place, as one `folder/file` door (PlaceTags `joined`). */
  place: ReactNode;
  /** The active tab's place by name — null on a page with no place of its own
   *  (Home, Tasks, Bots…), where the new task still opens on the default
   *  folder but the row does not name it (Akshil, 2026-12-15). */
  here: string | null;
  /** Opens a new chat on the active tab's place (the panel's Claude home),
   *  carrying the words in this box. */
  onNewTask: () => void;
}

export function PlaceSwitchRow({ place, here, onNewTask }: PlaceSwitchRowProps) {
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
  // line … truncation also helps"): the pill and the tab's name give width,
  // the words and the action never wrap.
  return (
    <div
      className={`c-place-switch is-${variant}`}
      role="note"
      data-testid="place-switch-row"
      onContextMenu={onContextMenu}
      // A press anywhere on the row keeps the keyboard where it is: the box
      // keeps its focus (the "composer" variant hides the row on blur), and
      // the pill and the action still answer their click.
      onMouseDown={(e) => e.preventDefault()}
    >
      <span className="c-place-switch-words">This task is for</span>
      {/* The full stop hugs the pill (no gap between them). */}
      <span className="c-place-switch-seat">
        {place}
        <span className="c-place-switch-words">.</span>
      </span>
      <span className="c-place-switch-words">Create</span>
      <button type="button" className="c-place-switch-new" onClick={onNewTask}>
        + New Task
      </button>
      {here ? (
        <>
          <span className="c-place-switch-words">in</span>
          <span className="c-place-switch-here">{here}</span>
        </>
      ) : null}
      {menu ? <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}
