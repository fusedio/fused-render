// Experts (docs/experts.md): the shared row shape and the list, in
// platform because the Bots page and the task chat both read them and neither
// may import the other.
import { useEffect, useState } from "react";
import { getJson } from "./api";
import { useAgentBackends } from "./agent-backends";
import { useExpertsEnabled } from "./experts-flag";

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

/** The experts, read once per mount while the flag is on; empty when off. */
export function useExperts(): Expert[] {
  const on = useExpertsEnabled();
  const [rows, setRows] = useState<Expert[]>([]);
  useEffect(() => {
    if (!on) return setRows([]);
    let live = true;
    listExperts().then((r) => live && setRows(r), () => {});
    return () => {
      live = false;
    };
  }, [on]);
  return rows;
}
