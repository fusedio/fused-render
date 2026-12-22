// THE SUGGESTION PILLS ON A BROWSER TAB'S PAGE (SPEC §58 BT-29, D1784). While
// the right panel is closed, the pills its row would show (BT-25, and a
// call's, BT-27) stand in a small stack at the right edge of the tab's page,
// vertically centred; after a few seconds without the pointer they fold to
// one small handle, which unfolds on hover. A press opens the panel on the
// chat bound to the tab and runs the pill there (`runTabPill`). Never while
// the panel is open (its row is the one place then), over the page's own
// full screen, on a sign-in page, or on a site dismissed this session; a new
// tab's start page shows the person's pattern pills the same way.
//
// THE WEB PAGE IS A NATIVE LAYER OVER THIS DOCUMENT: the stack is a child of
// <body> (a portal), outside the slot, so the host's occlusion walk
// (occluders.ts) cuts a hole for it and the press lands here — nothing is
// ever put into the web page.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Sparkles, X } from "lucide-react";
import { pillHint, pillIcon, useSuggestionPills, type Pill, type PillTarget } from "@apps/claude/ui/SuggestionPills";
import { getPrefsShared, onPrefsWrittenElsewhere, type Prefs } from "@platform/lib/api";
import { COLLAPSE_MS, LEAVE_MS, NARROW_SLOT_PX, stackAnchor, unfoldsFor } from "./page-pills-lib";

const pillsPref = (p: Prefs) => p.browser_tabs?.enabled === true && p.browser_pills?.enabled !== false;

/** Is "Suggestion pills" on (with Browser tabs)? One read, then other
 *  documents' writes; false until known. */
export function usePagePillsOn(on: boolean): boolean {
  const [yes, setYes] = useState(false);
  useEffect(() => {
    if (!on) return;
    let live = true;
    getPrefsShared().then(
      (p) => live && setYes(pillsPref(p)),
      () => undefined,
    );
    const off = onPrefsWrittenElsewhere((p) => setYes(pillsPref(p)));
    return () => {
      live = false;
      off();
    };
  }, [on]);
  return on && yes;
}

export function PagePills({
  target,
  slotRef,
  onPick,
  onDismiss,
}: {
  /** What to ask pills for; null = the stack is off (nothing is asked). */
  target: PillTarget | null;
  slotRef: RefObject<HTMLElement | null>;
  onPick(p: Pill): void;
  onDismiss(): void;
}) {
  const targetRef = useRef(target);
  targetRef.current = target;
  const { pills, hold } = useSuggestionPills(target, () => targetRef.current, { noSignin: true });
  const [open, setOpen] = useState(true);
  const [anchor, setAnchor] = useState<{ top: number; right: number; narrow: boolean } | null>(null);
  const hovered = useRef(false);
  const [hover, setHover] = useState(false);
  const timer = useRef(0);
  const leaveTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);
  const lastLead = useRef("");

  const foldLater = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (!hovered.current) setOpen(false);
    }, COLLAPSE_MS);
  };

  // A new page (or the stack coming back) starts unfolded once its pills
  // are there, then folds.
  const key = target ? `${target.profile ?? "*"}|${target.start ? "start" : target.url}` : "";
  const any = pills.length > 0;
  useEffect(() => {
    lastLead.current = "";
    setOpen(true);
    if (any) foldLater();
    return () => window.clearTimeout(timer.current);
  }, [key, any]);

  // THE STACK GOING AWAY UNDER THE POINTER (the press that opened the panel,
  // a dismissal, full screen) gets no pointerleave: it must not stay held,
  // or its pills would never drop or reorder again.
  const shownNow = !!target && pills.length > 0;
  useEffect(() => {
    if (shownNow) return;
    window.clearTimeout(leaveTimer.current);
    hovered.current = false;
    setHover(false);
    hold(false);
  }, [shownNow, hold]);

  // A call's new pill leading the stack unfolds it once more.
  const lead = pills[0];
  useEffect(() => {
    if (unfoldsFor(lead, lastLead.current)) {
      setOpen(true);
      foldLater();
    }
    lastLead.current = lead?.label ?? "";
  }, [lead?.label, lead?.source]);

  // Its place follows the slot (the window, the panel's seam, the bar).
  useLayoutEffect(() => {
    const el = slotRef.current;
    if (!el || !target) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return setAnchor(null);
      const a = stackAnchor(r, document.documentElement.clientWidth || window.innerWidth);
      setAnchor((was) => (was && was.top === a.top && was.right === a.right && was.narrow === r.width < NARROW_SLOT_PX ? was : { ...a, narrow: r.width < NARROW_SLOT_PX }));
    };
    place();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    ro?.observe(el);
    window.addEventListener("resize", place);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [slotRef, !!target]);

  if (!target || !pills.length || !anchor || typeof document === "undefined") return null;
  // Unfolded: hovered, or still in its first seconds (never at a narrow slot).
  const unfolded = hover || (open && !anchor.narrow);
  const enter = () => {
    window.clearTimeout(leaveTimer.current);
    hovered.current = true;
    setHover(true);
    window.clearTimeout(timer.current);
    hold(true);
    setOpen(true);
  };
  // The gaps between pills are the page's: crossing one is a leave and an
  // enter a moment apart, which must not let the row reorder (LEAVE_MS).
  const leave = () => {
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => {
      hovered.current = false;
      setHover(false);
      hold(false);
      foldLater();
    }, LEAVE_MS);
  };
  const stack = (
    <div
      className={"page-pills" + (unfolded ? " is-open" : "")}
      style={{ top: anchor.top, right: anchor.right }}
      role="region"
      aria-label="Suggestions"
      onPointerEnter={enter}
      onPointerLeave={leave}
      onFocus={enter}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) leave();
      }}
    >
      {unfolded ? (
        <>
          <button type="button" className="page-pills-hide" aria-label="Hide suggestions on this site" data-hint="Hide on this site" onClick={onDismiss}>
            <X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
          {pills.map((p) => {
            const Icon = pillIcon(p);
            return (
              <button key={p.label} type="button" className="c-sugg-pill page-pill" data-hint={pillHint(p)} onClick={() => onPick(p)}>
                {Icon ? (
                  <span className="c-sugg-pill-glyph" aria-hidden="true">
                    <Icon size={13} strokeWidth={2} />
                  </span>
                ) : null}
                <span className="c-sugg-pill-label">{p.label}</span>
              </button>
            );
          })}
        </>
      ) : (
        <button type="button" className="page-pills-handle" aria-label={pills.length === 1 ? "Show 1 suggestion" : `Show ${pills.length} suggestions`} onClick={enter}>
          <Sparkles size={13} strokeWidth={2} aria-hidden="true" />
          <span>{pills.length}</span>
        </button>
      )}
    </div>
  );
  return createPortal(stack, document.body);
}
