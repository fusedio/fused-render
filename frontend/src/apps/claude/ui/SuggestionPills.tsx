// SUGGESTION PILLS (SPEC §58 BT-25, D1780): one row of short prompts above
// the panel chat's composer — on a web tab, what fits the page (the old quick
// actions, D1748, are this row now); on a new chat with no site or on a tab's
// start page, what this person usually does. A click sends the pill's prompt
// at once. The row asks `GET /api/browser/pills` the moment the page is known
// (local sources only, a few ms: shown before the page has loaded), then
// again on a timer with `live=1` (the page's kind and the person's last
// actions; a refined set the server cached meanwhile). While the pointer or
// the keyboard is on the row an answer only appends (`settlePills`). No
// pills: no row, no gap. The look is the home composer's sample chips.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDownWideNarrow,
  Calendar,
  Columns3,
  FileText,
  Globe,
  Inbox,
  ListChecks,
  Mail,
  MessageSquare,
  MessageSquareQuote,
  Newspaper,
  PenLine,
  Play,
  RotateCcw,
  Search,
  ShoppingCart,
  Sparkles,
  Star,
  Tag,
} from "lucide-react";
import { getJson, mutateJson } from "@platform/lib/api";
import { fadeOf, onSite, pillsKey, pillsOf, pillsPollMs, pillsUrl, REFINING_POLL_MS, refiningOf, samePills, settlePills, signinOf, type Pill, type PillTarget } from "./pills-lib";
import { callLiveOf, LISTEN_POLL_MS, listeningOf, questionsOf, sameQuestions, type CallQuestion } from "./call-questions-lib";
import { setCallLive } from "./call-live-store";

export type { Pill, PillTarget } from "./pills-lib";

const ICONS: Record<string, typeof FileText> = {
  summary: FileText,
  points: ListChecks,
  price: Tag,
  reviews: Star,
  compare: Columns3,
  cheapest: ArrowDownWideNarrow,
  form: PenLine,
  video: Play,
  search: Search,
  cart: ShoppingCart,
  expert: Sparkles,
  message: MessageSquare,
  mail: Mail,
  inbox: Inbox,
  calendar: Calendar,
  news: Newspaper,
  site: Globe,
  again: RotateCcw,
  answer: MessageSquareQuote,
};

/** A pill's caption: its label, or a call's suggested answer (D1782). */
export function pillHint(p: Pill): string {
  return p.detail ? p.detail : p.label;
}

/** A pill's glyph by its icon name (the row and the page's stack, D1784). */
export function pillIcon(p: Pill): typeof FileText | undefined {
  return ICONS[p.icon];
}

/** The pills for `target` (null: none), and `hold` for the row to say the
 *  pointer or keyboard is on it. `read` gives the target as it is now (the
 *  tab's address moves within a site without a render). `questions`: a
 *  call's question blocks from the same answer (D1793), never held: the row
 *  asks every second while a tab on the site listens. `listening`: a tab on
 *  the site listens now (the composer's "Ask as breakout", D1800); the
 *  answer's `call_live` is filed for the live view (call-live-store). */
