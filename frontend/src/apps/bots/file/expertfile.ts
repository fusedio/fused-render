// The `.fusedexpert` package client (docs/experts.md §17): the install page's read-only probe, its install POST,
// and the upload the Bots page's drop target uses to land a dropped package on disk first. The twin of botfile.ts,
// on `/api/experts/file/*` (experts/file_routes.py), with the same transport and error contract.
import { ApiError, request } from "../lib/api";

/** Whether this package's expert (keyed by the exported expert's id) is already here: `new` no match; `same` a
 *  match equal to the package; `update` a match that differs and was not edited here since it was installed (or
 *  is the exported expert itself); `diverged` a match edited here since (updating replaces those edits). */
export type ExpertFileState = "new" | "same" | "update" | "diverged";

export interface ExpertFileMatch {
  state: ExpertFileState;
  /** The matching expert here (null for `new`): the install's `target` in update mode. */
  existing: { id: string; name: string; face: Record<string, unknown> | null } | null;
  edited_here: boolean;
}

/** `new` makes an expert; `update` replaces the matching one's about, face, subject and skills in place. */
export type ExpertFileMode = "new" | "update";

export interface ExpertFileProbe {
  ok: true;
  /** The packaged name; `install_name` is what it will be called here (a taken name gets a number). */
  name: string;
  install_name: string;
  about: string;
  face: Record<string, unknown> | null;
  /** The agent it was exported with, and the one it will run on here (the next one switched on). */
  backend: string;
  run_backend: string;
  /** The charter's `## Subject` section ("" when it has none). */
  subject: string;
  skills: { name: string; description: string; files: number }[];
  /** Whether the file carries what the expert remembers. */
  memory: boolean;
  memory_bytes: number;
  exported_at: string;
  expert?: ExpertFileMatch;
}

const NEW_MATCH: ExpertFileMatch = { state: "new", existing: null, edited_here: false };

/** The probe's `expert` block, normalised: a missing block, an unknown state or a match with no expert to target
 *  all read as `new`. */
export function expertMatch(p: Pick<ExpertFileProbe, "expert">): ExpertFileMatch {
  const m = p.expert;
  if (!m || !["same", "update", "diverged"].includes(m.state) || !m.existing?.id) return NEW_MATCH;
  return m;
}

/** The radio's default: update an expert that is the same or only changed upstream; one edited here since it was
 *  installed defaults to a new one (updating would replace those edits). */
export const defaultMode = (m: ExpertFileMatch): ExpertFileMode => (m.state === "same" || m.state === "update" ? "update" : "new");

export interface ExpertFileInstallResult {
  ok: true;
  /** The new expert, or the updated one. */
  id: string;
  name: string;
  /** True when an existing expert was updated in place. */
  updated?: boolean;
}

/** The upload's cap, the server's too (file_routes.UPLOAD_MAX_BYTES). */
export const EXPERT_UPLOAD_MAX_BYTES = 8 << 20;

const BASE = "/api/experts/file";
const q = (path: string) => "?path=" + encodeURIComponent(path);

/** What installing would make: nothing is written. A non-package or corrupt file throws the server's sentence. */
export const probe = (path: string) => request<ExpertFileProbe>("GET", `${BASE}/install${q(path)}`, undefined, "expertfile-probe");

/** Make a new expert from the package, or (with `target`, the probe's `expert.existing.id`) update that one in
 *  place; `memory` brings what it remembers too. An update of an expert that is working throws a 409 whose body
 *  carries `busy: true` (`isBusy`); `force` stops the expert's sessions and learning run first. */
export const install = (path: string, memory: boolean, target?: string, force?: boolean) =>
  request<ExpertFileInstallResult>(
    "POST",
    `${BASE}/install`,
    { path, memory, ...(target ? { mode: "update", target, ...(force ? { force: true } : {}) } : { mode: "new" }) },
    "expertfile-install",
  );

/** The update was refused because the expert is working: the page offers to stop it and update. */
export const isBusy = (e: unknown): boolean => e instanceof ApiError && e.status === 409 && e.body?.busy === true;

/** Land a dropped package's bytes on disk (the File itself is the body); answers the path the install page opens. */
export async function upload(file: File): Promise<{ ok: true; path: string }> {
  const r = await fetch(`${BASE}/upload?name=` + encodeURIComponent(file.name), {
    method: "POST",
    headers: { "X-Fused": "1", "Content-Type": "application/octet-stream" },
    body: file,
    cache: "no-store",
  });
  const text = await r.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!r.ok) {
    const err = data && typeof data === "object" ? (data as { error?: unknown }).error : undefined;
    // Experts switched off: every /api/experts route answers the unknown-path 404.
    if (r.status === 404 && !err) throw new ApiError("Experts are switched off. Turn them on in Preferences, then drop the file again.", 404);
    throw new ApiError((err ? String(err) : "") || text.trim() || `${r.status} ${r.statusText}`, r.status);
  }
  return data as { ok: true; path: string };
}
