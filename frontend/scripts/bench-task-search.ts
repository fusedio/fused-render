// Benchmark the Tasks search's client half: `filterTasks` over the whole
// listing per keystroke, and the highlight runs a screenful of rows draws.
// Not a test and not in CI. Run from frontend/:
//
//   bun scripts/bench-task-search.ts [tasks.json]
//
// `tasks.json` is a saved `GET /api/tasks` answer (`{tasks: [...]}`); without
// one the listing is synthesised (1,666 rows, the owner's machine's count).
// The modules read `window`/`location` at import: the test preload's shim first.
import "../src/platform/lib/testPreload";
import { readFileSync } from "node:fs";
import type { Task } from "../src/platform/lib/api";
import { parseSearch } from "../src/platform/lib/search-query";
import { highlightRuns } from "../src/shell/search-highlight";
import { EMPTY_FILTERS, filterTasks, taskTextMatches } from "../src/shell/tasks-lib";

function synth(n: number): Task[] {
  const words = ["deploy", "rail", "search", "canvas", "worktree", "fix", "theme", "tabs", "review", "café"];
  return Array.from({ length: n }, (_, i) => ({
    key: `k${i}`, task_id: `TASK-${String(i + 1).padStart(3, "0")}`, project: `/Users/me/code/p${i % 40}`,
    target: `/Users/me/code/p${i % 40}`, session_id: `s-${i}`,
    title: `${words[i % 10]} the ${words[(i * 7) % 10]} thing #${i}`, title_source: "ai", description: "",
    model: "", effort: "", status: (["done", "in_progress", "blocked", "upcoming"] as const)[i % 4],
    failed: false, live: false, unread: 0, last_active: i, message_count: 3,
    last_reply: `Done — ${words[(i * 3) % 10]} updated`,
    messages: [{ message_id: "MSG-003", kind: "chat", body: `please ${words[(i * 5) % 10]} it`, at: i,
      ran_at: i, state: "sent", unread: false, entry_id: "", template_id: "", turn: "done", anchor: "" }],
    prs: i % 9 === 0 ? [{ repo: "fusedio/fused-render", number: 2000 + i, url: "" }] : [],
  }) as unknown as Task);
}

const file = process.argv[2];
const tasks: Task[] = file ? (JSON.parse(readFileSync(file, "utf8")).tasks as Task[]) : synth(1666);
const QUERIES = ["d", "de", "dep", "depl", "deploy", "deploy r", "deploy rail", '"the rail"', "t001", "#2797", "cafe"];

// Each keystroke parses anew; the haystacks are built on the first pass and
// reused (they are cached per task object), like a typing session.
const fresh = file ? (JSON.parse(readFileSync(file, "utf8")).tasks as Task[]) : synth(1666);
let t = performance.now();
for (const task of fresh) taskTextMatches(task, "x");
const first = performance.now() - t;

const per: number[] = [];
for (const q of QUERIES) {
  const runs: number[] = [];
  let kept = 0;
  for (let i = 0; i < 9; i++) {
    t = performance.now();
    kept = filterTasks(tasks, { ...EMPTY_FILTERS, search: q }).length;
    runs.push(performance.now() - t);
  }
  runs.sort((a, b) => a - b);
  per.push(runs[4]!);
  console.log(`${JSON.stringify(q).padEnd(14)} ${String(kept).padStart(5)} kept  ${runs[4]!.toFixed(2)} ms`);
}
per.sort((a, b) => a - b);
console.log(`tasks: ${tasks.length}; first pass (haystacks built): ${first.toFixed(1)} ms`);
console.log(`per keystroke: p50 ${per[Math.floor(per.length / 2)]!.toFixed(2)} ms, max ${per[per.length - 1]!.toFixed(2)} ms`);

// A screenful: 60 rows × the five strings a row marks.
const q = parseSearch("deploy rail");
t = performance.now();
let marks = 0;
for (let i = 0; i < 100; i++) {
  for (const task of tasks.slice(0, 60)) {
    for (const s of [task.title, task.last_reply ?? "", task.project, task.task_id, task.messages?.[0]?.body ?? ""]) {
      marks += highlightRuns(s, q).length;
    }
  }
}
console.log(`highlight, 60 rows × 5 strings: ${((performance.now() - t) / 100).toFixed(2)} ms per screen (${marks / 100} runs)`);
// Some imported module leaves a timer running; the numbers are out.
process.exit(0);
