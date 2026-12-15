// The expert pane's Folders tab, for where it lives (ExpertPane.tsx; platform/lib/expert-places.ts), in the pane's
// own rows and cards (the `xp-` rules). Its two views:
//   the list     every folder it has moved into, latest activity first: its name, its last reply there, what it
//                knows and what waits. A row opens that folder's chat in the middle column (`/bots/<id>/<folder>`).
//   one folder   while one of them is open, under "All folders": what it knows about the folder (read as fact cards,
//                edited as text), the conversations waiting to be learned, Learn from this folder now, Open folder, Remove.
// Data: the folders from state/places.ts (one shared poll); a folder's memory and waiting list on open, when its
// row moves and every 10 s while the page is visible.
import { useCallback, useEffect, useState, type MouseEvent } from "react";
import type { Expert } from "@platform/lib/experts";
import { placeCounts, placesApi, snippet, type ExpertPlace, type PlaceWaiting } from "@platform/lib/expert-places";
import { isPageHidden } from "@platform/lib/pause-while-hidden";
import { navigateUrl, spaLinkProps } from "@platform/lib/router";
import { Textarea } from "@platform/shadcn/ui/textarea";
import { placeHref } from "../routes";
import { actOnPlaces, refreshPlaces, removePlace } from "../state/places";
import { errMsg, showBanner } from "../state/store";
import { FactCard, I, Section, Tip, parseFacts, when } from "./ExpertTabs";
import { MdDoc } from "./MdDoc";

const REFRESH_MS = 10_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** An in-app link: a plain press navigates in place, a modified one is the browser's (a new tab). */
function link(href: string, then?: () => void) {
  return {
    href,
    onClick: (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      void navigateUrl(href);
      then?.();
    },
  };
}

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
    read().then((r) => { if (live) { setData(r); setErr(""); } }, (e) => { if (live) setErr(errMsg(e)); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data, err, reload: useCallback(() => setTick((n) => n + 1), []) };
}

// ------------------------------------------------------------------------------------------------ Folders
function FolderRow({ s, p, open, onShow }: { s: Expert; p: ExpertPlace; open: boolean; onShow?: () => void }) {
  const counts = placeCounts(p), said = snippet(p.last?.text);
  // `exists` false: the folder is gone, or the expert's patterns no longer match it.
  const chips = [...(p.exists ? [] : ["no longer lives here"]), ...counts];
  return (
    <li className="xp-row" data-folder={p.id}>
      <a className="xp-head xp-ov-link" title={`Open ${s.name}'s chat in ${p.dir}`} aria-current={open ? "page" : undefined} {...link(placeHref(s.id, p.id, location.search), open ? onShow : undefined)}>
        <span className="xp-line">
          <span className={`dot ${p.working ? "running" : "idle"}`} />
          <span className="xp-origin">{p.name}</span>
          {p.working ? <span>working</span> : null}
          {when(p.last?.at || p.created)}
        </span>
        {said ? <span className="xp-tl-sub">{said}</span> : null}
        {chips.length ? <span className="xp-chips">{chips.map((t) => <span key={t} className="xp-chip">{t}</span>)}</span> : null}
      </a>
    </li>
  );
}

