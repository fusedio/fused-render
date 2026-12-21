// An expert's preview column (docs/experts.md): no browser, so in place of the screenshot, live view and info
// it shows four tabs in the Browser | Terminal strip's style:
//   Overview  what it is to the user (experts/overview.py): its card in its own words (the learning run writes it;
//             its name and about until then), what it did for you and what it knows in two tiles, the newest
//             conversations it helped (a task opens in Tasks), questions to ask it (each seeds its chat's
//             composer), and, quietly at the bottom, what it said when it last learned (Read opens it in Learning).
//   Memory, Skills, Learning  ExpertTabs.tsx: memory lines as fact cards, skills as cards opening to an outline,
//             learning as a status card over a timeline whose runs open to what they read, said and changed.
//   Folders   ExpertFolders.tsx, only for an expert that lives somewhere (platform/lib/expert-places.ts):
//             the folders it has moved into, and, while one's chat is open in the middle column, what it knows there.
// Data: /api/experts/<id>/… on mount, when the row moves and every 10 s while the page is visible; the history
// (a git log, which first commits a hand edit) only while the Learning tab is open.
import { useEffect, useId, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { navigateUrl } from "@platform/lib/router";
import { isPageHidden } from "@platform/lib/pause-while-hidden";
import type { Expert } from "@platform/lib/experts";
import { livesSomewhere } from "@platform/lib/expert-places";
import { expertApi, type ExpertChange, type ExpertEntry, type ExpertOverview, type ExpertSkill } from "../lib/api";
import { fmtWhenShort } from "../lib/format";
import { agoShort } from "../lib/memdiff";
import { useOpenPlace } from "../state/places";
import { actExpert, errMsg, openDialog } from "../state/store";
import { FolderTab, FoldersTab } from "./ExpertFolders";
import { PaneTabs } from "./PaneParts";
import { LearningTab, MemoryTab, SkillsTab, parseFacts, seedChat, when, type RunDetail } from "./ExpertTabs";
import { Face } from "./Face";
import { faceOf } from "../lib/face";

type Tab = "overview" | "memory" | "skills" | "learning" | "folders";
const REFRESH_MS = 10_000;

type Data = {
  memory: string;
  skills: ExpertSkill[];
  notes: ExpertEntry[];
};

function useExpertData(s: Expert) {
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => { if (!isPageHidden()) setTick((n) => n + 1); }, REFRESH_MS);
    return () => window.clearInterval(t);
  }, []);
  useEffect(() => {
    let live = true;
    void Promise.all([expertApi.memory(s.id), expertApi.skills(s.id), expertApi.notes(s.id)])
      .then(([m, sk, n]) => { if (live) { setData({ memory: m.text, skills: sk.skills, notes: n.notes }); setErr(""); } },
        (e) => { if (live) setErr(errMsg(e)); });
    return () => { live = false; };
  }, [s.id, s.last?.at, s.working, s.updating, tick]);
  return { data, err, reload: () => setTick((n) => n + 1) };
}

/** The Overview's data: read on mount and when the row's chat or learning state moves, never on the 10 s tick
 *  (its last-learned line reads git). */
function useOverview(s: Expert) {
  const [o, setO] = useState<ExpertOverview | null>(null);
  useEffect(() => {
    let live = true;
    void expertApi.overview(s.id).then((r) => { if (live) setO(r); }, () => {});
    return () => { live = false; };
  }, [s.id, s.last?.at, s.working, s.updating, s.last_update]);
  return o;
}

const KIND_N: Record<string, [string, string]> = {
  task: ["task helped", "tasks helped"], breakout: ["breakout joined", "breakouts joined"],
  chat: ["chat", "chats"], app: ["app request", "app requests"],
};
const plural = (n: number, kind: string) => KIND_N[kind][n === 1 ? 0 : 1];
/** A task's row in Tasks with its chat open (Scheduled.tsx "OPEN IN TASKS"): a plain link, so a modified click
 *  opens it elsewhere. */
function taskLink(sid: string) {
  const href = `/tasks?peek=${encodeURIComponent(sid)}`;
  return {
    href,
    onClick: (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      void navigateUrl(href);
    },
  };
}
const ROW_KIND: Record<string, string> = { task: "Task", breakout: "Breakout", chat: "Chat", app: "App" };

