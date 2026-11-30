// The `.fusedexpert` package client (docs/experts.md §17): the install page's read-only probe, its install POST,
// and the upload the Bots page's drop target uses to land a dropped package on disk first. The twin of botfile.ts,
// on `/api/experts/file/*` (experts/file_routes.py), with the same transport and error contract.
import { ApiError, request } from "../lib/api";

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
}

export interface ExpertFileInstallResult {
  ok: true;
  /** The new expert. */
  id: string;
  name: string;
}

/** The upload's cap, the server's too (file_routes.UPLOAD_MAX_BYTES). */
export const EXPERT_UPLOAD_MAX_BYTES = 8 << 20;

const BASE = "/api/experts/file";
const q = (path: string) => "?path=" + encodeURIComponent(path);

/** What installing would make: nothing is written. A non-package or corrupt file throws the server's sentence. */
export const probe = (path: string) => request<ExpertFileProbe>("GET", `${BASE}/install${q(path)}`, undefined, "expertfile-probe");

/** Make a new expert from the package; `memory` brings what it remembers too. */
export const install = (path: string, memory: boolean) =>
  request<ExpertFileInstallResult>("POST", `${BASE}/install`, { path, memory }, "expertfile-install");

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
