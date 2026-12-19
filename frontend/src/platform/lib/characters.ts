// Characters (fused_render/characters/, /api/characters): a bot that lives in many canvases at once. One ships,
// "Canvas Bot". In each canvas it has one RESIDENT: a single chat thread and that canvas's memory. A nightly
// learning run distills each canvas's conversations into its memory, and what holds across canvases into the
// character's own memory and skills.
//
// In platform because the Bots page (its row, sessions and pane) and the task chat's landing (its card in a
// canvas) both read them, and neither app may import the other. The wire shapes, the calls and the few sentences
// both surfaces say.
import { useEffect, useState } from "react";
import type { Face } from "./bot-face";
import { isPageHidden } from "./pause-while-hidden";

// ------------------------------------------------------------------ wire shapes ----
/** A learning run in progress: `digest` reads one canvas's new conversations (`done` of `total` canvases read so
 *  far), `distill` works out what holds across them. */
export interface CharacterLearning { phase: "digest" | "distill"; canvas: string; started: number; done: number; total: number }

export interface Character {
  id: string;
  key: string;
  name: string;
  about: string;
  scope: "canvas";
  face: Face | null;
  /** The model and effort every resident's chat runs on (the server pins them; the chat's pills are fixed). */
  model: string;
  effort: string;
  enabled: boolean;
  /** How many canvases it lives in. */
  residents: number;
  /** Residents with a turn going now. */
  running: number;
  /** Conversations, notes and lessons waiting for the next learning run. */
  waiting: number;
  learning: CharacterLearning | null;
  /** Epoch seconds; 0 = never. */
  last_learned: number;
  updated: number;
  /** The newest reply across all residents. */
  last: { text: string; at: number; canvas: string } | null;
}

export interface ResidentCanvas { id: string; env: string; name: string; dir: string; exists: boolean }

export interface Resident {
  id: string;
  character: string;
  /** The chat's target (`file`): a folder outside the canvas clone. */
  home: string;
  /** The chat's `expert` start field ("res-<id>:main"). */
  key: string;
  canvas: ResidentCanvas;
  /** `waiting`: a permission card or a question is open. */
  status: "idle" | "running" | "waiting";
  session_id: string | null;
  last: { role: string; text: string; at: number } | null;
  updated: number;
  created: number;
  /** Facts it holds about this canvas. */
  memory_lines: number;
  /** Conversations and notes waiting for learning. */
  waiting: number;
  /** Tasks running on this canvas now. */
  tasks_running: number;
}

export interface ResidentChat { session_id: string | null; folded: { session_id: string; at: number }[] }
export interface ResidentWaiting { kind: "task" | "chat" | "note"; title: string; at: number }
export interface CharacterSkill { name: string; description: string; body: string; off: boolean; origin: "shipped" | "learned" | "user"; learned_at: number }
export interface CharacterLesson { file: string; canvas: string; at: number; text: string }
export interface CharacterChange { sha: string; at: number; kind: "learned" | "canvas" | "edit" | "chat" | "settings"; label: string; canvas: string; said: string }
export interface CharacterChangeDetail extends CharacterChange { diff: string }
/** `GET /api/characters/for`: `character` null = the path is not inside a canvas clone, or the feature is off;
 *  `resident` null = this canvas has none yet. */
export interface CharacterFor {
  character: Character | null;
  resident: Resident | null;
  canvas: { env: string; name: string; dir: string } | null;
}

// ------------------------------------------------------------------ transport ----
/** A refused call, carrying the server's sentence (`{error}`) and the status. */
export class CharacterApiError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

async function request<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { ...(method === "GET" ? {} : { "X-Fused": "1" }), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    cache: "no-store",
  });
  let data: unknown = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const said = data && typeof data === "object" ? (data as { error?: unknown }).error : null;
    throw new CharacterApiError(typeof said === "string" && said ? said : `HTTP ${res.status}`, res.status);
  }
  return data as T;
}

const B = "/api/characters";
const cid = (id: string) => `${B}/${encodeURIComponent(id)}`;
const rid = (id: string) => `${B}/residents/${encodeURIComponent(id)}`;

