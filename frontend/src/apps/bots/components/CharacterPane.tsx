// A character's preview column (platform/lib/characters.ts: Canvas Bot). Like an expert it has no browser, so the
// column is tabs in the expert pane's own strip, rows and cards (ExpertPane.tsx, ExpertTabs.tsx; the `xp-` rules):
//   Overview     what it is, how many canvases it lives in, whether it is learning and what waits (Learn now / Stop),
//                and its three settings, saved at once: on or off, the model, how much it thinks.
//   Skills       what it follows in every canvas: shipped with it, learned, or yours; each opens to its text and
//                has a switch; yours and learned ones are edited in the same form an expert's are.
//   Memory       what holds across canvases, edited in place, and the lessons canvases sent up that wait for the
//                next learning run.
//   Learned      the history of its memory and skills; a row opens to what was said and the diff.
//   This canvas  only while one of its sessions is open: that canvas's memory, what waits there, Learn from this
//                canvas now, Clear chat.
// Data: /api/characters/<id>/… per tab, on open, when the row moves and every 10 s while the page is visible.
import { useCallback, useEffect, useId, useState, type CSSProperties, type ReactNode } from "react";
import { backendOf, defaultEffortFor, effortsForModel, modelsOf, useAgentBackends } from "@platform/lib/agent-backends";
import { characterApi, learningLine, livesIn, residentStatusWord, type Character, type CharacterChange, type CharacterChangeDetail, type CharacterLesson, type CharacterSkill, type Resident, type ResidentWaiting } from "@platform/lib/characters";
import { effortLabel, listedModelIn } from "@platform/lib/model-vocab";
import { isPageHidden } from "@platform/lib/pause-while-hidden";
import { NativeSelect, NativeSelectOption } from "@platform/shadcn/ui/native-select";
import { Switch } from "@platform/shadcn/ui/switch";
import { Textarea } from "@platform/shadcn/ui/textarea";
import { useBotsRoute } from "../hooks/useBotsRoute";
import { faceOf } from "../lib/face";
import { fmtWhen, fmtWhenShort } from "../lib/format";
import { agoShort } from "../lib/memdiff";
import { SKILLS_CHANGED, actOnCharacter, leaveCanvas, refreshCharacter, residentClear, useCharacterDetail } from "../state/character";
import { openDialog, showBanner } from "../state/store";
import { FactCard, I, Ring, Section, Tip, parseFacts, skillTitle, when } from "./ExpertTabs";
import { Face } from "./Face";
import { MdDoc } from "./MdDoc";
import { DiffView, PaneTabs } from "./PaneParts";

type Tab = "overview" | "skills" | "memory" | "learned" | "canvas";
const REFRESH_MS = 10_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "3m ago" inside a sentence; the first minute reads "just now". */
const ago = (at: number) => { const s = agoShort(at, undefined, fmtWhenShort); return s === "now" ? "just now" : s; };

/** One read of the pane: again when `deps` move and every 10 s while the page is visible. `data` null until the
 *  first answer; a failed read keeps what was shown and says why. */