/** `open`: the folder whose chat is in the middle column (its row is marked; a press on it shows the folder again, `onShow`). */
export function FoldersTab({ s, places, open, onShow }: { s: Expert; places: ExpertPlace[] | null; open: string | null; onShow?: () => void }) {
  if (!places) return <p className="xp-empty">Loading…</p>;
  if (!places.length) {
    return (
      <div className="xp-tab">
        <div className="xp-sum"><span>No folders yet</span></div>
        <Tip>{s.name} moves into a folder its patterns match the first time you open its card on that folder's New task page, or a task runs there.</Tip>
      </div>
    );
  }
  return (
    <div className="xp-ov">
      <div className="xp-ov-sec">
        <p className="xp-lbl">Folders · {places.length}</p>
        <ul className="xp-rows">{places.map((p) => <FolderRow key={p.id} s={s} p={p} open={p.id === open} onShow={onShow} />)}</ul>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ This folder
/** A memory file read as a document, edited in place: Edit swaps it for its text, Save writes it. */
function MemoryEditor({ text: read, empty, label, onSave }: { text: string; empty: string; label: string; onSave: (text: string, base: string) => Promise<{ text: string }> }) {
  // `base`: the text Edit started from, sent with the save, so a file that moved meanwhile (a learning run, the
  // expert's own note) is merged by the server and not overwritten. `saved`: the server's answer (the merged
  // text), shown until the pane's next read carries it.
  const [edit, setEdit] = useState<{ draft: string; base: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setSaved(null); }, [read]);
  const text = saved ?? read, draft = edit ? edit.draft : null;
  const setDraft = (v: string | null) => setEdit(v === null ? null : { draft: v, base: edit ? edit.base : text });
  const save = () => {
    if (!edit) return;
    setSaving(true);
    void onSave(edit.draft, edit.base).then((r) => { setSaved(r.text); setEdit(null); }, (e) => showBanner(errMsg(e))).finally(() => setSaving(false));
  };
  if (draft !== null) {
    return (
      <>
        <Textarea aria-label={label} autoFocus rows={12} className="max-h-[50vh]" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <div className="xp-actions">
          <button type="button" className="xp-primary" disabled={saving || draft === edit?.base} onClick={save}>{saving ? "Saving…" : "Save"}</button>
          <button type="button" className="xp-ghost" disabled={saving} onClick={() => setDraft(null)}>Cancel</button>
        </div>
      </>
    );
  }
  // Memory lines read as the expert's own do (ExpertTabs.tsx MemoryTab): one card a fact, the surest first.
  // Anything else in the file (a heading, a paragraph) and it is shown as written.
  const facts = parseFacts(text), lines = text.split("\n").filter((l) => l.trim() && !/^#/.test(l.trim())).length;
  const sorted = [...facts].sort((a, b) => b.n - a.n || b.date.localeCompare(a.date) || a.i - b.i);
  return (
    <>
      {!text.trim() ? <p className="xp-none muted">{empty}</p>
        : facts.length && facts.length === lines ? <ul className="xp-cards" aria-label={label}>{sorted.map((f) => <FactCard key={f.i} f={f} />)}</ul>
        : <div className="xp-mem xp-md" aria-label={label}><MdDoc text={text} /></div>}
      <div className="xp-actions"><button type="button" className="xp-ghost" title="Edit what it knows about this folder" onClick={() => setDraft(text)}>Edit</button></div>
    </>
  );
}

const WAIT_KIND: Record<PlaceWaiting["kind"], [string, string]> = { task: ["Task", "k-task"], chat: ["Chat", "k-chat"] };

/** One folder, under a way back to the list (`onList`). */
export function FolderTab({ s, p, onList }: { s: Expert; p: ExpertPlace; onList?: () => void }) {
  const moved = [s.id, p.id, p.last?.at, p.working, s.updating];
  const memory = useRead(() => placesApi.memory(s.id, p.id), [...moved, p.facts]);
  const waiting = useRead(() => placesApi.waiting(s.id, p.id), [...moved, p.waiting]);
  const items = waiting.data || [];
  // A Learn the server answered "nothing started" to: said by the buttons until something moves.
  const [idle, setIdle] = useState(false);
  useEffect(() => { setIdle(false); }, [p.waiting, p.last?.at, s.updating]);
  const learn = () => {
    setIdle(false);
    void actOnPlaces(s.id, () => placesApi.learn(s.id, p.id)).then((r) => { if (r && !r.started) setIdle(true); waiting.reload(); memory.reload(); });
  };
  return (
    <div className="xp-tab" data-folder={p.id}>
      {onList ? <button type="button" className="xp-back" onClick={onList}><span className="xp-ico">{I.back}</span>All folders</button> : null}
      <div className="xp-runhead"><b>{p.name}</b><span title={p.dir}>{[p.exists ? p.dir : `No longer lives in ${p.dir}`, p.working ? "working" : "", p.tasks_running ? `${plural(p.tasks_running, "task")} running` : ""].filter(Boolean).join(" · ")}</span></div>
      <Section label="What it knows about this folder">
        {memory.data === null ? <p className="xp-none">{memory.err || "Loading…"}</p> : (
          <MemoryEditor text={memory.data.text} label={`What ${s.name} knows about ${p.name}`} empty="Nothing yet. It learns from the tasks and chats in this folder."
            onSave={(text, base) => placesApi.saveMemory(s.id, p.id, text, base).then((saved) => { memory.reload(); void refreshPlaces(s.id, true); return saved; })} />
        )}
      </Section>
      <Section label={items.length ? `Waiting to learn · ${items.length}` : "Waiting to learn"}>
        {waiting.data === null ? <p className="xp-none">{waiting.err || "Loading…"}</p> : !items.length ? <p className="xp-none muted">Nothing waiting.</p> : (
          <ul className="xp-cards">{items.map((w, i) => {
            const [kind, tone] = WAIT_KIND[w.kind] || WAIT_KIND.chat;
            return (
              <li key={`${w.kind}:${w.title}:${w.at}:${i}`} className="xp-wait">
                <div className="xp-wait-row"><div className="xp-wait-main"><span className={`xp-ov-kind ${tone}`}>{kind}</span><span className="xp-origin">{w.title}</span>{when(w.at)}</div></div>
              </li>
            );
          })}</ul>
        )}
      </Section>
      <div className="xp-actions">
        <button type="button" className="xp-primary" disabled={!items.length || s.updating}
          title={s.updating ? "It is learning now" : items.length ? "Read what is waiting here right away" : "Nothing is waiting in this folder"}
          onClick={learn}>{s.updating ? "Learning…" : "Learn from this folder now"}</button>
        {p.exists ? <a className="xp-ghost" title={`Open ${p.dir}`} {...spaLinkProps(p.dir, { isDir: true })}>Open folder</a> : null}
        <button type="button" className="xp-ghost" title={`${s.name} leaves this folder: its chat here and what it knows about the folder move to the trash folder`}
          onClick={() => { void removePlace(s, p); }}>Remove</button>
      </div>
      {idle && !s.updating ? <p className="xp-none muted" role="status">Nothing new to learn.</p> : null}
    </div>
  );
}
