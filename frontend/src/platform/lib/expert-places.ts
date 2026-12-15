// Where an expert lives (fused_render/experts/places.py, /api/experts/…/places): its settings hold patterns
// ("Lives in"), and in every folder one matches it has ONE ongoing chat and a memory of that folder, both kept in
// the expert's own home. Each of those is a `ExpertPlace` here; the UI calls it a folder.
//
// In platform because the Bots page (the expert's Folders tab and a folder's chat) and the task chat's landing
// (the expert's card in a folder it lives in) both read them, and neither app may import the other. The wire
// shapes, the calls and the few sentences both surfaces say.
import { useEffect, useState } from "react";
import type { Face } from "./bot-face";
import { isPageHidden } from "./pause-while-hidden";

// ------------------------------------------------------------------ wire shapes ----
/** One folder an expert lives in (routes.py `PlaceRow`). */
export interface ExpertPlace {
  id: string;
  /** The expert's id. */
  expert: string;
  /** The chat's `expert` start field ("<expert>:place.<id>"). */
  key: string;
  /** The chat's target (`file`): a folder inside the expert's home, never the folder it is about. */
  home: string;
  /** The folder it lives in, and that folder's name. */
  dir: string;
  name: string;
  /** False once the folder is gone or moved: the row stays until the user removes it. */
  exists: boolean;
  created: number;
  /** Its last reply there. */
  last: { text: string; at: number } | null;
  /** Lines it holds about this folder. */
  facts: number;
  /** Conversations waiting for the next learning run. */
  waiting: number;
  /** A turn of its chat there is going. */
  working: boolean;
  /** Tasks running in the folder now. */
  tasks_running: number;
}

/** An expert that lives where a path is (`GET /api/experts/here`); `place` null until the first open makes one. */
export interface ExpertHere {
  id: string;
  name: string;
  about: string;
  face: Face | null;
  backend: string;
  model: string;
  effort: string;
  /** The folder it lives in here (the path itself, or the ancestor a pattern matched). */
  dir: string;
  place: ExpertPlace | null;
}

export interface PlaceChat { session_id: string | null; folded: { session_id: string; at: number }[] }
export interface PlaceWaiting { kind: "chat" | "task"; title: string; at: number }

// ------------------------------------------------------------------ transport ----
/** A refused call, carrying the server's sentence (`{error}`, else `{detail}`) and the status. */
export class PlaceApiError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

async function request<T>(method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { ...(method === "GET" ? {} : { "X-Fused": "1" }), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    cache: "no-store",
  });
  let data: unknown = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const o = data && typeof data === "object" ? (data as { error?: unknown; detail?: unknown }) : null;
    const said = [o?.error, o?.detail].find((v) => typeof v === "string" && v.trim());
    throw new PlaceApiError(typeof said === "string" ? said.trim() : `HTTP ${res.status}`, res.status);
  }
  return data as T;
}

const B = "/api/experts";
const at = (id: string, pid?: string) => `${B}/${encodeURIComponent(id)}/places${pid === undefined ? "" : `/${encodeURIComponent(pid)}`}`;

export const placesApi = {
  /** The experts living where `path` (a file or a folder) is; none from a server without the route. */
  here: (path: string) => request<{ experts?: ExpertHere[] }>("GET", `${B}/here?path=${encodeURIComponent(path)}`)
    .then((r) => (r && Array.isArray(r.experts) ? r.experts : [])),
  /** Latest activity first. */
  list: (id: string) => request<{ places?: ExpertPlace[] }>("GET", at(id)).then((r) => (r && Array.isArray(r.places) ? r.places : [])),
  /** Idempotent: makes the folder's place when it has none. Refused (400) when the expert does not live there. */
  ensure: (id: string, path: string) => request<{ place: ExpertPlace }>("POST", at(id), { path }).then((r) => r.place),
  get: (id: string, pid: string) => request<{ place: ExpertPlace }>("GET", at(id, pid)).then((r) => r.place),
  /** The expert leaves the folder: its chat there and what it knows about the folder go to the trash. */
  remove: (id: string, pid: string) => request<unknown>("DELETE", at(id, pid)),
  chat: (id: string, pid: string) => request<PlaceChat>("GET", `${at(id, pid)}/chat`),
  clearChat: (id: string, pid: string) => request<PlaceChat>("POST", `${at(id, pid)}/chat/clear`, {}),
  memory: (id: string, pid: string) => request<{ text?: string }>("GET", `${at(id, pid)}/memory`).then((r) => ({ text: r?.text || "" })),
  /** `base`: the text the edit started from, so a file that moved since is merged by the server, not overwritten.
   *  Answers the text now on disk (the sent one, from a server that does not say). */
  saveMemory: (id: string, pid: string, text: string, base?: string) =>
    request<{ text?: string } | null>("PUT", `${at(id, pid)}/memory`, { text, ...(base === undefined ? {} : { base }) })
      .then((r) => ({ text: typeof r?.text === "string" ? r.text : text })),
  waiting: (id: string, pid: string) => request<{ waiting?: PlaceWaiting[] }>("GET", `${at(id, pid)}/waiting`)
    .then((r) => (r && Array.isArray(r.waiting) ? r.waiting : [])),
  /** This folder's learning run now. `started` false: nothing was waiting. */
  learn: (id: string, pid: string) => request<{ started: boolean }>("POST", `${at(id, pid)}/learn`, {}),
};

