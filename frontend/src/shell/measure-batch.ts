// ONE LAYOUT PER FRAME FOR EVERY SEARCH ROW'S MEASUREMENT (D1608). A search
// result row measures three things — its title's words (`--title-fit`), which
// match chips fit, whether its reply is a stub — and did so in its own layout
// effect: read, write, next row reads (a forced layout), write… With a few
// dozen rows mounting per keystroke that was ~1 s of forced layouts (owner's
// 663-row "fix", 2026-12-10). Here every job queued in a frame runs in two
// phases per stage: all reads, then all writes — one layout per stage, not
// one per row. The title stage goes first: its write moves what the chip and
// reply stage reads.
//
// Flushed on the next animation frame, which runs before that frame paints:
// a row that mounts in a commit is measured before anyone sees it.

/** A read that returns the write to make once every read is done. */
export type MeasureJob = () => (() => void) | void;

const stages: Map<object, MeasureJob>[] = [new Map(), new Map()];
let frame = 0;

function flush(): void {
  frame = 0;
  for (const jobs of stages) {
    const run = [...jobs.values()];
    jobs.clear();
    const writes: (() => void)[] = [];
    for (const read of run) {
      const write = read();
      if (write) writes.push(write);
    }
    for (const write of writes) write();
  }
}

/** Queue `job` for this frame under `owner` (a later job for the same owner
 *  replaces it). `stage` 0 runs before stage 1. Returns a cancel. */
export function measureSoon(owner: object, job: MeasureJob, stage: 0 | 1 = 1): () => void {
  if (typeof requestAnimationFrame !== "function") {
    const write = job();
    if (write) write();
    return () => {};
  }
  stages[stage]!.set(owner, job);
  if (!frame) frame = requestAnimationFrame(flush);
  return () => {
    if (stages[stage]!.get(owner) === job) stages[stage]!.delete(owner);
  };
}
