// The URL that lands on an app's entry page with Claude's chat open on a
// task's live run: the file's ordinary explorer URL, `_side=claude` — the chat
// door every task row builds (platform/lib/queue `chatUrl`), which a workspace
// opens in its right panel — and `run` so the chat's boot re-attaches to the
// run instead of showing its landing page: with no session id yet there is
// nothing else it could adopt. `model`/`effort` ride along when a composer's
// pickers were used, so the chat's own pills open showing what the turn
// actually ran with and the NEXT turn keeps it (the host carries both into the
// panel chat, shell/workspace workspace-lib `CHAT_DOOR_PARAMS`); omitted when
// empty, since an empty param would beat the chat's own detection.
//
// Platform-level because three surfaces make this hop — the Home hero after
// scaffolding, the app page's Migrate button, and the explorer topbar's — and
// an app may not import another app (check-boundaries).
//
// `backend` names the agent the run is on ("copilot") so the chat seeds its
// agent from the URL (ClaudeChat's boot reads `backend`) and never draws
// Claude's controls for a frame before the session record answers. Omitted
// for Claude and for "", the chat's own default.
import { urlForFsPath } from "@platform/lib/router";
import type { SessionEffort } from "@platform/lib/api";

export function appLandingUrl(
  entryHtml: string,
  runId: string,
  model: string = "",
  effort: SessionEffort = "",
  backend: string = "",
): string {
  const params = new URLSearchParams({ _side: "claude", run: runId });
  if (model) params.set("model", model);
  if (effort) params.set("effort", effort);
  if (backend && backend !== "claude") params.set("backend", backend);
  return urlForFsPath(entryHtml, "?" + params.toString());
}
