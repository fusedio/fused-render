// The middle column (OpenBot index.html section.chat + chat.js render()'s header): the header (face → Settings, status
// dot, name and the "something is happening" subtitle, thread search, the preview toggle), the thread with its
// to-bottom pill, and the composer. Owns the state those share: the thread element, the reply quote, the search bar
// and the reaction picker.
// An expert's column is its chat (ExpertChat), or, at `/bots/<id>/<folder>`, its chat in one folder it lives in
// (platform/lib/expert-places.ts; apps/claude PlaceChat, the same mount its card on that folder's New task panel
// opens): the header then names the folder and carries the way back to the main chat.
import { useCallback, useEffect, useRef, useState } from "react";
import { PlaceChat } from "@apps/claude/experts/PlaceChat";
import { isLanHost } from "@platform/lib/host";
import { navigateUrl } from "@platform/lib/router";
import { screenContext } from "@platform/lib/screen-context";
import { takeNewTabClick } from "@platform/lib/workspace-bridge";
import { statusLabel } from "../lib/derive";
import { toggleRight } from "../lib/layout";
import { canClear } from "../lib/commands";
import { searchQuery } from "../lib/thread";
import { api } from "../lib/api";
import { botHref, isBotsPath } from "../routes";
import { useOpenPlace, usePlacesWatch } from "../state/places";
import { act, clearContextOn, cur, eventsOf, onSelectChange, openDialog, showBanner, useBots } from "../state/store";
import { Composer, type ReplyTo } from "./Composer";
import { Face } from "./Face";
import { ReactionPicker, type ReactionReq } from "./ReactionPicker";
import { EarlierChats } from "./EarlierChats";
import { ExpertChat } from "./ExpertChat";
import { Thread } from "./Thread";
import { Toast } from "./Toast";
import { ThreadSearch } from "./ThreadSearch";
import { ToBottom } from "./ToBottom";

const CLEAR_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m7 21-4.3-4.3a2.4 2.4 0 0 1 0-3.4l9.6-9.6a2.4 2.4 0 0 1 3.4 0l5.6 5.6a2.4 2.4 0 0 1 0 3.4L13 21" /><path d="M22 21H7" /><path d="m5 11 9 9" /></svg>
);

/** The page behind a folder's chat, when it floats over one: on the Bots page itself the chat IS the page. */
const screenNote = (): string => (isBotsPath(location.pathname) ? "" : screenContext());

