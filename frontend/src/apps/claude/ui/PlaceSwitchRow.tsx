// THE CHAT IS FOR ANOTHER PLACE (D1689; Akshil, 2026-12-15: "users think another
// chat is open when they switch tab and talk and then find out they were
// talking to another session"). The right panel's chat stays on its task when
// the tab on the left moves to another place, so its composer's first row says
// what the tab shows and offers the two ways out: "Viewing [tab's place]  ⇄
// Switch back  ✎ New task here" (D1709). The card grows from the top; the box and the
// tool row stay put.
//
// WHEN THE ROW SHOWS is a trial (owner, same day: "try out variants like
// hiding it unless we click on composer … or when focus on right sidebar then
// it becomes active"): a right-click on the row picks one, kept in this
// browser (`localStorage`), read by every panel chat at once.
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

import { ArrowLeftRight, SquarePen } from "lucide-react";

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
/** The row's rungs (composer.css `[data-rung]`): 0 `Viewing [chip]` and both
 *  verbs, 1 the verbs alone, 2 `New task` without `here`. */
const RUNGS = 3;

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
  /** `place`: another place than the tab's. `where`: the same place, another
   *  part of it (a node, a file, the whole). Both draw alike. */
  tone: "place" | "where";
  /** The door back to the chat's own place, drawn as a verb (PlaceTags
   *  `joined` + `doorFace`); null-rendering when the place has no door. */
  switchBack: ReactNode;
  /** The chat's place in full, for the row's hint. */
  placePath: string;
  /** The active tab's place by name — null on a page with no place of its own
   *  (Home, Tasks, Bots…), where the new task still opens on the default
   *  folder but the row does not name it (Akshil, 2026-12-15). */
  here: string | null;
  /** True when `here` names the default folder the new task falls back to, not
   *  the tab's own place: no `Viewing` chip, and the button says `in [folder]`. */
  hereIsFallback?: boolean;
  /** Opens a new chat on the active tab's place (the panel's Claude home),
   *  carrying the words in this box. */
  onNewTask: () => void;
}

/** The "Switch back" verb's face (handed to PlaceTags as `doorFace`). */
export function SwitchBackFace() {
  return (
    <>
      <ArrowLeftRight size={13} strokeWidth={2} aria-hidden="true" />
      <span>Switch back</span>
    </>
  );
}

export function PlaceSwitchRow({ tone, switchBack, placePath, here, hereIsFallback, onNewTask }: PlaceSwitchRowProps) {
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
  // line"), and a ladder when it is short of room: the panel's width picks the
  // rung (measured below, composer.css `[data-rung]`) — "Viewing [chip]" goes
  // first, then the word "here"; the chip's name cuts in the middle. Whatever
  // a rung leaves out, the row's hint says whole.
  const whereNew = here ?? "the default folder";
  // What the tab shows: nothing when `here` is only where the task falls back to.
  const viewing = here && !hereIsFallback ? here : null;
  // WHAT A SHORT RUNG LEAVES OUT, in plain words, on hover (Akshil,
  // 2026-12-15): on the row itself.
  const chatName = placePath.replace(/\/+$/, "").split("/").pop() || placePath;
  // The same place, another part of it, says so as gently.
  const plain =
    tone === "where"
      ? `This chat is for ${chatName}, not what you have open. New task here starts one in ${here ?? "Fused"}.`
      : `This chat is for ${chatName}, not the tab you're on. New task here starts one in ${here ?? "Fused"}.`;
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
  }, [placePath, here, hereIsFallback, tone]);
  return (
    <div
      ref={rowRef}
      className={`c-place-switch is-${variant} tone-${tone}`}
      data-rung="0"
      role="note"
      aria-label={viewing ? `Viewing ${viewing}. This chat is for ${placePath}.` : `This chat is for ${placePath}.`}
      data-hint={plain}
      data-testid="place-switch-row"
      onContextMenu={onContextMenu}
      // A press anywhere on the row keeps the keyboard where it is: the box
      // keeps its focus (the "composer" variant hides the row on blur), and
      // the verbs still answer their click.
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="c-place-switch-line">
        {viewing ? (
          <span className="c-place-switch-view">
            <span className="c-place-switch-words">Viewing</span>
            <span className="c-place-switch-here" data-hint={viewing}>
              <MidName name={viewing} />
            </span>
          </span>
        ) : null}
        <span className="c-place-switch-verbs">
          {switchBack}
          <button type="button" className="c-place-switch-new" onClick={onNewTask} data-hint={`New task in ${whereNew}`}>
            <SquarePen size={13} strokeWidth={2} aria-hidden="true" />
            <span>
              New task
              {viewing ? (
                <span className="c-place-switch-here-word"> here</span>
              ) : here ? (
                <span className="c-place-switch-here-word"> in {here}</span>
              ) : null}
            </span>
          </button>
        </span>
      </div>
      {menu ? <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}
