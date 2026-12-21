// Experts (docs/experts.md): the shared row shape and the list, in
// platform because the Bots page and the task chat both read them and neither
// may import the other.
import { useEffect, useState } from "react";
import { getJson, postJson } from "./api";
import { useAgentBackends } from "./agent-backends";

export interface Expert {
  id: string;
  name: string;
  about: string;
  folder: string;
  face: Record<string, unknown> | null;
  home: string;
  /** The agent its sessions run on ("claude" | "copilot" | "cursor"; experts/store.py BACKENDS): the main
   *  chat, a breakout and the learning run alike. */
  backend: string;
  /** The model and effort every one of its sessions runs on (experts/store.py): fixed in its settings, never
   *  the chat's pills. `effort` "" is the agent's own default. */
  model: string;
  effort: string;
  working: boolean;
  /** When it was made (epoch seconds; 0 unknown): its place in the Bots list until it has a chat. */
  created: number;
  last: { text: string; at: number } | null;
  /** A learning run in progress, and when the last one ended (epoch seconds). */
  updating: boolean;
  last_update: number | null;
  /** A learning run ended since its Learning tab was last opened. */
  new: boolean;
  /** Pinned to the top of the Bots list. */
  pinned?: boolean;
  /** The app that owns it (its `fused-app-id`; "" or absent = its own expert), and that app's name when it is
   *  installed here: the quiet "from <App>" line. */
  app?: string;
  app_name?: string | null;
  /** Where it lives (platform/lib/expert-places.ts): its patterns, one per entry ("Lives in" in its settings; none =
   *  it lives nowhere), how many folders it has moved into, and the conversations waiting to be learned across them. */
  places?: string[];
  place_count?: number;
  waiting?: number;
}

/** The agents an expert may run on, in fallback order (experts/store.py BACKENDS). */
export const EXPERT_AGENTS = ["claude", "copilot", "cursor"] as const;

/** The agent an expert set to `backend` runs on (experts/store.py `run_backend`): its own while that is on in
 *  Preferences, else the next expert-capable one that is. The server saves that move (`settle_backend`); this
 *  answers the same for a row read before it. Its own too until the catalog has
 *  loaded (the first-frame rows list Copilot and Cursor as off) and when none is on. */
export function useExpertAgent(backend: string | null | undefined): string {
  const agents = useAgentBackends();
  const own = backend || "claude";
  const on = (id: string) => agents.backends.some((b) => b.id === id);
  if (!agents.loaded || on(own)) return own;
  return EXPERT_AGENTS.find(on) || own;
}

export const listExperts = () => getJson<Expert[]>("/api/experts");

/** The experts, read once per mount. */
export function useExperts(): Expert[] {
  const [rows, setRows] = useState<Expert[]>([]);
  useEffect(() => {
    let live = true;
    listExperts().then((r) => live && setRows(r), () => {});
    return () => {
      live = false;
    };
  }, []);
  return rows;
}

// ---- experts an app owns (docs/experts.md, app-owned experts) ------------------------------------------------

/** Where an app's declared expert stands on this Mac (experts/owned.py `resolve`): `ready` found, `off` Experts is
 *  switched off, `removed` the user deleted it here, `pending` its packed file is being installed, `missing` it is
 *  not here (a failed install says why in `error`). */
export type OwnedState = "ready" | "removed" | "missing" | "pending";

/** The expert's row as the app door lists it (experts/appdoor.py `roster`): the fields the app page reads. */
export interface OwnedExpertRow {
  id: string;
  name: string;
  description?: string;
  busy?: boolean;
  face?: Record<string, unknown> | null;
}

/** One expert an app declares: `declared` is the id its page names (the author's), `expert` the one standing for
 *  it here (its own id on an installer's Mac), null unless ready. */
export interface OwnedExpert {
  declared: string;
  state: OwnedState;
  expert: OwnedExpertRow | null;
  /** The expert's name here, else its packed file's, else null. */
  name?: string | null;
  /** This Mac holds the original expert (its author's): only such a one is (re)packed. */
  source?: boolean;
  /** A usable packed file is in the app folder: what Restore installs from. */
  packed?: boolean;
  /** Why a `missing` one is not here (a failed install), else null. */
  error?: string | null;
}

/** What publishing packed (experts/owned.py `pack`): the export, share and publish answers carry it as
 *  `experts`. `written` the packed files this call (re)wrote, `included` every packed file that travels (written now
 *  or left as it was). A refused expert is not (re)packed; the app went anyway, and a `stale` one still carries an
 *  earlier packed version (its `why` says so). */