export function ChatPane() {
  useBots();
  const b = cur();
  const threadRef = useRef<HTMLDivElement>(null);
  const [reply, setReply] = useState<ReplyTo | null>(null);
  const [search, setSearch] = useState({ open: false, q: "" });
  const [searchN, setSearchN] = useState("");
  const [pick, setPick] = useState<ReactionReq | null>(null);
  // A reply and an open picker belong to one bot.
  useEffect(() => onSelectChange(() => { setReply(null); setPick(null); }), []);
  const closePick = useCallback(() => setPick(null), []);
  const spec = b?.expert, specClear = useRef<(() => void) | null>(null);
  // The expert's folder the URL names (`/bots/<id>/<folder>`): its chat stands in the column in place of the main
  // one. `place` is its row once the folders are read; a folder that is not there (removed, a stale link, a bot
  // that lives nowhere) goes back to the main chat.
  // Read only while a folder is open: the main chat needs none of it (the pane reads its own list).
  const { pid, place, places } = useOpenPlace(spec, false);
  usePlacesWatch(spec?.id || "", !!pid);
  const specId = spec?.id;
  useEffect(() => {
    if (specId && pid && places && !place) void navigateUrl(botHref(specId, location.search), { replace: true });
  }, [specId, pid, places, place]);
  const toMain = () => { if (spec) void navigateUrl(botHref(spec.id, location.search)); };

  // Subtitle only while something is happening; an idle bot is just its name. An expert's chat shows its own.
  // An expert an app owns says which (its own experts say nothing).
  const sub = spec && pid ? [spec.name, place?.working ? "working" : ""].filter(Boolean).join(" · ")
    : spec ? (spec.app_name ? `from ${spec.app_name}` : "")
    : !b || b.status === "idle" ? "" : (b.status === "running" && b.note ? b.note : statusLabel(b)) + (b.title ? " · " + b.title : "");
  // Something to clear (lib/commands canClear, shared with the composer's /clear): an idle bot whose newest shown
  // message is not already a Clear context marker.
  const clear = canClear(b, b ? eventsOf(b.id) : []), clearable = clear.ok;
  return (
    <section className="chat">
      <header>
        {/* The phone (isLanHost): the chat is a page one level in from the list, so the header carries its Back —
            left of the face, where iOS puts it; the list is `/bots` (frontend/src/lan/nav.tsx). With an expert's folder
            open the one Back is the folder's (below): to the expert's main chat, which has this one. */}
        {isLanHost() && !(spec && pid) ? (
          <a id="cback" href="/bots" aria-label="Back to bots" onClick={(e) => { if (takeNewTabClick(e, "/bots")) return; e.preventDefault(); void navigateUrl("/bots"); }}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
          </a>
        ) : null}
        {/* An expert's folder is one level in from its main chat: the way back, left of the face. */}
        {spec && pid ? (
          <button id="cmain" className="ptog" title={`Back to ${spec.name}'s chat`} aria-label={`Back to ${spec.name}'s chat`} onClick={toMain}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
          </button>
        ) : null}
        <span className="av sm" id="cav" title="Settings" onClick={() => { if (b) openDialog({ kind: "settings", id: b.id }); }}>
          <span id="cavt">{b ? <Face b={b} svgId="hface" /> : null}</span>
          <span className={`dot${b ? " " + (spec && pid ? (place?.working ? "running" : "idle") : b.status) : ""}`} id="cdot" />
        </span>
        <div className="title"><b id="cname" title={spec && place ? place.dir : undefined}>{spec && place ? place.name : b ? b.name : "Select a bot"}</b><small id="csub">{sub}</small></div>
        {/* Super Bot's phone (docs §10): green once the switch is on and a number is set; opens Settings > Phone. */}
        {b?.kind === "super" ? (
          <button id="cphone" className={`ptog phone${b.imessage_enabled && b.imessage ? " on" : ""}`}
            title={b.imessage_enabled && b.imessage ? `Texting from ${b.imessage} · phone settings` : "Connect your phone"}
            onClick={() => openDialog({ kind: "settings", id: b.id, tab: "phone" })}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="7" y="2" width="10" height="20" rx="2" /><path d="M11 18h2" /></svg>
          </button>
        ) : null}
        {/* Clear context (Bot.clear_context): the bot starts over; the thread folds what came before under the marker.
            Only between tasks and with the browser handed back (the backend refuses otherwise); a no-op right after a clear.
            Behind the page-wide "Clear context button" switch (Settings, store clearContextOn; off by default): off, no button;
            the composer's /clear command (lib/commands) stays. */}
        {/* An expert's Clear is always there (its chat is the task chat): it folds the session away (ExpertChat). */}
        {spec ? (
          <button id="cclear" className="ptog" title="Clear: a fresh chat; the earlier one stays above it, folded" onClick={() => specClear.current?.()}>
            {CLEAR_ICON}
          </button>
        ) : clearContextOn() ? (
          <button id="cclear" className="ptog" disabled={!clearable} onClick={() => { if (b) void act(() => api.clearContext(b.id)); }}
            title={clearable ? "Clear context: the bot starts fresh; this chat keeps the earlier messages, folded" : clear.why}>
            {CLEAR_ICON}
          </button>
        ) : null}
        {spec ? null : <ThreadSearch open={search.open} q={search.q} count={searchN} disabled={!b}
          onOpen={() => setSearch((s) => ({ ...s, open: true }))}
          onClose={() => setSearch({ open: false, q: "" })}
          onQuery={(q) => setSearch((s) => ({ ...s, q }))} />}
        <button id="rcol" className="ptog" title={spec ? "Show the expert's memory and skills" : "Show the browser preview"} onClick={toggleRight}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>
        </button>
      </header>
      <Toast id="ctoast" />
      {spec && pid ? (
        <div className="tw" data-folder={pid}>
          {place ? (
            <PlaceChat key={`${spec.id}:${place.id}`} place={place} backend={spec.backend} model={spec.model} effort={spec.effort}
              clearRef={specClear} onError={showBanner} screenNote={screenNote}
              above={(chat) => <EarlierChats key={chat.folded.map((f) => f.session_id).join(",")} home={place.home} folded={chat.folded} />} />
          ) : null}
        </div>
      ) : spec ? <div className="tw"><ExpertChat key={spec.id} s={spec} clearRef={specClear} /></div> : <>
      <div className="tw">
        <Thread b={b} threadRef={threadRef} searchQ={search.open ? searchQuery(search.q) : ""} onSearchCount={setSearchN}
          onReact={(anchor, seq) => setPick({ anchor, seq })} onReply={setReply} />
        <ToBottom threadRef={threadRef} />
      </div>
      <Composer b={b} reply={reply} setReply={setReply} threadRef={threadRef} />
      </>}
      <ReactionPicker req={pick} onClose={closePick} />
    </section>
  );
}