export function useSuggestionPills(
  target: PillTarget | null,
  read: () => PillTarget | null,
  opts?: { noSignin?: boolean },
): { pills: Pill[]; questions: CallQuestion[]; listening: boolean; hold(on: boolean): void } {
  const [pills, setPills] = useState<Pill[]>([]);
  const [questions, setQuestions] = useState<CallQuestion[]>([]);
  const [listeningNow, setListeningNow] = useState(false);
  const shown = useRef<Pill[]>([]);
  const held = useRef(false);
  const latest = useRef<Pill[] | null>(null);
  const key = pillsKey(target);
  const targetRef = useRef(target);
  targetRef.current = target;
  const readRef = useRef(read);
  readRef.current = read;
  // The page's own stack never shows on a sign-in page (D1784).
  const noSignin = !!opts?.noSignin;

  const show = useCallback((next: Pill[]) => {
    latest.current = next;
    const settled = settlePills(shown.current, next, held.current);
    if (samePills(settled, shown.current)) return;
    shown.current = settled;
    setPills(settled);
  }, []);

  useEffect(() => {
    // A new page drops the old pills at once: a pill is never another page's.
    shown.current = [];
    latest.current = null;
    setPills([]);
    setQuestions([]);
    setListeningNow(false);
    const first = targetRef.current;
    if (!key || !first) return;
    // The live view's extras go under the site this hook polled (and away with it).
    let liveSite = "";
    let live = true;
    let timer = 0;
    let refining = false;
    let listening = false;
    const showQuestions = (next: CallQuestion[]) => setQuestions((was) => (sameQuestions(was, next) ? was : next));
    const ask = async (withLive: boolean) => {
      const now = readRef.current() ?? targetRef.current;
      if (!now || pillsKey(now) !== key) return;
      try {
        const data = await getJson(pillsUrl(now, withLive));
        refining = refiningOf(data);
        listening = listeningOf(data);
        if (live) {
          show(noSignin && signinOf(data) ? [] : pillsOf(data));
          showQuestions(questionsOf(data));
          setListeningNow(listening);
          const site = now.site ?? "";
          if (site && (listening || liveSite)) {
            liveSite = site;
            setCallLive(site, listening ? callLiveOf(data) : null);
          }
        }
      } catch {
        refining = false;
        listening = false;
        // Offline or the server gone: no row (never a stale page's pills).
        if (live && !held.current) show([]);
        if (live) {
          showQuestions([]);
          setListeningNow(false);
        }
      }
    };
    const tick = async () => {
      if (document.visibilityState === "visible") await ask(true);
      if (live) timer = window.setTimeout(tick, refining ? REFINING_POLL_MS : listening ? LISTEN_POLL_MS : pillsPollMs(first));
    };
    // Instant: local sources only, then the live part right after.
    void ask(false).then(() => {
      if (live) timer = window.setTimeout(tick, onSite(first) ? 0 : pillsPollMs(first));
    });
    return () => {
      live = false;
      window.clearTimeout(timer);
      if (liveSite) setCallLive(liveSite, null);
    };
  }, [key, show, noSignin]);

  const hold = useCallback(
    (on: boolean) => {
      if (held.current === on) return;
      held.current = on;
      // Let go: the newest answer as it is.
      if (!on && latest.current) show(latest.current);
    },
    [show],
  );
  return { pills, questions, listening: listeningNow, hold };
}

/** Count a click (a pill clicked twice comes back first). Fire and forget. */
export function notePillClick(target: PillTarget | null, pill: Pill): void {
  if (!target) return;
  void mutateJson("POST", "/api/browser/pills/click", {
    url: target.start ? "" : target.url,
    profile: target.profile ?? "",
    label: pill.label,
    icon: pill.icon,
    prompt: pill.prompt,
  }).catch(() => undefined);
}

/** The row. Nothing at all with no pills (no gap above the composer). */
export function SuggestionPills({
  pills,
  disabled,
  onPick,
  onHold,
}: {
  pills: Pill[];
  disabled: boolean;
  onPick(p: Pill): void;
  onHold?(on: boolean): void;
}) {
  // A new set starts at its first (best) pill; appends keep the scroll.
  const strip = useRef<HTMLDivElement | null>(null);
  const lead = pills[0]?.label ?? "";
  useLayoutEffect(() => {
    if (strip.current) strip.current.scrollLeft = 0;
  }, [lead]);
  // THE OVERFLOWING EDGE FADES (only while there is more that way): the row
  // is never cut hard at the panel's edge mid-word.
  const [fade, setFade] = useState("");
  const count = pills.length;
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    const measure = () => setFade(fadeOf(el.scrollLeft, el.clientWidth, el.scrollWidth));
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", measure);
      ro?.disconnect();
    };
  }, [count]);
  // The row going away (or emptied) while held must not leave it held.
  useEffect(() => () => onHold?.(false), [onHold]);
  useEffect(() => {
    if (!pills.length) onHold?.(false);
  }, [pills.length, onHold]);
  if (!pills.length) return null;
  return (
    <div
      className="home-composer-samples c-web-actions"
      aria-label="Suggestions"
      onPointerEnter={() => onHold?.(true)}
      onPointerLeave={() => onHold?.(false)}
      onFocus={() => onHold?.(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onHold?.(false);
      }}
    >
      <div className="home-composer-sample-strip c-sugg-strip" ref={strip} {...(fade ? { "data-fade": fade } : {})}>
        {pills.map((p) => {
          // A glyph only where it says something (a page kind, a known
          // site, a redo); none rather than one repeated on every pill.
          const Icon = ICONS[p.icon];
          return (
            <button key={p.label} type="button" className="c-sugg-pill" data-hint={pillHint(p)} disabled={disabled} onClick={() => onPick(p)}>
              {Icon ? (
                <span className="c-sugg-pill-glyph" aria-hidden="true">
                  <Icon size={13} strokeWidth={2} />
                </span>
              ) : null}
              <span className="c-sugg-pill-label">{p.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
