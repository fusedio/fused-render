// Pure (no fetch, no DOM): read by apps/canvases/sync-state, whose tests run
// it on plain objects, and by canvas-open's startSyncForOpen.

/** sync/start's 409 `owned` refusal (another fused-render process is this
 *  clone's one writer): the object carrying its `owner`, else null. The body
 *  says it flat or under `detail`. */
export function ownedConflict(e: unknown): { owner?: unknown } | null {
  if (!e || typeof e !== "object") return null;
  const { status, body } = e as { status?: unknown; body?: unknown };
  if (status !== 409 || !body || typeof body !== "object") return null;
  const flat = body as { code?: unknown; owner?: unknown; detail?: unknown };
  if (flat.code === "owned") return flat;
  const detail = flat.detail;
  if (detail && typeof detail === "object" && (detail as { code?: unknown }).code === "owned") {
    return detail as { owner?: unknown };
  }
  return null;
}