function Overview({ s, o, waiting, onRead }: { s: Expert; o: ExpertOverview; waiting: number; onRead: (sha: string) => void }) {
  const kinds = (Object.entries(o.helped) as [string, number][]).filter(([, n]) => n > 0);
  const [topKind, topN] = kinds.reduce<[string, number]>((m, k) => (k[1] > m[1] ? k : m), ["", 0]);
  const stat = o.card?.stat ? { value: o.card.stat.value, label: o.card.stat.label, own: true }
    : topN ? { value: String(topN), label: plural(topN, topKind), own: false } : null;
  const knows = o.facts + o.skills;
  const status = s.working ? "Working" : s.updating ? "Learning now" : waiting ? `${waiting} waiting to learn` : "Up to date";
  const asks = o.ask.length ? o.ask.map((q) => [q, q]) : o.topics.map((t) => [t, `Tell me about ${t.charAt(0).toLowerCase()}${t.slice(1)}`]);
  return (
    <div className="xp-ov">
      <div className="xp-ov-card" style={{ "--face": faceOf({ id: s.id, name: s.name, face: s.face }).color } as CSSProperties}>
        <div className="xp-ov-who">
          <span className="xp-ov-face" aria-hidden="true">
            <Face b={{ id: s.id, name: s.name, face: s.face }} />
          </span>
          <span className="xp-ov-name">
            <b>{s.name}</b>
            <span className={`xp-ov-pill${s.working || s.updating ? " busy" : waiting ? " wait" : ""}`}>{status}</span>
          </span>
        </div>
        <p className="xp-ov-line">{o.card?.line || `Hi, I'm ${s.name}.`}</p>
        <p className="xp-ov-sub">{o.card ? o.card.sub : s.about}</p>
        {kinds.length > 1 ? <>
          <div className="xp-ov-bar" aria-hidden="true">
            {kinds.map(([k, n]) => <span key={k} className={`k-${k}`} style={{ flexGrow: n }} />)}
          </div>
          <p className="xp-ov-legend">
            {kinds.map(([k, n]) => <span key={k} className={`k-${k}`}>{`${n} ${plural(n, k)}`}</span>)}
          </p>
        </> : null}
      </div>
      {stat || knows ? (
        <div className="xp-ov-tiles">
          {stat ? <div className={`xp-ov-tile ${stat.own ? "own" : `k-${topKind}`}`}><b>{stat.value}</b><span>{stat.label}</span></div> : null}
          <div className="xp-ov-tile"><b>{knows}</b><span>{knows === 1 ? "thing it knows" : "things it knows"}</span></div>
        </div>
      ) : null}
      {o.recent.length ? <div className="xp-ov-sec">
        <p className="xp-lbl">Lately</p>
        <ul className="xp-rows">
          {o.recent.map((r) => {
            const head = <span className="xp-line"><span className={`xp-ov-kind k-${r.kind}`}>{ROW_KIND[r.kind]}</span><span className="xp-origin">{r.title}</span>{when(r.at)}</span>;
            return (
              <li key={`${r.kind}:${r.session_id || r.title}:${r.at}`} className="xp-row">
                {r.kind === "task" && r.session_id
                  ? <a className="xp-head xp-ov-link" title="Open in Tasks" {...taskLink(r.session_id)}>{head}</a>
                  : <div className="xp-head static">{head}</div>}
              </li>
            );
          })}
        </ul>
      </div> : null}
      {asks.length ? <div className="xp-ov-sec">
        <p className="xp-lbl">{o.ask.length ? "Try asking" : "Ask about"}</p>
        <div className="xp-ov-asks">
          {asks.map(([label, text]) => <button key={label} type="button" className="xp-ov-ask" title="Put this in its chat" onClick={() => seedChat(s, o.session_id, text)}>{label}</button>)}
        </div>
      </div> : null}
      {o.learned ? (
        <div className="xp-ov-learned">
          <p className="xp-line"><span>Last time it learned · {agoShort(o.learned.at, undefined, fmtWhenShort)}</span>
            <button type="button" className="xp-ov-read xp-when" onClick={() => onRead(o.learned!.sha)}>Read</button></p>
          <p className="xp-ov-said">{o.learned.text}</p>
        </div>
      ) : null}
    </div>
  );
}