export interface PackedExperts {
  written?: string[];
  included?: { id: string; name: string; skills: number }[];
  refused?: { id: string; name: string; why: string; stale?: boolean }[];
}

/** The packed file of the expert an app declares as `id` (experts/owned.py `packed_name`). */
export const packedFileName = (id: string) => `expert-${id}.fusedexpert`;

const baseName = (p: string) => p.split(/[\\/]/).pop() || p;

/** `why` as the end of our sentence: no closing full stop of its own (ours is added). */
const clause = (s: string) => s.trim().replace(/[.\s]+$/, "");

/** The included rows this pack call actually (re)wrote: matched to `written` by the packed file's name. */
export function writtenExperts(p: PackedExperts | null | undefined): { id: string; name: string }[] {
  if (!p) return [];
  const wrote = new Set((p.written || []).map(baseName));
  return (p.included || []).filter((e) => e && wrote.has(packedFileName(e.id)));
}

/** The sentences a share or export says about the app's expert(s): "Includes the expert X." only for one this
 *  call wrote (so a routine publish with nothing changed says nothing), and every refusal ("X was not packed:
 *  why."). Empty when there is nothing to say. */
export function packedExpertLines(p: PackedExperts | null | undefined): string[] {
  if (!p) return [];
  return [
    ...writtenExperts(p).map((e) => (e.name?.trim() ? `Includes the expert ${e.name.trim()}.` : "Includes the app's expert.")),
    ...(p.refused || []).map((e) => {
      const who = e.name?.trim() || "The app's expert";
      const why = plainReason(e.why);
      return why ? `${who} was not packed: ${why}.` : `${who} was not packed.`;
    }),
  ];
}

/** The app page's toast after "Pack expert": what this call wrote and refused, else whether the app already carries its expert(s). */
export function packToast(r: PackedExperts | null | undefined, app: string): string {
  const said = packedExpertLines(r);
  if (said.length) return said.join(" ");
  const names = (r?.included ?? []).map((e) => e.name?.trim()).filter(Boolean) as string[];
  if (names.length === 1) return `${names[0]} is already packed.`;
  if (names.length > 1) return `${names.join(", ")} are already packed.`;
  if (r?.included?.length) return "Its expert is already packed.";
  return `Nothing to pack for ${app}.`;
}

/** A server's reason fit to show a person: null for what reads as a raw exception (a bare class name, an errno, a
 *  traceback, a quoted key) or nothing at all. Otherwise trimmed, without its closing full stop, so a caller ends
 *  the sentence once. Conservative: when unsure, null, and the caller says its own plain sentence. */
export function plainReason(s: unknown): string | null {
  const t = typeof s === "string" ? clause(s) : "";
  if (!t || t.length > 300) return null;
  if (!/\s/.test(t)) return null; // "BadZipFile", "KeyError", "'name'": one token is never a sentence
  if (/^[\['"({<]|Errno|Traceback|Exception\b|\b[A-Z][A-Za-z]*Error\b|File "|line \d+ column \d+|\n/.test(t)) return null;
  return t;
}

/** `plainReason` with a capital first letter: a reason that stands as its own sentence (add the full stop). */
export function plainSentence(s: unknown): string | null {
  const t = plainReason(s);
  return t ? t[0]!.toUpperCase() + t.slice(1) : null;
}

const owned = (app: string) => "?app=" + encodeURIComponent(app);
export const ownedExperts = {
  list: (app: string) => getJson<{ experts: OwnedExpert[] }>("/api/experts/owned" + owned(app)).then((r) => r.experts || []),
  /** "Add expert" › a new one: made and named by the app in one step. */
  create: (app: string, name: string, about: string) =>
    postJson<{ id?: string; expert?: { id: string } }>("/api/experts/owned/create", { app, name, about }),
  /** "Add expert" › an existing one: refused (the server's sentence) when another app owns it. */
  link: (app: string, expert: string) => postJson<unknown>("/api/experts/owned/link", { app, expert }),
  unlink: (app: string, expert: string) => postJson<unknown>("/api/experts/owned/unlink", { app, expert }),
  pack: (app: string) => postJson<PackedExperts>("/api/experts/owned/pack", { app }),
  /** A removed one back: the tombstone cleared, then installed again from the app's packed file. Answers the
   *  rows after it (`experts`); the restored one is not `ready` when its install failed (its `error` says why). */
  restore: (app: string, expert: string) =>
    postJson<{ ok?: boolean; expert?: unknown; experts?: OwnedExpert[] }>("/api/experts/owned/restore", { app, expert }),
};
