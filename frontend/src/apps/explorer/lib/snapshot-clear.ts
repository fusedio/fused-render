// THE one way any surface in this shell drops `_snapshot`: clears the shared
// resolved-snapshot singleton (platform/lib/snapshot-param.ts) and writes the
// URL.
//
// Extracted because THREE call sites used to each hand-roll this clear
// (Preview.tsx's `backToLive`, its resolve effect's 404 branch, and
// `useSnapshotForFolder.ts`'s own `backToLive`), and they drifted (code
// review, round 3, findings 2 and 3). One function, every clear path calls
// it, is what makes a FOURTH clear path (a future one) hard to get wrong the
// same way again — there is nothing left to duplicate.
import { replaceSearch } from "@platform/lib/router";
import { setResolvedSnapshot } from "@platform/lib/snapshot-param";
import { writeQueryParam } from "./preview-side";

/** Clear `_snapshot` for the whole shell: the singleton and the URL.
 *  Callers still own their OWN local mirror of the singleton (Preview.tsx's
 *  `resolvedSnapshotState`,
 *  `useSnapshotForFolder`'s local state) — this does not know about those,
 *  the same reason `setResolvedSnapshot` alone never re-renders anything
 *  (see snapshot-param.ts's own comment). Call this, then clear the local
 *  mirror the same way every existing caller already does.
 *
 *  ROUND 5, ITEM A: the URL write (`replaceSearch`) only happens when it
 *  would actually CHANGE the URL. Both `usePreviewSnapshot` and
 *  `useSnapshotForFolder` call this unconditionally from their effect's
 *  `!isSha(raw)` early-return branch — the branch that runs on EVERY
 *  ordinary render with no `_snapshot` param at all, not only the ones
 *  genuinely clearing a previous one. `replaceSearch` routes through
 *  `history.replaceState`, which main.tsx wraps to dispatch
 *  `fused:urlchange` UNCONDITIONALLY (it does not compare old/new url) —
 *  and `urlVersion` (bumped by that event, `platform/lib/hooks.ts`'s
 *  `useUrlVersion`) is in the dep array of both of those very effects. An
 *  unconditional write here is therefore a same-tick infinite loop on every
 *  page with no `_snapshot`: effect -> write -> event -> urlVersion bump ->
 *  effect -> write -> ... — observed for real as a
 *  "history.replaceState() more than 100 times per 10 seconds"
 *  SecurityError and a totally blank explorer. Comparing the COMPUTED
 *  search string against the current one (rather than just checking
 *  whether `_snapshot` is present) is the robust guard: it also covers a
 *  caller some day asking this to drop a DIFFERENT already-absent param, or
 *  `_snapshot` being present but already stripped by an intervening write.
 *  The singleton clear is cheap and side-effect-free the second time, so it
 *  still runs unconditionally — only the write that can trigger the loop is
 *  guarded. */
export function clearShellSnapshot(): void {
  setResolvedSnapshot(null);
  const search = writeQueryParam(
    location.search.replace(/^\?/, ""),
    "_snapshot",
    null
  );
  const nextUrl = location.pathname + (search ? "?" + search : "");
  if (nextUrl !== location.pathname + location.search) {
    replaceSearch(nextUrl);
  }
}