export const characterApi = {
  list: () => request<{ characters?: Character[] }>("GET", B).then((r) => r.characters || []),
  get: (id: string) => request<{ character: Character; residents: Resident[] }>("GET", cid(id)),
  patch: (id: string, body: { model?: string; effort?: string; enabled?: boolean }) => request<{ character: Character }>("PATCH", cid(id), body),
  for: (path: string) => request<CharacterFor>("GET", `${B}/for?path=${encodeURIComponent(path)}`),
  /** Idempotent: makes the canvas's resident when it has none. */
  ensureResident: (id: string, path: string) => request<{ resident: Resident }>("POST", `${cid(id)}/residents`, { path }),

  resident: (id: string) => request<{ resident: Resident }>("GET", rid(id)),
  chat: (id: string) => request<ResidentChat>("GET", `${rid(id)}/chat`),
  clearChat: (id: string) => request<ResidentChat>("POST", `${rid(id)}/chat/clear`, {}),
  residentMemory: (id: string) => request<{ text: string }>("GET", `${rid(id)}/memory`),
  /** `base`: the text the editor started from. When the file moved since, the server merges and answers the merged text. */
  saveResidentMemory: (id: string, text: string, base?: string) =>
    request<{ text: string }>("PUT", `${rid(id)}/memory`, { text, ...(base === undefined ? {} : { base }) }),
  residentWaiting: (id: string) => request<{ items?: ResidentWaiting[] }>("GET", `${rid(id)}/waiting`).then((r) => r.items || []),
  learnResident: (id: string) => request<{ started: boolean }>("POST", `${rid(id)}/learn`, {}),
  /** The bot leaves this canvas: its chat and that canvas's memory go to the trash, shared knowledge stays. A 409
   *  (it is working there) throws with the server's sentence. */
  removeResident: (id: string) => request<{ ok?: boolean }>("DELETE", rid(id)),

  memory: (id: string) => request<{ text: string }>("GET", `${cid(id)}/memory`),
  saveMemory: (id: string, text: string, base?: string) =>
    request<{ text: string }>("PUT", `${cid(id)}/memory`, { text, ...(base === undefined ? {} : { base }) }),
  skills: (id: string) => request<{ skills?: CharacterSkill[] }>("GET", `${cid(id)}/skills`).then((r) => r.skills || []),
  saveSkill: (id: string, name: string, body: { description?: string; body?: string; off?: boolean; new?: boolean }) =>
    request<{ skill: CharacterSkill }>("PUT", `${cid(id)}/skills/${encodeURIComponent(name)}`, body),
  deleteSkill: (id: string, name: string) => request<{ ok: true }>("DELETE", `${cid(id)}/skills/${encodeURIComponent(name)}`),
  lessons: (id: string) => request<{ lessons?: CharacterLesson[] }>("GET", `${cid(id)}/lessons`).then((r) => r.lessons || []),
  changes: (id: string) => request<{ changes?: CharacterChange[] }>("GET", `${cid(id)}/changes`).then((r) => r.changes || []),
  change: (id: string, sha: string) => request<CharacterChangeDetail>("GET", `${cid(id)}/changes/${encodeURIComponent(sha)}`),
  /** Run the whole cycle now. A 409 (one is running) throws with the server's sentence. */
  learn: (id: string) => request<{ started: boolean }>("POST", `${cid(id)}/learn`, {}),
  stopLearn: (id: string) => request<{ ok: true }>("POST", `${cid(id)}/learn/stop`, {}),
};

// ------------------------------------------------------------------ what both surfaces say ----
const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** A resident's status in the page's words (the bots' own: "running", "waiting for you"); "" while idle. */
export function residentStatusWord(status: Resident["status"]): string {
  return status === "running" ? "running" : status === "waiting" ? "waiting for you" : "";
}

/** The card's one line under the name: what it knows of this canvas, or that it is new here. */
export function knowsLine(r: Pick<Resident, "memory_lines"> | null): string {
  const k = r?.memory_lines || 0;
  return k > 0 ? `Knows ${n(k, "thing")} about this canvas` : "New here: ask me about this canvas";
}

/** A learning run in one line: which canvas it reads (and how far along), or that it distills. */
export function learningLine(l: CharacterLearning): string {
  if (l.phase === "distill") return "Distilling what holds across canvases";
  const at = l.total > 0 ? ` (${Math.min(l.done + 1, l.total)} of ${l.total})` : "";
  return l.canvas ? `Learning: reading ${l.canvas}${at}` : `Learning${at}`;
}

/** A session row's small counts: what it knows, what waits for learning, the tasks running there. Empty parts
 *  are left out. */
export function residentCounts(r: Pick<Resident, "memory_lines" | "waiting" | "tasks_running">): string[] {
  return [
    r.memory_lines > 0 ? `knows ${n(r.memory_lines, "thing")}` : "",
    r.waiting > 0 ? `${r.waiting} waiting to learn` : "",
    r.tasks_running > 0 ? `${n(r.tasks_running, "task")} running` : "",
  ].filter(Boolean);
}

/** A reply as one plain line: its markdown marks and line breaks gone. An underscore goes only where it is
 *  emphasis (at a word's edge): inside a word it is part of a name (`air_quality_daily`, `America/New_York`). */
export const snippet = (text?: string | null): string => (text ?? "")
  .replace(/[*`#>]+/g, "")
  .replace(/(^|[^\p{L}\p{N}_])_+|_+(?=[^\p{L}\p{N}_]|$)/gu, "$1")
  .replace(/\s+/g, " ").trim().slice(0, 160);

/** "Lives in 3 canvases" / "Lives in no canvas yet". */
export function livesIn(count: number): string {
  return count > 0 ? `Lives in ${n(count, "canvas", "canvases")}` : "Lives in no canvas yet";
}

/** The canvas's own page. */
export const canvasHref = (c: Pick<ResidentCanvas, "env" | "name">): string =>
  `/canvases/${encodeURIComponent(c.env)}/${encodeURIComponent(c.name)}`;

// ------------------------------------------------------------------ the landing's read ----
const FOR_MS = 10_000;

/** The character living where `path` is (the task chat's landing): null while unknown, when the path is in no
 *  canvas clone, when the feature is off or the server does not have it (a 404, a failed read). Re-read every 10 s
 *  while the page is visible, so the card's line follows the resident. `reload` reads now. */
export function useCharacterFor(path: string | null | undefined): { found: CharacterFor | null; loaded: boolean; reload: () => void } {
  const [state, setState] = useState<{ path: string; found: CharacterFor | null } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => { if (!isPageHidden()) setTick((k) => k + 1); }, FOR_MS);
    return () => window.clearInterval(t);
  }, []);
  useEffect(() => {
    if (!path) { setState(null); return; }
    let live = true;
    characterApi.for(path).then(
      (r) => { if (live) setState({ path, found: r && r.character ? r : null }); },
      // No such route (an older server), or the read failed: the feature is simply not there.
      () => { if (live) setState((was) => (was && was.path === path ? was : { path, found: null })); },
    );
    return () => { live = false; };
  }, [path, tick]);
  const mine = state && state.path === path ? state : null;
  return { found: mine?.found ?? null, loaded: !!mine || !path, reload: () => setTick((k) => k + 1) };
}