// ------------------------------------------------------------------ "Lives in" ----
/** The settings field's text as patterns: one per line, trimmed, blanks and repeats dropped. */
export function parsePatterns(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const p = line.trim();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** Patterns as the settings field shows them. */
export const patternsText = (patterns: readonly string[] | null | undefined): string => (patterns || []).join("\n");

// ------------------------------------------------------------------ what both surfaces say ----
const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** The card's one line under the name: what it knows of this folder, or that it is new here. */
export function knowsLine(p: Pick<ExpertPlace, "facts"> | null | undefined): string {
  const k = p?.facts || 0;
  return k > 0 ? `Knows ${n(k, "thing")} about this folder` : "New here";
}

/** A folder row's small counts: what it knows, what waits for learning, the tasks running there. Empty parts are
 *  left out. */
export function placeCounts(p: Pick<ExpertPlace, "facts" | "waiting" | "tasks_running">): string[] {
  return [
    p.facts > 0 ? `knows ${n(p.facts, "thing")}` : "",
    p.waiting > 0 ? `${p.waiting} waiting to learn` : "",
    p.tasks_running > 0 ? `${n(p.tasks_running, "task")} running` : "",
  ].filter(Boolean);
}

/** A reply as one plain line: its markdown marks, link addresses and line breaks gone. An underscore goes only where it is
 *  emphasis (at a word's edge): inside a word it is part of a name (`air_quality_daily`, `America/New_York`). */
export const snippet = (text?: string | null): string => (text ?? "")
  .replace(/!?\[([^\]]*)\]\([^)]*(?:\)|$)/g, "$1")  // a link is its words; one the server cut short too
  .replace(/[*`#>]+/g, "")
  .replace(/(^|[^\p{L}\p{N}_])_+|_+(?=[^\p{L}\p{N}_]|$)/gu, "$1")
  .replace(/\s+/g, " ").trim().slice(0, 160);

/** Whether an expert's row says it lives anywhere: it has a pattern, or a folder it once moved into is still
 *  listed. An expert with neither looks as it always did (no Folders tab). */
export const livesSomewhere = (s: { places?: readonly string[] | null; place_count?: number | null }): boolean =>
  (s.places?.length || 0) > 0 || (s.place_count || 0) > 0;

// ------------------------------------------------------------------ the landing's read ----
const HERE_MS = 10_000;

/** An absolute path on disk: the only kind of target an expert can live at (a chat about a URL has none). */
export const isDiskPath = (path: string | null | undefined): path is string => !!path && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path));

/** The experts living where `path` is (the task chat's landing): none while unknown, for a target that is no path
 *  on disk, and from a server that does not have the route (a 404, a failed read). Re-read every 10 s while the page
 *  is visible, so a card's line follows its folder. `reload` reads now. */
export function useExpertsHere(path: string | null | undefined): { experts: ExpertHere[]; loaded: boolean; reload: () => void } {
  const [state, setState] = useState<{ path: string; experts: ExpertHere[] } | null>(null);
  const [tick, setTick] = useState(0);
  const on = isDiskPath(path);
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => { if (!isPageHidden()) setTick((k) => k + 1); }, HERE_MS);
    return () => window.clearInterval(t);
  }, [on]);
  useEffect(() => {
    if (!on || !path) { setState(null); return; }
    let live = true;
    placesApi.here(path).then(
      (experts) => { if (live) setState((was) => (was && was.path === path && JSON.stringify(was.experts) === JSON.stringify(experts) ? was : { path, experts })); },
      // No such route (an older server), or the read failed: keep what this path showed, else nothing lives here.
      () => { if (live) setState((was) => (was && was.path === path ? was : { path, experts: [] })); },
    );
    return () => { live = false; };
  }, [on, path, tick]);
  const mine = state && state.path === path ? state : null;
  return { experts: mine?.experts ?? NONE, loaded: !!mine || !on, reload: () => setTick((k) => k + 1) };
}
const NONE: ExpertHere[] = [];
