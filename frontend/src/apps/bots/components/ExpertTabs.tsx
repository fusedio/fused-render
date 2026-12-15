// The expert pane's Memory, Skills and Learning tabs (ExpertPane.tsx, docs/experts.md §11), in the Overview's
// row style: memory.md as fact cards with a strength bar, skills as cards that open to an outline, and learning
// as one status card over a timeline of what changed, each run opening to what it read, said and changed.
import { useState, type ReactNode } from "react";
import { COMPOSER_DRAFT_EVENT, type ComposerDraftDetail } from "@platform/lib/breakouts";
import { spaLinkProps } from "@platform/lib/router";
import type { Expert } from "@platform/lib/experts";
import type { ExpertChange, ExpertEntry, ExpertFact, ExpertSkill } from "../lib/api";
import { fmtIn, fmtWhen, fmtWhenShort } from "../lib/format";
import { agoShort } from "../lib/memdiff";
import { Face } from "./Face";
import { MdDoc } from "./MdDoc";
import { DiffView } from "./PaneParts";

/** Put `text` in the expert's own chat composer (its ChatMount on the home; a chat with no session yet takes a
 *  draft addressed to none). */
export function seedChat(s: Expert, sessionId: string | null, text: string) {
  const detail: ComposerDraftDetail = { sessionId: sessionId || "", file: s.home, text };
  window.dispatchEvent(new CustomEvent(COMPOSER_DRAFT_EVENT, { detail, cancelable: true }));
}

export const when = (at: number) => <span className="xp-when" title={fmtWhen(at)}>{agoShort(at, undefined, fmtWhenShort)}</span>;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const KIND: Record<string, string> = { note: "Note", task: "Task", breakout: "Breakout", chat: "Chat", app: "App", lessons: "Lessons" };
/** An inbox entry that holds its own text (a task's note, what a folder's learning run sent up), not a pointer to a conversation. */
const isText = (kind: string) => kind === "note" || kind === "lessons";

export const I = {
  file: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z" /><path d="M14 3v5h5" /></svg>,
  // A skill: a tool the agent picks up, so a wrench with AI sparkles.
  tool: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.7 7.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.4-3.4a5.5 5.5 0 0 1-7.3 7.3l-6.3 6.3a2 2 0 0 1-2.8-2.8l6.3-6.3a5.5 5.5 0 0 1 7.3-7.3z" />
    <path d="M5.5 1.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" fill="currentColor" strokeWidth="1" />
    <path d="M19 15.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" fill="currentColor" strokeWidth="1" /></svg>,
  right: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>,
  back: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>,
  down: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>,
  x: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>,
  plus: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>,
  chat: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H10l-5 4V6a1 1 0 0 1 1-1z" /></svg>,
  spark: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6" /></svg>,
};

