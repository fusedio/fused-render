// ONE LAYOUT PER FRAME FOR EVERY SEARCH ROW'S MEASUREMENT (D1608). A search
// result row asks whether its italic reply is squeezed to a stub; asked in
// each row's own layout effect (read, write, the next row's read forcing a
// layout) a few dozen rows mounting per keystroke cost ~1 s (owner's 663-row
// "fix", 2026-12-10). Here every job queued in a frame runs in two phases:
// all reads, then all writes — one layout, not one per row.
//
// Flushed on the next animation frame, which runs before that frame paints:
// a row that mounts in a commit is measured before anyone sees it.

/** A read that returns the write to make once every read is done. */
export type MeasureJob = () => (() => void) | void;

const jobs = new Map<object, MeasureJob>();
let frame = 0;

function flush(): void {
  frame = 0;
  const run = [...jobs.values()];
  jobs.clear();
  const writes: (() => void)[] = [];
  for (const read of run) {
    const write = read();
    if (write) writes.push(write);
  }
  for (const write of writes) write();
}

/** Queue `job` for this frame under `owner` (a later job for the same owner
 *  replaces it). Returns a cancel. */
export function measureSoon(owner: object, job: MeasureJob): () => void {
  if (typeof requestAnimationFrame !== "function") {
    const write = job();
    if (write) write();
    return () => {};
  }
  jobs.set(owner, job);
  if (!frame) frame = requestAnimationFrame(flush);
  return () => {
    if (jobs.get(owner) === job) jobs.delete(owner);
  };
}
