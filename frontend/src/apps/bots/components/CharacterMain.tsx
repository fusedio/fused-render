// A character's middle column (platform/lib/characters.ts: Canvas Bot, one bot living in many canvases). It has
// one chat per canvas, so the column is the list of them, the sessions across all canvases, and a press opens
// that canvas's chat in place (`/bots/<id>/<session>`, routes.ts): the task chat on the resident's folder
// (apps/claude ResidentChat, the same mount its card in a canvas opens), with the way back to the list, the
// canvas's name and "Open canvas" in the head. The column's chrome is ChatPane's own: header, toast, `.tw`.
import { useEffect, type MouseEvent } from "react";
import { ResidentChat } from "@apps/claude/characters/ResidentChat";
import { canvasHref, learningLine, livesIn, residentCounts, residentStatusWord, snippet, type Character, type Resident } from "@platform/lib/characters";
import { navigateUrl } from "@platform/lib/router";
import { useBotsRoute } from "../hooks/useBotsRoute";
import { toggleRight } from "../lib/layout";
import { botHref, sessionHref } from "../routes";
import { leaveCanvas, residentClear, useCharacterDetail, useCharacterWatch } from "../state/character";
import { showBanner } from "../state/store";
import { EarlierChats } from "./EarlierChats";
import { when } from "./ExpertTabs";
import { Face } from "./Face";
import { CLEAR_ICON } from "./menuIcons";
import { Toast } from "./Toast";

/** An in-app link: a plain press navigates in place, a modified one is the browser's (a new tab). */
function link(href: string) {
  return {
    href,
    onClick: (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      void navigateUrl(href);
    },
  };
}

/** A refused leave (the bot is working there) stays up until dismissed: the page's next poll would take a passing
 *  banner down before it is read. */
const refused = (message: string) => showBanner(message, { sticky: true });

function SessionRow({ c, r }: { c: Character; r: Resident }) {
  const word = residentStatusWord(r.status), counts = residentCounts(r);
  const said = snippet(r.last?.text);
  return (
    <li className="xp-row" data-session={r.id}>
      <a className="xp-head xp-ov-link" title={`Open ${c.name}'s chat in ${r.canvas.name}`} {...link(sessionHref(c.id, r.id, location.search))}>
        <span className="xp-line">
          <span className={`dot ${r.status}`} />
          <span className="xp-origin">{r.canvas.name}</span>
          <span className="xp-chip">{r.canvas.env}</span>
          {word ? <span>{word}</span> : null}
          {when(r.last?.at || r.updated)}
        </span>
        {said ? <span className="xp-tl-sub">{said}</span> : null}
        {counts.length || !r.canvas.exists ? (
          <span className="xp-chips">{[...(r.canvas.exists ? [] : ["canvas removed"]), ...counts].map((t) => <span key={t} className="xp-chip">{t}</span>)}</span>
        ) : null}
      </a>
      {/* Its canvas is gone: nothing opens it any more, so the row offers the way out. */}
      {r.canvas.exists ? null : (
        <div className="xp-actions px-3 pb-2">
          <button type="button" className="xp-chipbtn danger" title={`Remove this session: ${c.name}'s chat and what it knew about ${r.canvas.name} move to the trash folder`}
            onClick={() => { void leaveCanvas(c, r, "Remove", refused); }}>Remove</button>
        </div>
      )}
    </li>
  );
}

function Sessions({ c, residents }: { c: Character; residents: Resident[] | null }) {
  if (!residents) return <div className="empty">Loading…</div>;
  if (!residents.length) {
    return (
      <div className="empty hero">
        <div className="herotitle">No sessions yet</div>
        <div className="herotext">{c.name} gets a session in a canvas when you open its card in that canvas's New task panel, or when a task runs there.</div>
      </div>
    );
  }
  return (
    <div className="sessions">
      <div className="xp-panel">
        <div className="xp-ov">
          <div className="xp-ov-sec">
            <p className="xp-lbl">Sessions · {residents.length}</p>
            <ul className="xp-rows">{residents.map((r) => <SessionRow key={r.id} c={c} r={r} />)}</ul>
          </div>
        </div>
      </div>
    </div>
  );
}

export function CharacterMain({ c }: { c: Character }) {
  const route = useBotsRoute();
  const rid = route.kind === "bot" && route.id === c.id ? route.session || null : null;
  const d = useCharacterDetail(c.id);
  const now = d?.character || c;
  const r = rid ? d?.residents.find((x) => x.id === rid) : undefined;
  useCharacterWatch(c.id, !!rid);
  // A session the URL names that is not there (deleted, a stale link): its list.
  useEffect(() => {
    if (rid && d && !r) void navigateUrl(botHref(c.id, location.search), { replace: true });
  }, [rid, d, r, c.id]);
  const status = r ? r.status : now.running > 0 || now.learning ? "running" : "idle";
  const sub = r ? [now.name, r.canvas.env, residentStatusWord(r.status)].filter(Boolean).join(" · ")
    : now.learning ? learningLine(now.learning) : livesIn(now.residents);
  return (
    <section className="chat">
      <header>
        {rid ? (
          <button id="cback" className="ptog" title="All sessions" aria-label="All sessions"
            onClick={() => { void navigateUrl(botHref(c.id, location.search)); }}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
          </button>
        ) : null}
        <span className="av sm" id="cav">
          <span id="cavt"><Face b={{ id: now.id, name: now.name, face: now.face, status }} svgId="hface" /></span>
          <span className={`dot ${status}`} id="cdot" />
        </span>
        <div className="title"><b id="cname">{r ? r.canvas.name : now.name}</b><small id="csub">{sub}</small></div>
        {r && r.canvas.exists ? <a id="copen" className="xp-ghost" title={`Open the canvas ${r.canvas.name}`} {...link(canvasHref(r.canvas))}>Open canvas</a> : null}
        {r ? (
          <button id="cclear" className="ptog" title="Clear: a fresh chat; the earlier one stays above it, folded" onClick={() => residentClear.current?.()}>
            {CLEAR_ICON}
          </button>
        ) : null}
        <button id="rcol" className="ptog" title={`Show what ${now.name} knows`} onClick={toggleRight}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>
        </button>
      </header>
      <Toast id="ctoast" />
      <div className="tw">
        {!rid ? <Sessions c={now} residents={d ? d.residents : null} />
          : r ? (
            <ResidentChat key={r.id} resident={r} model={now.model} effort={now.effort} clearRef={residentClear} onError={showBanner}
              above={(chat) => <EarlierChats key={chat.folded.map((f) => f.session_id).join(",")} home={r.home} folded={chat.folded} />} />
          ) : null}
      </div>
    </section>
  );
}