function useRead<T>(read: () => Promise<T>, deps: unknown[]): { data: T | null; err: string; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => { if (!isPageHidden()) setTick((n) => n + 1); }, REFRESH_MS);
    return () => window.clearInterval(t);
  }, []);
  useEffect(() => {
    let live = true;
    read().then((r) => { if (live) { setData(r); setErr(""); } }, (e) => { if (live) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data, err, reload: useCallback(() => setTick((n) => n + 1), []) };
}

// ------------------------------------------------------------------------------------------------ Overview
function Overview({ c }: { c: Character }) {
  useAgentBackends();  // the model lists are the agent catalog's: draw again once it has loaded
  const act = <T,>(call: () => Promise<T>) => actOnCharacter(c.id, call, showBanner);
  // A Learn now the server answered "nothing started" to: said under the button until something moves.
  const [idle, setIdle] = useState(false);
  useEffect(() => { setIdle(false); }, [c.waiting, c.last_learned, !!c.learning]);
  const status = c.learning ? "Learning now" : c.running ? "Working" : !c.enabled ? "Off" : c.waiting ? `${c.waiting} waiting to learn` : "Up to date";
  // The model and effort every resident's chat runs on, from the catalog the task page offers (ExpertDialog.tsx).
  const models = backendOf("claude").models;
  const model = listedModelIn(c.model, modelsOf("claude")) || c.model;
  const efforts = effortsForModel("claude", model);
  const effort = efforts.includes(c.effort) ? c.effort : defaultEffortFor("claude", model);
  const pickModel = (id: string) => {
    const list = effortsForModel("claude", id);
    void act(() => characterApi.patch(c.id, { model: id, effort: list.includes(c.effort) ? c.effort : list.length ? defaultEffortFor("claude", id) : "" }));
  };
  const title = c.learning ? learningLine(c.learning) : c.waiting ? `${c.waiting} waiting to learn` : "Nothing waiting";
  const sub = c.learning ? "It reads each canvas's new conversations, then works out what holds across them."
    : c.last_learned ? `Last learned ${ago(c.last_learned)}. Learns every night.` : "Has not learned yet. Learns every night.";
  return (
    <div className="xp-ov">
      <div className="xp-ov-card" style={{ "--face": faceOf({ id: c.id, name: c.name, face: c.face }).color } as CSSProperties}>
        <div className="xp-ov-who">
          <span className="xp-ov-face" aria-hidden="true"><Face b={{ id: c.id, name: c.name, face: c.face }} /></span>
          <span className="xp-ov-name">
            <b>{c.name}</b>
            <span className={`xp-ov-pill${c.learning || c.running ? " busy" : !c.enabled ? " off" : c.waiting ? " wait" : ""}`}>{status}</span>
          </span>
        </div>
        <p className="xp-ov-line">{livesIn(c.residents)}</p>
        <p className="xp-ov-sub">{c.about ? c.about.charAt(0).toUpperCase() + c.about.slice(1) : ""}</p>
      </div>
      <div className="xp-status">
        <div className="xp-status-row">
          <Ring part={c.learning ? (c.learning.phase === "distill" ? 0.9 : c.learning.total ? Math.max(0.1, c.learning.done / c.learning.total) : 0.5) : c.waiting ? 1 : 0} busy={!!c.learning} />
          <span><b>{title}</b><span title={c.last_learned ? fmtWhen(c.last_learned) : undefined}>{sub}</span></span>
        </div>
        <div className="xp-status-act">
          {c.learning
            ? <button type="button" className="xp-ghost" onClick={() => { void act(() => characterApi.stopLearn(c.id)); }}>Stop</button>
            : <button type="button" className="xp-primary" disabled={!c.waiting} title={c.waiting ? "Run the nightly learning now" : "Nothing is waiting to be learned"}
              onClick={() => { setIdle(false); void act(() => characterApi.learn(c.id)).then((r) => { if (r && !r.started) setIdle(true); }); }}>Learn now</button>}
          {idle && !c.learning ? <span className="xp-none muted" role="status">Nothing new to learn.</span> : null}
        </div>
      </div>
      <div className="xp-ov-sec">
        <p className="xp-lbl">Settings</p>
        <div className="xp-sum">
          <label htmlFor="chon">On in your canvases</label>
          <Switch id="chon" checked={c.enabled} onCheckedChange={(on) => { void act(() => characterApi.patch(c.id, { enabled: !!on })); }} />
        </div>
        <div className="xp-sum">
          <label htmlFor="chmodel">Model</label>
          <NativeSelect size="sm" id="chmodel" value={model} onChange={(e) => pickModel(e.target.value)}>
            {models.map((m) => <NativeSelectOption key={m.id} value={m.id}>{m.label}</NativeSelectOption>)}
            {models.some((m) => m.id === model) ? null : <NativeSelectOption value={model}>{model}</NativeSelectOption>}
          </NativeSelect>
        </div>
        {efforts.length ? (
          <div className="xp-sum">
            <label htmlFor="cheffort">Thinking</label>
            <NativeSelect size="sm" id="cheffort" value={effort} onChange={(e) => { void act(() => characterApi.patch(c.id, { effort: e.target.value })); }}>
              {efforts.map((v) => <NativeSelectOption key={v} value={v}>{effortLabel(v)}</NativeSelectOption>)}
            </NativeSelect>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Skills
const ORIGIN: Record<CharacterSkill["origin"], [string, string, string]> = {
  shipped: ["Shipped", "k-chat", "Came with it"],
  learned: ["Learned", "k-breakout", "It wrote this from what happened in your canvases"],
  user: ["Yours", "k-task", "You wrote this"],
};

function SkillsTab({ c, skills, reload }: { c: Character; skills: CharacterSkill[]; reload: () => void }) {
  const [open, setOpen] = useState("");
  const [busy, setBusy] = useState("");
  const toggle = (k: CharacterSkill, on: boolean) => {
    setBusy(k.name);
    void characterApi.saveSkill(c.id, k.name, { off: !on }).then(reload, (e) => showBanner(e instanceof Error ? e.message : String(e))).finally(() => setBusy(""));
  };
  const edit = <button type="button" className="xp-ghost" onClick={() => openDialog({ kind: "characterSkills", id: c.id })}><span className="xp-ico">{I.plus}</span>New</button>;
  if (!skills.length) {
    return (
      <div className="xp-tab">
        <div className="xp-sum"><span>No skills yet</span>{edit}</div>
        <Tip>A skill is a set of instructions for one kind of work. It writes one when the same thing works in several canvases, and every canvas gets it.</Tip>
      </div>
    );
  }
  return (
    <div className="xp-tab">
      <div className="xp-sum"><span>{plural(skills.length, "skill")}</span>{edit}</div>
      <ul className="xp-cards">
        {skills.map((k) => {
          const [word, tone, why] = ORIGIN[k.origin] || ORIGIN.user, on = !k.off, shown = open === k.name;
          return (
            <li key={k.name} className={`xp-wait${shown ? " open" : ""}`} data-skill={k.name}>
              <div className="xp-wait-row">
                <button type="button" className="xp-wait-main" aria-expanded={shown} onClick={() => setOpen(shown ? "" : k.name)}>
                  <span className={`xp-ov-kind ${tone}`} title={why}>{word}</span>
                  <span className={`xp-origin${on ? "" : " muted"}`}>{skillTitle({ ...k, text: k.body })}</span>
                </button>
                <span className="mr-3 inline-flex" title={on ? "On: used in every canvas" : "Off: not used"}>
                  <Switch size="sm" aria-label={`Use ${k.name}`} checked={on} disabled={busy === k.name} onCheckedChange={(v) => toggle(k, !!v)} />
                </span>
              </div>
              {shown ? (
                <div className="xp-wait-detail">
                  <p className="xp-none"><code>{k.name}</code>{k.origin === "learned" && k.learned_at ? <> · learned {ago(k.learned_at)}</> : null}</p>
                  {k.description ? <p className="xp-none">{k.description}</p> : null}
                  {k.body.trim() ? <div className="xp-mem xp-md"><MdDoc text={k.body} /></div> : null}
                  {k.origin === "shipped" ? null : (
                    <div className="xp-actions"><button type="button" className="xp-ghost" onClick={() => openDialog({ kind: "characterSkills", id: c.id, skill: k.name })}>Edit</button></div>
                  )}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Memory
/** A memory file read as a document, edited in place: Edit swaps it for its text, Save writes it. */
function MemoryEditor({ text: read, empty, label, onSave }: { text: string; empty: string; label: string; onSave: (text: string, base: string) => Promise<{ text: string }> }) {
  // `base`: the text Edit started from, sent with the save, so a file that moved meanwhile (a learning run, the
  // bot's own note) is merged by the server and not overwritten. `saved`: the server's answer (the merged text),
  // shown until the pane's next read carries it.
  const [edit, setEdit] = useState<{ draft: string; base: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setSaved(null); }, [read]);
  const text = saved ?? read, draft = edit ? edit.draft : null;
  const setDraft = (v: string | null) => setEdit(v === null ? null : { draft: v, base: edit ? edit.base : text });
  const save = () => {
    if (!edit) return;
    setSaving(true);
    void onSave(edit.draft, edit.base).then((r) => { setSaved(r.text); setEdit(null); }, (e) => showBanner(e instanceof Error ? e.message : String(e))).finally(() => setSaving(false));
  };
  if (draft !== null) {
    return (
      <>
        <Textarea aria-label={label} rows={12} className="max-h-[50vh]" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <div className="xp-actions">
          <button type="button" className="xp-primary" disabled={saving || draft === edit?.base} onClick={save}>{saving ? "Saving…" : "Save"}</button>
          <button type="button" className="xp-ghost" disabled={saving} onClick={() => setDraft(null)}>Cancel</button>
        </div>
      </>
    );
  }
  // Memory lines read as an expert's do (ExpertTabs.tsx MemoryTab): one card a fact, the surest first. Anything
  // else in the file (a heading, a paragraph) and it is shown as written.
  const facts = parseFacts(text), lines = text.split("\n").filter((l) => l.trim() && !/^#/.test(l.trim())).length;
  const sorted = [...facts].sort((a, b) => b.n - a.n || b.date.localeCompare(a.date) || a.i - b.i);
  return (
    <>
      {!text.trim() ? <p className="xp-none muted">{empty}</p>
        : facts.length && facts.length === lines ? <ul className="xp-cards" aria-label={label}>{sorted.map((f) => <FactCard key={f.i} f={f} />)}</ul>
        : <div className="xp-mem xp-md" aria-label={label}><MdDoc text={text} /></div>}
      <div className="xp-actions"><button type="button" className="xp-ghost" onClick={() => setDraft(text)}>Edit</button></div>
    </>
  );
}

function Lessons({ lessons }: { lessons: CharacterLesson[] }) {
  const [open, setOpen] = useState("");
  if (!lessons.length) return null;
  return (
    <Section label={`Lessons waiting · ${lessons.length}`}>
      <ul className="xp-cards">{lessons.map((l) => (
        <li key={l.file} className={`xp-wait${open === l.file ? " open" : ""}`}>
          <div className="xp-wait-row">
            <button type="button" className="xp-wait-main" aria-expanded={open === l.file} onClick={() => setOpen(open === l.file ? "" : l.file)}>
              {l.canvas ? <span className="xp-chip">{l.canvas}</span> : null}
              <span className="xp-origin">{l.text.split("\n").find((x) => x.trim())?.replace(/^[#\-*\s]+/, "") || "Lesson"}</span>{when(l.at)}
            </button>
          </div>
          {open === l.file ? <div className="xp-wait-detail"><div className="xp-md"><MdDoc text={l.text} /></div></div> : null}
        </li>
      ))}</ul>
    </Section>
  );
}

function MemoryTab({ c, memory, lessons, reload }: { c: Character; memory: string; lessons: CharacterLesson[]; reload: () => void }) {
  return (
    <div className="xp-tab">
      <Section label="What holds across canvases">
        <MemoryEditor text={memory} label={`${c.name}'s memory`} empty="Nothing yet. It adds a line when the same thing holds in more than one canvas."
          onSave={(text, base) => characterApi.saveMemory(c.id, text, base).then((r) => { reload(); return r; })} />
      </Section>
      <Lessons lessons={lessons} />
      {lessons.length ? null : <Tip>Each canvas's learning run sends up what might hold elsewhere. Those lessons wait here until the next run works them into this memory.</Tip>}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Learned
const CHANGE_TONE: Record<CharacterChange["kind"], string> = { learned: "k-learn", canvas: "k-learn", chat: "k-chat", edit: "k-you", settings: "k-quiet" };

function LearnedTab({ c, changes }: { c: Character; changes: CharacterChange[] }) {
  const [run, setRun] = useState<string | null>(null);
  const [detail, setDetail] = useState<(Partial<CharacterChangeDetail> & { sha: string; err?: string }) | null>(null);
  const open = (sha: string) => {
    setRun(sha);
    if (detail?.sha !== sha) {
      setDetail(null);
      void characterApi.change(c.id, sha).then((d) => setDetail({ ...d, sha }), (e) => setDetail({ sha, err: e instanceof Error ? e.message : String(e) }));
    }
  };
  if (run) {
    const row = changes.find((x) => x.sha === run), d = detail?.sha === run ? detail : null;
    const head = d?.label ? d as CharacterChange : row;
    return (
      <div className="xp-tab">
        <button type="button" className="xp-back" onClick={() => setRun(null)}><span className="xp-ico">{I.back}</span>History</button>
        {head ? <div className="xp-runhead"><b>{head.label}</b><span>{fmtWhen(head.at)}{head.canvas ? ` · ${head.canvas}` : ""}</span></div> : null}
        {!d ? <p className="xp-empty">Loading…</p> : d.err ? <p className="xp-err" role="alert">{d.err}</p> : <>
          {d.said ? <Section label="It said"><div className="xp-said">
            <span className="xp-said-face" aria-hidden="true"><Face b={{ id: c.id, name: c.name, face: c.face }} /></span>
            <div className="xp-bubble xp-md"><MdDoc text={d.said} /></div>
          </div></Section> : null}
          <Section label="What changed">{(d.diff || "").trim() ? <DiffView diff={d.diff} /> : <p className="xp-none muted">It changed nothing.</p>}</Section>
        </>}
      </div>
    );
  }
  return (
    <div className="xp-tab">
      {!changes.length ? <p className="xp-none muted">Nothing learned yet.</p> : (
        <ol className="xp-tl">
          {changes.map((x) => (
            <li key={x.sha} className={`xp-tl-i ${CHANGE_TONE[x.kind] || "k-learn"}`}>
              <button type="button" onClick={() => open(x.sha)}>
                <span className="xp-tl-head"><b>{x.label}</b>{when(x.at)}</span>
                {/* The canvas, unless the label already names it. */}
                {x.said || (x.canvas && !x.label.includes(x.canvas)) ? <span className="xp-tl-sub">{[x.label.includes(x.canvas) ? "" : x.canvas, x.said].filter(Boolean).join(" · ")}</span> : null}
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ This canvas
const WAIT_KIND: Record<ResidentWaiting["kind"], [string, string]> = { task: ["Task", "k-task"], chat: ["Chat", "k-chat"], note: ["Note", "k-app"] };

function CanvasTab({ c, r }: { c: Character; r: Resident }) {
  const memory = useRead(() => characterApi.residentMemory(r.id), [r.id, r.memory_lines, r.updated, !!c.learning]);
  const waiting = useRead(() => characterApi.residentWaiting(r.id), [r.id, r.waiting, r.updated, !!c.learning]);
  const act = <T,>(call: () => Promise<T>) => actOnCharacter(c.id, call, showBanner);
  const items = waiting.data || [], word = residentStatusWord(r.status);
  // A Learn the server answered "nothing started" to: said by the buttons until something moves.
  const [idle, setIdle] = useState(false);
  useEffect(() => { setIdle(false); }, [r.waiting, r.updated, !!c.learning]);
  return (
    <div className="xp-tab">
      <div className="xp-runhead"><b>{r.canvas.name}</b><span>{[r.canvas.env, word, r.tasks_running ? `${plural(r.tasks_running, "task")} running` : ""].filter(Boolean).join(" · ")}</span></div>
      <Section label="What it knows about this canvas">
        {memory.data === null ? <p className="xp-none">{memory.err || "Loading…"}</p> : (
          <MemoryEditor text={memory.data.text} label={`What ${c.name} knows about ${r.canvas.name}`} empty="Nothing yet. It learns from the tasks and chats in this canvas."
            onSave={(text, base) => characterApi.saveResidentMemory(r.id, text, base).then((saved) => { memory.reload(); void refreshCharacter(c.id, true); return saved; })} />
        )}
      </Section>
      <Section label={items.length ? `Waiting to learn · ${items.length}` : "Waiting to learn"}>
        {waiting.data === null ? <p className="xp-none">{waiting.err || "Loading…"}</p> : !items.length ? <p className="xp-none muted">Nothing waiting.</p> : (
          <ul className="xp-cards">{items.map((w, i) => {
            const [kind, tone] = WAIT_KIND[w.kind] || WAIT_KIND.note;
            return (
              <li key={`${w.kind}:${w.title}:${w.at}:${i}`} className="xp-wait">
                <div className="xp-wait-row"><div className="xp-wait-main"><span className={`xp-ov-kind ${tone}`}>{kind}</span><span className="xp-origin">{w.title}</span>{when(w.at)}</div></div>
              </li>
            );
          })}</ul>
        )}
      </Section>
      <div className="xp-actions">
        <button type="button" className="xp-primary" disabled={!items.length || !!c.learning}
          title={c.learning ? "A learning run is going" : items.length ? "Read what is waiting here right away" : "Nothing is waiting in this canvas"}
          onClick={() => { setIdle(false); void act(() => characterApi.learnResident(r.id)).then((res) => { if (res && !res.started) setIdle(true); waiting.reload(); memory.reload(); }); }}>Learn from this canvas now</button>
        <button type="button" className="xp-ghost" title="A fresh chat; the earlier one stays above it, folded" onClick={() => residentClear.current?.()}>Clear chat</button>
        <button type="button" className="xp-ghost" title={`${c.name} leaves this canvas: its chat here and what it knows about the canvas move to the trash folder`}
          onClick={() => { void leaveCanvas(c, r, "Leave", (m) => showBanner(m, { sticky: true })); }}>Leave this canvas</button>
      </div>
      {idle && !c.learning ? <p className="xp-none muted" role="status">Nothing new to learn.</p> : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ the pane
function GlobalTabs({ c, tab }: { c: Character; tab: Exclude<Tab, "overview" | "canvas"> }) {
  const moved = [c.id, c.updated, c.last_learned, !!c.learning, c.waiting];
  const skills = useRead(() => (tab === "skills" ? characterApi.skills(c.id) : Promise.resolve(null)), [...moved, tab]);
  const memory = useRead(() => (tab === "memory" ? Promise.all([characterApi.memory(c.id), characterApi.lessons(c.id)]) : Promise.resolve(null)), [...moved, tab]);
  const changes = useRead(() => (tab === "learned" ? characterApi.changes(c.id) : Promise.resolve(null)), [...moved, tab]);
  const cur = tab === "skills" ? skills : tab === "memory" ? memory : changes;
  // The Skills form (dialogs/CharacterSkills.tsx) saves outside this pane: it says so, and the list reads again.
  useEffect(() => {
    const on = () => skills.reload();
    window.addEventListener(SKILLS_CHANGED, on);
    return () => window.removeEventListener(SKILLS_CHANGED, on);
  }, [skills.reload]);
  if (cur.data === null) return cur.err ? <p className="xp-err" role="alert">{cur.err}</p> : <p className="xp-empty">Loading…</p>;
  return (
    <>
      {cur.err ? <p className="xp-err" role="alert">{cur.err}</p> : null}
      {tab === "skills" && skills.data ? <SkillsTab c={c} skills={skills.data} reload={skills.reload} /> : null}
      {tab === "memory" && memory.data ? <MemoryTab c={c} memory={memory.data[0].text} lessons={memory.data[1]} reload={memory.reload} /> : null}
      {tab === "learned" && changes.data ? <LearnedTab key={c.id} c={c} changes={changes.data} /> : null}
    </>
  );
}

export function CharacterPane({ c: row }: { c: Character }) {
  const route = useBotsRoute();
  const rid = route.kind === "bot" && route.id === row.id ? route.session || null : null;
  const d = useCharacterDetail(row.id);
  const c = d?.character || row;
  const r = rid ? d?.residents.find((x) => x.id === rid) : undefined;
  const [tab, setTab] = useState<Tab>(rid ? "canvas" : "overview");
  // Opening a session brings its canvas forward; leaving it leaves that tab.
  useEffect(() => { setTab((t) => (rid ? "canvas" : t === "canvas" ? "overview" : t)); }, [rid]);
  const uid = useId();
  const shown: Tab = tab === "canvas" && !r ? "overview" : tab;
  const n = (v: number | undefined) => (v ? <span className="xp-tabn">{v}</span> : null);
  const tabs: [Tab, ReactNode][] = [
    ["overview", "Overview"],
    ["skills", "Skills"],
    ["memory", "Memory"],
    ["learned", <>Learned{c.waiting ? <span className="xp-tabdot" role="img" aria-label={`${c.waiting} waiting`} /> : null}</>],
    ...(r ? [["canvas", <>This canvas{n(r.memory_lines)}</>] as [Tab, ReactNode]] : []),
  ];
  return (
    <div className="xpane" id="xpane">
      <PaneTabs label={c.name} tabs={tabs} tab={shown} onTab={setTab} uid={uid} />
      <div className="xp-panel" id={`${uid}-panel`} role="tabpanel" aria-labelledby={`${uid}-${shown}`} data-tab={shown}>
        {shown === "overview" ? <Overview c={c} />
          : shown === "canvas" && r ? <CanvasTab key={r.id} c={c} r={r} />
          : shown !== "canvas" ? <GlobalTabs c={c} tab={shown} /> : null}
      </div>
    </div>
  );
}