/** `text` with its `code` spans set as code. */
function Inline({ text }: { text: string }) {
  return <>{text.split(/(`[^`]+`)/).map((p, i) => (p.length > 2 && p.startsWith("`") && p.endsWith("`") ? <code key={i}>{p.slice(1, -1)}</code> : p))}</>;
}

// ------------------------------------------------------------------------------------------------ Memory
/** A memory line, `- [count · date] fact` (experts/history.py FACT); the count part is optional. */
const FACT = /^\s*[-*]\s+(?:\[\s*(\d+)\s*·\s*([^\]]*)\]\s*)?(\S.*?)\s*$/;
export interface Fact { text: string; n: number; date: string; i: number }

export function parseFacts(memory: string): Fact[] {
  const out: Fact[] = [];
  memory.split("\n").forEach((ln, i) => {
    const m = FACT.exec(ln);
    if (m) out.push({ text: m[3], n: Number(m[1] || 1), date: (m[2] || "").trim(), i });
  });
  return out;
}

/** "2026-12-10" as "Today", "Dec 10" or "Dec 10, 2025"; anything else as written. */
function factDay(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])), now = new Date();
  if (d.toDateString() === now.toDateString()) return "Today";
  return d.toLocaleDateString([], { month: "short", day: "numeric", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}

function Pips({ n }: { n: number }) {
  return (
    <span className="xp-pips" role="img" aria-label={n > 1 ? `confirmed ${n} times` : "seen once"}>
      {[0, 1, 2, 3, 4].map((k) => <span key={k} className={k < Math.min(n, 5) ? "on" : undefined} />)}
    </span>
  );
}

/** One memory line as a card. Without `onAsk` / `onForget` it has no hover actions (a folder's memory is edited as
 *  text, ExpertFolders.tsx). */
export function FactCard({ f, onAsk, onForget }: { f: Fact; onAsk?: () => void; onForget?: () => void }) {
  return (
    <li className="xp-fact">
      <p className="xp-fact-text"><Inline text={f.text} /></p>
      <div className="xp-fact-meta">
        <Pips n={f.n} />
        <span>{f.n > 1 ? `Confirmed ${f.n}×` : "Seen once"}</span>
        <span className="xp-fact-when">{factDay(f.date)}</span>
        {onAsk && onForget ? <span className="xp-fact-acts">
          <button type="button" className="xp-chipbtn" title="Ask about this in its chat" onClick={onAsk}>Ask</button>
          <button type="button" className="xp-chipbtn danger" title="Ask it in its chat to forget this" onClick={onForget}>Forget</button>
        </span> : null}
      </div>
    </li>
  );
}

export function MemoryTab({ s, memory, path, chat }: { s: Expert; memory: string; path: string; chat: string | null }) {
  const facts = parseFacts(memory);
  const fileBtn = <a className="xp-ghost" title="Open memory.md in the explorer to edit it" {...spaLinkProps(path)}><span className="xp-ico">{I.file}</span>memory.md</a>;
  if (!memory.trim() || !facts.length) {
    return (
      <div className="xp-tab">
        <div className="xp-sum"><span>{memory.trim() ? "Its memory, as written" : "Nothing remembered yet"}</span>{fileBtn}</div>
        {memory.trim() ? <div className="xp-mem xp-md" aria-label="memory.md"><MdDoc text={memory} /></div> : null}
        <Tip>It adds a line when a conversation proves something, and raises its count each time it holds up again. Tell it in chat to fix or forget a line.</Tip>
      </div>
    );
  }
  const sorted = [...facts].sort((a, b) => b.n - a.n || b.date.localeCompare(a.date) || a.i - b.i);
  const strong = sorted.filter((f) => f.n > 1), once = sorted.filter((f) => f.n <= 1);
  const card = (f: Fact) => (
    <FactCard key={f.i} f={f} onAsk={() => seedChat(s, chat, `Tell me more about this: "${f.text}"`)}
      onForget={() => seedChat(s, chat, `Please forget this from your memory: "${f.text}"`)} />
  );
  const grouped = strong.length > 0 && once.length > 0 && facts.length >= 6;
  return (
    <div className="xp-tab">
      {grouped ? <>
        <Section label={`Sure of · ${strong.length}`}><ul className="xp-cards">{strong.map(card)}</ul></Section>
        <Section label={`Seen once · ${once.length}`}><ul className="xp-cards">{once.map(card)}</ul></Section>
      </> : <ul className="xp-cards">{sorted.map(card)}</ul>}
      {facts.length < 6 ? <Tip>It adds a line when a conversation proves something, and raises its count each time it holds up again. Tell it in chat to fix or forget a line.</Tip> : null}
      <div className="xp-actions">{fileBtn}</div>
    </div>
  );
}

export function Section({ label, right, children }: { label: string; right?: ReactNode; children: ReactNode }) {
  return <div className="xp-sec"><p className="xp-lbl">{label}{right ? <span className="xp-sec-r">{right}</span> : null}</p>{children}</div>;
}

export function Tip({ children }: { children: ReactNode }) {
  return <p className="xp-tip"><span className="xp-ico">{I.spark}</span><span>{children}</span></p>;
}

// ------------------------------------------------------------------------------------------------ Skills
/** A skill's title: its description up to the first sentence or "Use when", else its folder name in words. */
export function skillTitle(k: ExpertSkill): string {
  const first = (k.description || "").split(/(?<=[.!?])\s|\bUse when\b/)[0].trim().replace(/\.$/, "");
  return first && first.length <= 80 ? first : k.name.replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}
/** The words that make it open one: the description's "Use when the work involves: a, b, c" list. */
export function skillTriggers(k: ExpertSkill): string[] {
  const m = /\bUse when[^:]*:\s*(.*)$/is.exec(k.description || "");
  return m ? m[1].split(",").map((t) => t.trim().replace(/\.$/, "")).filter(Boolean) : [];
}
const words = (k: ExpertSkill) => (k.body || k.text).split(/\s+/).filter(Boolean).length;
const outline = (k: ExpertSkill) => (k.body || k.text).split("\n").filter((l) => /^##\s/.test(l)).map((l) => l.replace(/^##\s+/, "").replace(/`/g, ""));

export function SkillsTab({ s, skills, chat, onSettings }: { s: Expert; skills: ExpertSkill[]; chat: string | null; onSettings: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const k = open ? skills.find((x) => x.name === open) : undefined;
  if (k) {
    const trig = skillTriggers(k), toc = outline(k), w = words(k);
    return (
      <div className="xp-tab">
        <button type="button" className="xp-back" onClick={() => { setOpen(null); setFull(false); }}><span className="xp-ico">{I.back}</span>All skills</button>
        <div className="xp-skhead">
          <span className="xp-skico big">{I.tool}</span>
          <span><b>{skillTitle(k)}</b><code>{k.name} · {w.toLocaleString()} words</code></span>
        </div>
        {trig.length ? <Section label="Opens when you mention"><div className="xp-chips">{trig.map((t) => <span key={t} className="xp-chip">{t}</span>)}</div></Section> : null}
        {toc.length ? <Section label="Inside"><ol className="xp-toc">{toc.map((t) => <li key={t}>{t}</li>)}</ol></Section> : null}
        {full ? <div className="xp-mem xp-md"><MdDoc text={k.body || k.text} /></div> : null}
        <div className="xp-actions">
          <button type="button" className="xp-ghost" onClick={() => setFull(!full)}><span className="xp-ico">{I.file}</span>{full ? "Hide it" : "Read it all"}</button>
          <button type="button" className="xp-ghost" onClick={onSettings}>Edit in Settings</button>
        </div>
      </div>
    );
  }
  if (!skills.length) {
    return (
      <div className="xp-tab">
        <div className="xp-emptycard">
          <svg width="120" height="84" viewBox="0 0 120 84" aria-hidden="true" className="xp-emptyart">
            <rect x="14" y="14" width="60" height="62" rx="8" className="a" /><rect x="44" y="8" width="60" height="62" rx="8" className="b" />
            <path d="M56 24h36M56 34h28M56 44h32" className="c" /><path d="M26 30h30M26 40h22M26 50h26" className="d" />
          </svg>
          <b>No skills yet</b>
          <p>A skill is a playbook it follows step by step. It writes one when a job goes well and you ask it to.</p>
          <button type="button" className="xp-primary" onClick={() => seedChat(s, chat, "Write a skill for the job you do most often for me, so you follow the same steps next time.")}>
            <span className="xp-ico">{I.chat}</span>Ask it to write one</button>
          <button type="button" className="lnk" onClick={onSettings}>Or add one in Settings</button>
        </div>
      </div>
    );
  }
  return (
    <div className="xp-tab">
      <div className="xp-sum"><span>{plural(skills.length, "skill")}</span>
        <button type="button" className="xp-ghost" onClick={onSettings}><span className="xp-ico">{I.plus}</span>New</button></div>
      <ul className="xp-cards">
        {skills.map((x) => (
          <li key={x.name}>
            <button type="button" className="xp-skill" onClick={() => setOpen(x.name)}>
              <span className="xp-skico">{I.tool}</span>
              <span className="xp-skill-t"><b>{skillTitle(x)}</b><span>{Math.max(1, Math.round(words(x) / 230))} min read</span></span>
              <span className="xp-ico dim">{I.right}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Learning
type Item = { kind: "learn" | "chat" | "you" | "quiet"; c: ExpertChange; title: string; sub: string };

function itemOf(c: ExpertChange): Item {
  const f = c.facts;
  if (c.label === "Update") {
    if (!c.changed) return { kind: "quiet", c, title: `Read ${plural(c.read, "entry", "entries")}, changed nothing`, sub: c.said };
    const title = f.added ? `Learned ${plural(f.added, "thing")}` : f.confirmed ? `Confirmed ${plural(f.confirmed, "thing")}`
      : f.removed ? `Retired ${plural(f.removed, "thing")}` : "Updated itself";
    return { kind: "learn", c, title, sub: c.said };
  }
  if (c.label.startsWith("Chat: ")) return { kind: "chat", c, title: "Changed in chat", sub: `“${c.label.slice(6)}”` };
  return { kind: "you", c, title: c.label, sub: "" };
}

function Stats({ f }: { f: ExpertChange["facts"] }) {
  return (
    <span className="xp-stats">
      {f.added ? <span className="add">+{f.added}</span> : null}
      {f.confirmed ? <span className="conf">↑{f.confirmed}</span> : null}
      {f.removed ? <span className="del">−{f.removed}</span> : null}
    </span>
  );
}

function TlItem({ it, onOpen }: { it: Item; onOpen: () => void }) {
  return (
    <li className={`xp-tl-i k-${it.kind}`}>
      <button type="button" onClick={onOpen}>
        <span className="xp-tl-head"><b>{it.title}</b><Stats f={it.c.facts} />{when(it.c.at)}</span>
        {it.sub ? <span className="xp-tl-sub">{it.sub}</span> : null}
      </button>
    </li>
  );
}

function Ring({ part, busy }: { part: number; busy: boolean }) {
  const r = 16, c = 2 * Math.PI * r;
  return (
    <svg className={`xp-ring${busy ? " busy" : ""}`} width="42" height="42" viewBox="0 0 42 42" aria-hidden="true">
      <circle cx="21" cy="21" r={r} className="track" />
      <circle cx="21" cy="21" r={r} className="fill" strokeDasharray={`${(c * Math.max(0, Math.min(1, part))).toFixed(1)} ${c.toFixed(1)}`} transform="rotate(-90 21 21)" />
    </svg>
  );
}

export type RunDetail = { sha: string; diff: string; facts?: ExpertFact[]; skills?: string[]; reply?: string; read?: { kind: string; title: string }[]; err?: string };

export function LearningTab({ s, waiting, changes, run, detail, onRun, onLearnNow, onDelete, idle }: {
  s: Expert; waiting: ExpertEntry[]; changes: ExpertChange[] | null; run: string | null; detail: RunDetail | null;
  onRun: (sha: string | null) => void; onLearnNow: () => void; onDelete: (name: string) => void;
  /** The last Learn now found nothing to learn: said by the button until something moves. */
  idle?: boolean;
}) {
  const [openEntry, setOpenEntry] = useState("");
  const [quietOpen, setQuietOpen] = useState<Set<string>>(new Set());
  const [raw, setRaw] = useState(false);
  const c = run ? changes?.find((x) => x.sha === run) : undefined;
  if (run) {
    const it = c ? itemOf(c) : null;
    const d = detail?.sha === run ? detail : null;
    return (
      <div className="xp-tab">
        <button type="button" className="xp-back" onClick={() => { onRun(null); setRaw(false); }}><span className="xp-ico">{I.back}</span>History</button>
        {it ? <div className="xp-runhead"><b>{it.title}</b><span>{fmtWhen(it.c.at)}{it.c.read ? ` · read ${plural(it.c.read, "entry", "entries")}` : ""}</span></div> : null}
        {!d ? <p className="xp-empty">Loading…</p> : d.err ? <p className="xp-err" role="alert">{d.err}</p> : <>
          {d.read?.length ? <Section label="It read"><div className="xp-chips">{d.read.map((r, i) => (
            <span key={i} className="xp-readchip"><span className={`xp-ov-kind k-${r.kind}`}>{KIND[r.kind] || "Note"}</span><span>{r.title}</span></span>
          ))}</div></Section> : null}
          {d.reply ? <Section label="It said"><div className="xp-said">
            <span className="xp-said-face" aria-hidden="true"><Face b={{ id: s.id, name: s.name, face: s.face }} /></span>
            <div className="xp-bubble xp-md"><MdDoc text={d.reply} /></div>
          </div></Section> : null}
          {d.facts?.length ? <Section label="What changed in memory" right={c ? <Stats f={c.facts} /> : null}>
            <ul className="xp-cards">{d.facts.map((f, i) => (
              <li key={i} className={`xp-dfact ${f.kind}`}>
                <span className="mark" aria-hidden="true">{f.kind === "added" ? "+" : f.kind === "removed" ? "−" : "↑"}</span>
                <span><Inline text={f.text} />{f.kind === "confirmed" ? <em> · now {f.n}×</em> : null}</span>
              </li>
            ))}</ul>
          </Section> : null}
          {d.skills?.length ? <Section label="Skills it changed"><div className="xp-chips">{d.skills.map((n) => <span key={n} className="xp-chip">{n}</span>)}</div></Section> : null}
          {!d.facts?.length && !d.skills?.length && !d.diff.trim() ? <p className="xp-none muted">It changed nothing.</p> : null}
          {d.diff.trim() ? <div className="xp-actions"><button type="button" className="xp-ghost" onClick={() => setRaw(!raw)}>{raw ? "Hide the raw diff" : "Show the raw diff"}</button></div> : null}
          {raw ? <DiffView diff={d.diff} /> : null}
        </>}
      </div>
    );
  }
  // Consecutive quiet runs fold into one line that opens to them.
  const rows: ({ quiet: Item[]; key: string } | Item)[] = [];
  for (const x of (changes || []).map(itemOf)) {
    const last = rows[rows.length - 1];
    if (x.kind === "quiet" && last && "quiet" in last) last.quiet.push(x);
    else if (x.kind === "quiet") rows.push({ quiet: [x], key: x.c.sha });
    else rows.push(x);
  }
  const n = waiting.length, convs = waiting.every((w) => !isText(w.kind));
  // Conversations in the folders it lives in (platform/lib/expert-places.ts) wait too: each folder's own run reads
  // them, and Learn now starts those first. 0 for an expert that lives nowhere.
  const inFolders = s.waiting || 0, all = n + inFolders;
  const dueAt = s.last_update ? s.last_update + 86400 : null, due = dueAt ? fmtIn(dueAt) : "";
  const title = s.updating ? "Learning now" : n ? `${plural(n, convs ? "conversation" : "entry", convs ? "conversations" : "entries")} waiting`
    : inFolders ? `${plural(inFolders, "conversation")} waiting in its folders` : "Nothing waiting";
  const sub = s.updating ? (n || !(s.places?.length || s.place_count) ? `Reading ${plural(n, "entry", "entries")}…` : "Reading what is new in its folders…") : !all ? "Learns once a day from new tasks, breakouts and chats"
    : due.startsWith("in ") ? `Learns on its own ${due}` : "Learns on its own soon";
  const part = s.updating ? 0.6 : all && s.last_update ? (Date.now() / 1000 - s.last_update) / 86400 : 0;
  return (
    <div className="xp-tab">
      <div className="xp-status">
        <div className="xp-status-row"><Ring part={part} busy={s.updating} /><span><b>{title}</b><span>{sub}</span></span></div>
        {all && !s.updating ? <div className="xp-status-act"><button type="button" className="xp-primary" onClick={onLearnNow}>Learn now</button>
          {idle ? <span role="status">Nothing new to learn.</span> : <span>reads it right away</span>}</div> : null}
      </div>
      {n ? <Section label="Waiting">
        <ul className="xp-cards">{[...waiting].reverse().map((w) => (
          <li key={w.name} className={`xp-wait${openEntry === w.name ? " open" : ""}`}>
            <div className="xp-wait-row">
              <button type="button" className="xp-wait-main" aria-expanded={openEntry === w.name} onClick={() => setOpenEntry(openEntry === w.name ? "" : w.name)}>
                <span className={`xp-ov-kind k-${isText(w.kind) ? "app" : w.kind}`}>{KIND[w.kind] || "Note"}</span><span className="xp-origin">{w.title}</span>{when(w.at)}
              </button>
              <button type="button" className="xp-x" aria-label={`Remove ${w.title} from waiting`} title="Remove from waiting" onClick={() => onDelete(w.name)}><span className="xp-ico">{I.x}</span></button>
            </div>
            {openEntry === w.name ? <div className="xp-wait-detail">
              {isText(w.kind) ? <div className="xp-md"><MdDoc text={w.text.split("\n").slice(1).join("\n")} /></div>
                : <p className="xp-none">It will read this conversation from where it last stopped.</p>}
            </div> : null}
          </li>
        ))}</ul>
      </Section> : null}
      <Section label="History">
        {!changes ? <p className="xp-none">Loading…</p> : !rows.length ? <p className="xp-none muted">Nothing learned yet.</p> : (
          <ol className="xp-tl">
            {rows.map((r) => "quiet" in r ? (
              r.quiet.length === 1 ? <TlItem key={r.key} it={r.quiet[0]} onOpen={() => onRun(r.quiet[0].c.sha)} /> : (
                <li key={r.key} className="xp-tl-fold">
                  <button type="button" className="xp-tl-q" aria-expanded={quietOpen.has(r.key)} onClick={() => {
                    const next = new Set(quietOpen); if (next.has(r.key)) next.delete(r.key); else next.add(r.key); setQuietOpen(next);
                  }}>
                    <span>{r.quiet.length} quiet runs · read {plural(r.quiet.reduce((a, q) => a + q.c.read, 0), "entry", "entries")}, nothing new</span>
                    <span className={`xp-ico dim${quietOpen.has(r.key) ? " up" : ""}`}>{I.down}</span>
                  </button>
                  {quietOpen.has(r.key) ? <ol className="xp-tl">{r.quiet.map((q) => <TlItem key={q.c.sha} it={q} onOpen={() => onRun(q.c.sha)} />)}</ol> : null}
                </li>
              )
            ) : <TlItem key={r.c.sha} it={r} onOpen={() => onRun(r.c.sha)} />)}
          </ol>
        )}
      </Section>
    </div>
  );
}