export function ExpertPane({ s }: { s: Expert }) {
  // WHERE IT LIVES: an expert with a pattern, or with a folder it once moved into, has a Folders tab: the list of
  // them, and, with one open in the middle column (`/bots/<id>/<folder>`), that folder (what it knows there) under
  // a way back to the list. ONE tab for both: a sixth tab did not fit the strip. An expert that lives nowhere has
  // no Folders tab, and nothing is read for it.
  const lives = livesSomewhere(s);
  const { pid, place, places } = useOpenPlace(s, lives);
  const [picked, setTab] = useState<Tab>(pid ? "folders" : "overview");
  // `listing`: the list asked for while a folder is open ("All folders"). Opening a folder brings it forward;
  // leaving it leaves the tab on the list it came from.
  const [listing, setListing] = useState(false);
  useEffect(() => { setListing(false); if (pid) setTab("folders"); }, [pid]);
  const tab: Tab = picked === "folders" && !lives ? "overview" : picked;
  // A Learn now the server answered "nothing started" to: said by the button until something moves.
  const [idle, setIdle] = useState(false);
  useEffect(() => { setIdle(false); }, [s.id, s.updating, s.last_update, s.waiting]);
  const [run, setRun] = useState<string | null>(null);  // the Learning run open
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [changes, setChanges] = useState<ExpertChange[] | null>(null);
  const { data, err, reload } = useExpertData(s);
  const ov = useOverview(s);
  const uid = useId();
  const path = `${s.home}/memory.md`;
  const chat = ov?.session_id || null;
  const openRun = (sha: string | null) => {
    setRun(sha);
    if (sha && detail?.sha !== sha) void expertApi.diff(s.id, sha).then((r) => setDetail({ sha, ...r }), (e) => setDetail({ sha, diff: "", err: errMsg(e) }));
  };
  const deleteNote = (name: string) => { void actExpert(() => expertApi.deleteNote(s.id, name)).then(reload); };
  const learnNow = () => { setIdle(false); void actExpert(() => expertApi.update(s.id)).then((r) => { if (r && !r.started) setIdle(true); reload(); }); };
  useEffect(() => { setRun(null); }, [s.id]);
  useEffect(() => {
    if (tab !== "learning") return;
    if (s.new) void actExpert(() => expertApi.seen(s.id));
    let live = true;
    void expertApi.changes(s.id).then((c) => { if (live) setChanges(c.changes); }, () => {});
    return () => { live = false; };
  }, [tab, s.id, s.new, s.updating, s.last?.at, data?.memory]);

  // Read in Overview: the Learning tab with that run open.
  const readLearned = (sha: string) => { setTab("learning"); openRun(sha); };
  const n = (v: number | undefined) => (v ? <span className="xp-tabn">{v}</span> : null);
  const facts = data ? parseFacts(data.memory).length : 0, inbox = data?.notes.length || 0;
  const tabs: [Tab, ReactNode][] = [
    ["overview", "Overview"],
    ["memory", <>Memory{n(facts)}</>],
    ["skills", <>Skills{n(data?.skills.length)}</>],
    ["learning", <>Learning{inbox + (s.waiting || 0) ? <span className="xp-tabdot" role="img" aria-label={`${inbox + (s.waiting || 0)} waiting`} /> : null}</>],
    ...(lives ? [["folders", <>Folders{n(places?.length ?? s.place_count)}</>] as [Tab, ReactNode]] : []),
  ];
  const folders = tab === "folders";
  return (
    <div className="xpane" id="xpane">
      <PaneTabs label="Expert" tabs={tabs} tab={tab} onTab={(t) => { setTab(t); if (t !== "learning") setRun(null); }} uid={uid} />
      <div className="xp-panel" id={`${uid}-panel`} role="tabpanel" aria-labelledby={`${uid}-${tab}`} data-tab={tab}>
        {err && !folders ? <p className="xp-err" role="alert">{err}</p> : null}
        {/* The folders are their own read (state/places.ts): they do not wait on the memory and skills. */}
        {tab === "folders" ? (place && !listing ? <FolderTab key={place.id} s={s} p={place} onList={() => setListing(true)} />
            : <FoldersTab s={s} places={places} open={pid} onShow={() => setListing(false)} />)
          : !data ? (err ? null : <p className="xp-empty">Loading…</p>) : tab === "overview" ? (
          ov ? <Overview s={s} o={ov} waiting={data.notes.length + (s.waiting || 0)} onRead={readLearned} /> : <p className="xp-empty">Loading…</p>
        ) : tab === "memory" ? <MemoryTab s={s} memory={data.memory} path={path} chat={chat} />
          : tab === "skills" ? <SkillsTab key={s.id} s={s} skills={data.skills} chat={chat} onSettings={() => openDialog({ kind: "settings", tab: "skills" })} />
          : <LearningTab key={s.id} s={s} waiting={data.notes} changes={changes} run={run} detail={detail} onRun={openRun} onLearnNow={learnNow} onDelete={deleteNote} idle={idle} />}
      </div>
    </div>
  );
}
