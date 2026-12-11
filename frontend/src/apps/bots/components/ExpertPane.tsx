// An expert's preview column (docs/experts.md): no browser, so in place of the screenshot, live view and info
// it shows four tabs in the Browser | Terminal strip's style:
//   Overview  what it is to the user (experts/overview.py): its card in its own words (the learning run writes it;
//             its name and about until then), what it did for you and what it knows in two tiles, the newest
//             conversations it helped (a task opens in Tasks), questions to ask it (each seeds its chat's
//             composer), and, quietly at the bottom, what it said when it last learned (Read opens it in Learning).
//   Memory    memory.md rendered, with Edit opening the file in the explorer.
//   Skills    each skill's name and description; a row opens to its text. Read-only here: Settings › Skills edits them.
//   Learning  Waiting: the inbox (a note opens to its text, a conversation to one sentence; Delete is the one way to
//             remove an entry), with Learn now. Learned: its history, newest first; a learning run opens to what it
//             read, its reply and its diff, any other change to its diff. Opening the tab clears the row's dot.
// Data: /api/experts/<id>/… on mount, when the row moves and every 10 s while the page is visible; the history
// (a git log, which first commits a hand edit) only while the Learning tab is open.
import { useEffect, useId, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { COMPOSER_DRAFT_EVENT, type ComposerDraftDetail } from "@platform/lib/breakouts";
import { navigateUrl, spaLinkProps } from "@platform/lib/router";
import { isPageHidden } from "@platform/lib/pause-while-hidden";
import type { Expert } from "@platform/lib/experts";
import { expertApi, type ExpertChange, type ExpertEntry, type ExpertOverview, type ExpertSkill } from "../lib/api";
import { fmtWhen, fmtWhenShort } from "../lib/format";
import { agoShort } from "../lib/memdiff";
import { actExpert, errMsg } from "../state/store";
import { MdDoc } from "./MdDoc";
import { DiffView, PaneTabs } from "./PaneParts";
import { Face } from "./Face";
import { faceOf } from "../lib/face";

type Tab = "overview" | "memory" | "skills" | "learning";
const REFRESH_MS = 10_000;
const KIND: Record<string, string> = { note: "Note", task: "Task", breakout: "Breakout", chat: "Chat" };

type Data = {
  memory: string;
  skills: ExpertSkill[];
  notes: ExpertEntry[];
};
type Detail = { sha: string; diff: string; reply?: string; read?: { kind: string; title: string }[]; err?: string };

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

/** One row that opens in place (.xp-row): its head line, then `children` while open. */
function Row({ head, open, onOpen, children }: { head: ReactNode; open: boolean; onOpen: () => void; children: ReactNode }) {
  return (
    <li className={`xp-row${open ? " open" : ""}`}>
      <button type="button" className="xp-head" aria-expanded={open} onClick={onOpen}>{head}</button>
      {open ? <div className="xp-detail">{children}</div> : null}
    </li>
  );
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

/** Seed the expert's own chat (ChatMount on its home) with a question: the Send back seat (ClaudeChat). */
function ask(s: Expert, o: ExpertOverview, text: string) {
  const detail: ComposerDraftDetail = { sessionId: o.session_id, file: s.home, text };
  window.dispatchEvent(new CustomEvent(COMPOSER_DRAFT_EVENT, { detail, cancelable: true }));
}

function Overview({ s, o, waiting, onRead }: { s: Expert; o: ExpertOverview; waiting: number; onRead: (sha: string) => void }) {
  const kinds = (Object.entries(o.helped) as [string, number][]).filter(([, n]) => n > 0);
  const total = kinds.reduce((a, [, n]) => a + n, 0);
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
        <p className="xp-lbl">Lately{total > o.recent.length ? <span className="xp-ov-total">{`${total} in all`}</span> : null}</p>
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
          {asks.map(([label, text]) => <button key={label} type="button" className="xp-ov-ask" title="Put this in its chat" onClick={() => ask(s, o, text)}>{label}</button>)}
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

const when = (at: number) => <span className="xp-when" title={fmtWhen(at)}>{agoShort(at, undefined, fmtWhenShort)}</span>;
const runLabel = (c: ExpertChange) => c.label !== "Update" ? c.label
  : c.changed ? `Learned from ${c.read} ${c.read === 1 ? "entry" : "entries"}` : `Read ${c.read} ${c.read === 1 ? "entry" : "entries"}, changed nothing`;

export function ExpertPane({ s }: { s: Expert }) {
  const [tab, setTab] = useState<Tab>("overview");
  const [open, setOpen] = useState("");  // the open skill, entry or change
  const [detail, setDetail] = useState<Detail | null>(null);
  const [changes, setChanges] = useState<ExpertChange[] | null>(null);
  const { data, err, reload } = useExpertData(s);
  const ov = useOverview(s);
  const uid = useId();
  const path = `${s.home}/memory.md`;
  const waiting = data ? [...data.notes].reverse() : [];
  const toggle = (key: string) => setOpen(open === key ? "" : key);
  const openChange = (sha: string) => {
    toggle(sha);
    if (detail?.sha !== sha) void expertApi.diff(s.id, sha).then((r) => setDetail({ sha, ...r }), (e) => setDetail({ sha, diff: "", err: errMsg(e) }));
  };
  const deleteNote = (name: string) => { void actExpert(() => expertApi.deleteNote(s.id, name)).then(reload); };
  const learnNow = () => { void actExpert(() => expertApi.update(s.id)).then(reload); };
  useEffect(() => {
    if (tab !== "learning") return;
    if (s.new) void actExpert(() => expertApi.seen(s.id));
    let live = true;
    void expertApi.changes(s.id).then((c) => { if (live) setChanges(c.changes); }, () => {});
    return () => { live = false; };
  }, [tab, s.id, s.new, s.updating, s.last?.at, data?.memory]);

  // Read in Overview: the Learning tab with that run open.
  const readLearned = (sha: string) => { setTab("learning"); if (open !== sha) openChange(sha); };
  const tabs: [Tab, string][] = [["overview", "Overview"], ["memory", "Memory"], ["skills", "Skills"], ["learning", data?.notes.length ? `Learning · ${data.notes.length}` : "Learning"]];
  return (
    <div className="xpane" id="xpane">
      <PaneTabs label="Expert" tabs={tabs} tab={tab} onTab={setTab} uid={uid} />
      <div className="xp-panel" id={`${uid}-panel`} role="tabpanel" aria-labelledby={`${uid}-${tab}`} data-tab={tab}>
        {err ? <p className="xp-err" role="alert">{err}</p> : null}
        {!data ? (err ? null : <p className="xp-empty">Loading…</p>) : tab === "overview" ? (
          ov ? <Overview s={s} o={ov} waiting={data.notes.length} onRead={readLearned} /> : <p className="xp-empty">Loading…</p>
        ) : tab === "memory" ? <>
          <p className="xp-path" title={path}>{path} <a className="xp-edit" {...spaLinkProps(path)} title="Open memory.md in the explorer to edit it">Edit</a></p>
          {data.memory.trim() ? <div className="xp-mem xp-md" aria-label="memory.md"><MdDoc text={data.memory} /></div> : <p className="xp-empty">Nothing remembered yet.</p>}
        </> : tab === "skills" ? (data.skills.length ? (
          <ul className="xp-rows">
            {data.skills.map((k) => (
              <Row key={k.name} open={open === k.name} onOpen={() => toggle(k.name)}
                head={<><span className="xp-line">{k.name}</span><span className="xp-origin">{k.description}</span></>}>
                <div className="xp-mem xp-md"><MdDoc text={k.text} /></div>
              </Row>
            ))}
          </ul>
        ) : <p className="xp-empty">No skills yet. Add one in its Settings, or tell the expert in its chat.</p>) : <>
          <p className="xp-none muted">It learns from notes, breakouts, tasks that use it and its own chat. They wait here until it next learns from them, once a day.</p>
          <div className="xp-chbox">
            <p className="xp-lbl xp-line">Waiting · {waiting.length}
              <button type="button" className="xp-edit xp-when" disabled={!waiting.length || s.updating} onClick={learnNow}>Learn now</button></p>
            {s.updating ? <p className="xp-none muted">Learning now…</p>
              : s.last_update ? <p className="xp-none muted">Last learned {agoShort(s.last_update, undefined, fmtWhenShort)}.</p> : null}
            {waiting.length ? (
              <ul className="xp-rows">
                {waiting.map((n) => (
                  <Row key={n.name} open={open === n.name} onOpen={() => toggle(n.name)}
                    head={<span className="xp-line">{KIND[n.kind]}<span className="xp-origin">{n.title}</span>{when(n.at)}</span>}>
                    {n.kind === "note" ? <div className="xp-md"><MdDoc text={n.text.split("\n").slice(1).join("\n")} /></div>
                      : <p className="xp-none">It will read this conversation from where it last stopped.</p>}
                    <button type="button" className="lnk" onClick={() => deleteNote(n.name)}>Delete</button>
                  </Row>
                ))}
              </ul>
            ) : <p className="xp-none">Nothing is waiting.</p>}
          </div>
          <div className="xp-chbox">
            <p className="xp-lbl">Learned</p>
            {!changes ? <p className="xp-none">Loading…</p> : changes.length ? (
              <ul className="xp-rows">
                {changes.map((c) => (
                  <Row key={c.sha} open={open === c.sha} onOpen={() => openChange(c.sha)}
                    head={<span className="xp-line"><span className="xp-origin">{runLabel(c)}</span>{when(c.at)}</span>}>
                    {detail?.sha !== c.sha ? <p className="xp-none">Loading…</p> : detail.err ? <p className="xp-err" role="alert">{detail.err}</p> : <>
                      {detail.read ? <>
                        <p className="xp-lbl">Read</p>
                        <ul className="xp-rows">
                          {detail.read.map((r, i) => (
                            <li key={i} className="xp-row"><div className="xp-head static">
                              <span className="xp-line">{KIND[r.kind] || "Note"}<span className="xp-origin">{r.title}</span></span>
                            </div></li>
                          ))}
                        </ul>
                      </> : null}
                      {detail.reply ? <div className="xp-md"><MdDoc text={detail.reply} /></div> : null}
                      {detail.read && !detail.diff.trim() ? <p className="xp-none">It changed nothing.</p> : <DiffView diff={detail.diff} />}
                    </>}
                  </Row>
                ))}
              </ul>
            ) : <p className="xp-none">Nothing learned yet.</p>}
          </div>
        </>}
      </div>
    </div>
  );
}
