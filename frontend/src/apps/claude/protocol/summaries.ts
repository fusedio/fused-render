// The chat's per-tool WORDING, as pure functions. Every string here is read off
// `fused_render/templates/claude/template.html` (`T`) so the native transcript
// and the legacy template describe the same call the same way — the two naming
// one tool differently on one screen is a bug that only ever shows up as
// confusion (T:13795-13815).
//
// Two rules the callers depend on:
//   * nothing here truncates a permission payload. An Allow hands the tool its
//     input verbatim, so a card that rendered a prefix would ask the user to
//     approve bytes they never saw (T:13805-13876);
//   * every value is stringified rather than coerced — a stray object must read
//     as its contents, never as "[object Object]".
import { expertCard, expertOf, expertToolLabel } from "../experts/tool-labels";
import { canvasToolLabel } from "../experts/view-card";
import { SECRET_FALLBACK_LABEL, secretAsk, secretOutcomeOfOutput, secretReceipt } from "../ui/secret-card-state";
import type {
  PermissionMode,
  PermissionRow,
  Question,
  QuestionOption,
  Segment,
  SwitchableMode,
  ToolSegment,
} from "./types";

/** T:13761-13762 — the two tools whose cards are not approvals. */
export const PLAN_TOOL = "ExitPlanMode";
export const ANSWERABLE_TOOL = "AskUserQuestion";
/** The open-canvas ask's card (D1471; agent.CANVAS_OPEN_TOOL): no real tool,
 *  so its card is OpenCanvasCard, not an approval. */
export const CANVAS_OPEN_TOOL = "OpenCanvas";
/** The private secret ask (agent.SECRET_TOOL): its card takes a value the
 *  server files away, and the agent only ever gets a path. */
export const SECRET_TOOL = "request_secret";

/** T:13743-13745 — where "allow all of these for the rest of the reply" is a
 *  proportionate offer. Everything else gets Allow/Deny only. */
export const WHOLE_TOOL_GRANTABLE: ReadonlySet<string> = new Set([
  "Edit",
  "Write",
  "Read",
  "Glob",
  "Grep",
  "NotebookEdit",
]);

/** T:13756 — modes a card may switch the RUNNING session into. */
export const SWITCHABLE_MODES: ReadonlySet<string> = new Set<SwitchableMode>(["acceptEdits", "auto", "risky"]);

/** T:11845 — the picker's words for a mode, reused by a resolved perm card. */
export { PERMISSION_LABELS } from "@platform/lib/permission-modes";

/** T:11911 — the strictest mode is the default. */
export const DEFAULT_PERMISSION: PermissionMode = "prompt";

/** T:13767 — mirrors agent.py's NOTE_LIMIT (D146). */
export const PLAN_NOTE_LIMIT = 2000;

/** T:14017 — the "Other" box's ceiling, flat (the composer's). */
export const OTHER_MAX_H = 200;

/** T:15238 — held together with `max-height: calc(14 * 1.55em)` on the diff. */
export const CHIP_DIFF_CLIP_LINES = 14;

/** agent.py SEGMENT_OUTPUT_CAP. The server caps `output` already; this is the
 *  defensive twin so an uncapped path cannot put a megabyte in a chip. */
export const CHIP_OUTPUT_CAP = 4000;

/** T:15160 — only the two states worth MARKING. `ok` draws nothing (a column of
 *  ticks is decoration); `running` is drawn by CSS as a real spinning ring. */
export const TOOL_STATUS_GLYPH: Record<string, string> = { running: "", ok: "", error: "✗" };

/** A value as text, JSON-encoded when it is not a string (never coerced). */
function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return "";
  return JSON.stringify(v) ?? "";
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

/** T:15234-15236 — lines in a string, counting "" as zero: an Edit that only
 *  adds text has no removed lines, and "-1" would be a lie about the change. */
export function segLineCount(v: unknown): number {
  return typeof v === "string" && v !== "" ? v.split("\n").length : 0;
}

/** T:13795-13812 — an MCP tool arrives as `mcp__<server>__<tool>`; the useful
 *  half is the last segment. Everything else is returned untouched. The RAW
 *  wire name is never lost: both call sites keep it as the element's `title`. */
export function prettyToolName(name: unknown): string {
  const raw = String(name === undefined || name === null ? "" : name);
  const m = /^mcp__(.+?)__(.+)$/.exec(raw);
  if (!m) return raw;
  return m[1].replace(/_+/g, " ") + ": " + m[2].replace(/_+/g, " ");
}

/** T:13913 — the pretty name as a BUTTON label ("Always approve every X call"). */
export function permCardLabel(pretty: string): string {
  return pretty.length > 28 ? pretty.slice(0, 27) + "…" : pretty;
}

/** THE COPILOT HOST'S SIDECAR on every tool input (docs/COPILOT_BACKEND.md
 *  D14): `{kind, title}` off the ACP `tool_call`. Plumbing, never a field the
 *  tool was called with, so no dump shows it; `kind` is the hint a chip for a
 *  tool name we do not know (Copilot's free-text `title`) still has. */
export const ACP_KEY = "_acp";

/** THE CODEX HOST'S SIDECAR (docs/CODEX_BACKEND.md D14): `{type, itemId}` off
 *  the app-server item. Nothing reads it — it is for logs and tests — but it
 *  rides every input, so it is plumbing exactly as `_acp` is and no dump or
 *  leftover row shows it. */
export const CODEX_KEY = "_codex";

/** Every host sidecar: keys on a tool input that the tool was not called with. */
export const SIDECAR_KEYS: readonly string[] = [ACP_KEY, CODEX_KEY];

export function acpOf(input: unknown): { kind: string; title: string } | null {
  const acp = asRecord(asRecord(input)[ACP_KEY]);
  const kind = typeof acp.kind === "string" ? acp.kind : "";
  const title = typeof acp.title === "string" ? acp.title : "";
  return kind || title ? { kind, title } : null;
}

/** The input with the sidecars taken out — what an unknown tool's dump shows. */
export function withoutAcp(input: unknown): Record<string, unknown> {
  const inp = asRecord(input);
  if (!SIDECAR_KEYS.some((k) => k in inp)) return inp;
  return Object.fromEntries(Object.keys(inp).filter((k) => !SIDECAR_KEYS.includes(k)).map((k) => [k, inp[k]]));
}

/** A COPILOT EDIT (D14) carries the change as one unified `diff` string, not
 *  as `old_string`/`new_string`. True when that is the shape in hand. */
function isDiffEdit(inp: Record<string, unknown>): boolean {
  return typeof inp.diff === "string" && inp.old_string === undefined && inp.new_string === undefined;
}

/** The diff's own lines, without the `diff`/`index`/`---`/`+++` header before
 *  the first hunk — the path is already printed above the block. */
function diffBody(diff: string): string[] {
  const lines = diff.replace(/\n$/, "").split("\n");
  const hunk = lines.findIndex((l) => l.startsWith("@@"));
  if (hunk <= 0) return lines;
  const header = lines.slice(0, hunk).every((l) => /^(diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(l) || l === "");
  return header ? lines.slice(hunk) : lines;
}

/** `+added -removed` of an Edit in either shape. */
export function editLineCounts(input: unknown): { added: number; removed: number } {
  const inp = asRecord(input);
  if (isDiffEdit(inp)) {
    const body = diffBody(inp.diff as string);
    return {
      added: body.filter((l) => l.startsWith("+")).length,
      removed: body.filter((l) => l.startsWith("-")).length,
    };
  }
  return { added: segLineCount(inp.new_string), removed: segLineCount(inp.old_string) };
}

/** T:13781-13786 — an Edit's `old_string`/`new_string` as one `-`/`+` marked
 *  block. TWO call sites (the approval card and the transcript's Edit chip),
 *  and the two showing the same edit differently would be a bug.
 *
 *  A Copilot Edit's unified `diff` is ALREADY that block (`+`/`-`/` ` per
 *  line, `@@` per hunk), so it is passed through, headers dropped. */
export function formatEditDiff(input: unknown): string {
  const inp = asRecord(input);
  if (isDiffEdit(inp)) return diffBody(inp.diff as string).join("\n");
  const mark = (v: unknown, ch: string) =>
    str(v)
      .split("\n")
      .map((line) => ch + " " + line)
      .join("\n");
  return mark(inp.old_string, "-") + "\n" + mark(inp.new_string, "+");
}

/** T:13871-13876 — whatever `summarizePermission` did not render, verbatim.
 *  `Object.fromEntries`, not `{}` + assignment: a payload DEFINES an own
 *  `__proto__` key and assignment would silently lose it (D161). */
export function leftoverInput(
  input: unknown,
  covered: readonly string[] | undefined,
): Record<string, unknown> | null {
  const inp = asRecord(input);
  const seen = covered ?? [];
  const rest = Object.keys(inp).filter((k) => seen.indexOf(k) < 0);
  return rest.length ? Object.fromEntries(rest.map((k) => [k, inp[k]])) : null;
}

export interface PermissionSummary {
  /** The one-line context under the header ("" when the tool has none). */
  sub: string;
  /** The verbatim payload for the `<pre>` ("" when there is none). */
  body: string;
  /** Input keys this summary RENDERED — drives `leftoverInput`. */
  covered: string[];
}

/** T:13816-13866 — what the user is actually being asked to allow. Nothing
 *  truncates; `covered` is derived from what was actually rendered. */
export function summarizePermission(row: Pick<PermissionRow, "tool" | "input">): PermissionSummary {
  const inp = asRecord(row.input);
  const used: string[] = [];
  const show = (k: string) => {
    const v = str(inp[k]);
    if (v) used.push(k);
    return v;
  };
  // An alternation: record only the winner.
  const pick = (...keys: string[]) => {
    for (const k of keys)
      if (inp[k]) {
        used.push(k);
        return str(inp[k]);
      }
    return "";
  };
  const out = (sub: string, body: string): PermissionSummary => ({ sub, body, covered: used });
  // The host sidecars are never asked about (see ACP_KEY, CODEX_KEY).
  for (const k of SIDECAR_KEYS) if (k in inp) used.push(k);

  // A task's new expert or a change to the app's own: what it is, in words (experts/tool-labels).
  const expert = expertCard(row.tool, inp);
  if (expert) {
    for (const k of expert.covered) if (k in inp) used.push(k);
    return out(expert.sub, expert.body);
  }
  switch (row.tool) {
    case "Bash":
      return out(show("description"), show("command"));
    case "Edit": {
      const path = show("file_path");
      show("replace_all"); // rendered as the annotation below, so it is covered
      // Marked covered here, rendered by formatEditDiff off the raw input.
      show("old_string");
      show("new_string");
      show("diff"); // a Copilot Edit's change, the same block (formatEditDiff)
      return out(path + (inp.replace_all ? "  (every occurrence)" : ""), formatEditDiff(inp));
    }
    case "Write":
      return out(show("file_path"), show("content"));
    case "NotebookEdit":
      return out(show("notebook_path"), show("new_source"));
    case "Read":
      return out(pick("file_path", "path"), "");
    case "Glob":
    case "Grep": {
      const where = show("path");
      const glob = show("glob");
      return out([where, glob ? "in " + glob : ""].filter(Boolean).join("  "), show("pattern"));
    }
    case "WebFetch":
    case "WebSearch":
      return out(pick("url", "query"), show("prompt"));
  }
  // Unknown tool: the whole object is the body, so every key is covered —
  // bar the host sidecars, which are not part of the call.
  const bare = withoutAcp(inp);
  const keys = Object.keys(bare);
  used.push(...keys);
  return out("", keys.length ? JSON.stringify(bare, null, 2) : "");
}

export interface PermChoice {
  text: string;
  decision: "allow" | "deny";
  scope: "once" | "session" | "exact";
  /** "" or the mode to switch the running session into. */
  mode: "" | SwitchableMode;
  /** The accent-filled button — exactly one, and Enter's target. */
  primary: boolean;
  /** Tooltip, on the escalation and Always approve buttons. */
  title?: string;
  /** Drawn after Deny as a quiet link-style button, not as a peer of the three. */
  secondary?: boolean;
}

/** The buttons a card offers: Approve, Always approve, Deny, then (when it makes
 *  sense) the quiet "let Claude decide from here" link. "Always approve" is the
 *  whole-tool session grant for the file tools and "this exact command, this
 *  chat" for Bash; any other tool has no safe thing to remember, so it gets no
 *  such button. `liveMode` is the mode the run is ACTUALLY in as reported by
 *  poll, never the picker's param. */
export function permChoices(
  row: Pick<PermissionRow, "tool">,
  liveMode?: PermissionMode | "",
  /** The agent's name for the escalation row (D18); Claude's words otherwise. */
  agent = "Claude",
): PermChoice[] {
  const choices: PermChoice[] = [
    { text: "Approve", decision: "allow", scope: "once", mode: "", primary: true },
  ];
  if (WHOLE_TOOL_GRANTABLE.has(row.tool)) {
    choices.push({
      text: "Always approve",
      decision: "allow",
      scope: "session",
      mode: "",
      primary: false,
      title: `Approve every ${permCardLabel(prettyToolName(row.tool))} call for the rest of this chat.`,
    });
  } else if (row.tool === "Bash") {
    choices.push({
      text: "Always approve",
      decision: "allow",
      scope: "exact",
      mode: "",
      primary: false,
      title: "Approve this exact command, and only this one, for the rest of this chat.",
    });
  }
  choices.push({ text: "Deny", decision: "deny", scope: "once", mode: "", primary: false });
  // Only Claude's own cards can move a live session into Ask when risky: the
  // other agents' hosts take the mode from the picker.
  if (agent === "Claude" && (liveMode || DEFAULT_PERMISSION) === "prompt") {
    choices.push({
      text: "Allow, and ask only when risky",
      decision: "allow",
      scope: "once",
      mode: "risky",
      primary: false,
      secondary: true,
      title:
        "Runs safe and low-risk actions on its own from here and holds the rest, " +
        "and anything dangerous, for you.",
    });
  }
  // Never mid-plan: this button's whole job is to loosen a strict mode, and
  // doing that from a side-door tool card would leave plan mode through a door
  // that is not the plan card.
  if ((liveMode || DEFAULT_PERMISSION) !== "auto" && liveMode !== "plan") {
    choices.push({
      text: `Allow, and let ${agent} decide from here`,
      decision: "allow",
      scope: "once",
      mode: "auto",
      primary: false,
      secondary: true,
      title:
        `Stops asking for what ${agent} judges safe; it still escalates anything ` +
        "it will not vouch for.",
    });
  }
  return choices;
}

export interface ChipSummaryParts {
  /** What the call DID. Fixed width in the row; ellipsizes from the right. */
  lead: string;
  /** The file it did it to. The one shrinkable half, clipped from the LEFT so
   *  the filename survives ("" for every tool without a path). */
  path: string;
}

/** T:15255-15325 — the one-liner beside the tool name, in TWO halves because
 *  the halves do not clip the same way. Always ONE line: this is a `<summary>`. */
export function toolChipSummaryParts(seg: Pick<ToolSegment, "name" | "input"> | null | undefined): ChipSummaryParts {
  const inp = asRecord(seg?.input);
  // First line only, with an ellipsis when there was more — the clip has to be
  // visible, or a heredoc reads as a one-line command.
  const line1 = (v: unknown) => {
    const s = str(v).split("\n");
    return s[0] + (s.length > 1 ? " …" : "");
  };
  const pick = (...keys: string[]) => {
    for (const k of keys) if (inp[k]) return line1(inp[k]);
    return "";
  };
  const where = (v: unknown) => (str(v) ? "  in " + line1(v) : "");
  const lead = (text: string): ChipSummaryParts => ({ lead: text, path: "" });

  switch (seg?.name) {
    case "Bash":
      return lead("$ " + line1(inp.command));
    case "Read":
    case "NotebookEdit":
      return { lead: "", path: pick("file_path", "path", "notebook_path") };
    case "Glob":
    case "Grep":
      return lead(line1(inp.pattern) + where(inp.path || inp.glob));
    case "Edit": {
      // +added -removed FIRST: a path is long enough to be clipped by the
      // summary's ellipsis, and a count that only shows on short paths is a
      // count you cannot rely on.
      const { added, removed } = editLineCounts(inp);
      const counts = "+" + added + " -" + removed;
      return { lead: counts, path: pick("file_path") };
    }
    case "Write":
      return { lead: "+" + segLineCount(inp.content), path: pick("file_path") };
    case "Task":
    case "Agent":
      return lead(pick("description", "subagent_type"));
    case "Monitor":
      return lead(pick("description", "command"));
    case "TodoWrite": {
      const todos = Array.isArray(inp.todos) ? inp.todos : [];
      const done = todos.filter((t) => asRecord(t).status === "completed").length;
      return lead(done + "/" + todos.length + " done");
    }
    case "WebFetch":
    case "WebSearch":
      return lead(pick("url", "query"));
    case PLAN_TOOL:
      // Not the plan's first line — that is a heading or a preamble, which
      // describes nothing. What the row has to say is that a plan HAPPENED.
      return lead("proposed a plan");
    case ANSWERABLE_TOOL: {
      const asked = (Array.isArray(inp.questions) ? inp.questions : []).find((q) => {
        const item = asRecord(q);
        return typeof item.question === "string" && item.question;
      });
      return lead(asked ? line1(asRecord(asked).question) : "");
    }
  }
  // Unknown tool — every MCP tool, and whatever the CLI grows next. The name is
  // already in the row beside this, so there is nothing honest to add.
  return lead("");
}

/** T:15332-15336 — the same summary as one string (the row's `title`).
 *  Double-space separated, and NOT with a trailing separator when the path half
 *  is missing: "+0 -0  " reads as a truncation. */
export function toolChipSummary(seg: Pick<ToolSegment, "name" | "input"> | null | undefined): string {
  const parts = toolChipSummaryParts(seg);
  if (!parts.path) return parts.lead;
  return parts.lead ? parts.lead + "  " + parts.path : parts.path;
}

/* ── the quiet tool row (Part 2) ────────────────────────────────────────────
 *
 * One line per call: a past-tense sentence once it has settled and a participle
 * while it runs ("Read src/a.ts" / "Reading src/a.ts"), with the icon kind the
 * painter maps to a lucide glyph. Pure, so the wording is tested without a DOM. */

export type RowIconKey = "read" | "edit" | "terminal" | "search" | "web" | "skill" | "todo" | "thinking" | "tool";

export interface ToolRowLabel {
  /** The whole sentence, for the row and for tests. */
  text: string;
  /** The sentence up to the target, and the target (a path, a pattern…). The
   *  painter ellipsizes a path from the left; everything else is one string. */
  verb: string;
  target: string;
  /** True when `target` is a file path. */
  isPath: boolean;
  /** Muted trailing words ("+3 −1"), "" for none. */
  meta: string;
  icon: RowIconKey;
  /** The row's tooltip: the raw MCP name, else the full sentence. */
  title: string;
}

/** `/proj/src/a.ts` → `src/a.ts` under the chat's cwd; anything else as given. */
export function relPath(path: string, cwd?: string | null): string {
  const root = (cwd ?? "").replace(/\/+$/, "");
  return root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
}

/** `ctx_execute` → `Ctx Execute`. */
export function titleCase(s: string): string {
  return s
    .replace(/[_\-\s]+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** An MCP tool's row name: the tool half only, Title Case. `null` for any
 *  other name. The server is dropped (Part 2b); the raw name stays in the title. */
export function mcpRowName(name: string): string | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? titleCase(m[2]!) : null;
}

const ICONS: Record<string, RowIconKey> = {
  Read: "read",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "terminal",
  BashOutput: "terminal",
  KillShell: "terminal",
  Grep: "search",
  Glob: "search",
  LS: "search",
  ToolSearch: "search",
  WebFetch: "web",
  WebSearch: "web",
  Skill: "skill",
  TodoWrite: "todo",
};

/** The icon kind for a tool name. */
export function toolRowIcon(name: unknown): RowIconKey {
  return Object.prototype.hasOwnProperty.call(ICONS, String(name)) ? ICONS[String(name)]! : "tool";
}

function host(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url.replace(/^\w+:\/\//, "").split("/")[0] || url;
  }
}

/** The name `request_secret` goes by in a transcript: bare, or behind its MCP server. */
export function isSecretTool(name: unknown): boolean {
  const raw = String(name ?? "");
  return raw === SECRET_TOOL || raw.endsWith("__" + SECRET_TOOL);
}

export function toolRowLabel(
  seg: Pick<ToolSegment, "name" | "input"> & { status?: string; output?: string | null },
  opts: { cwd?: string | null } = {},
): ToolRowLabel {
  const raw = String(seg.name || "tool");
  const inp = asRecord(seg.input);
  const running = seg.status !== "ok" && seg.status !== "error";
  const icon = toolRowIcon(raw);
  const first = (v: unknown) => str(v).split("\n")[0]!.trim();
  const out = (verb: string, target = "", extra: Partial<ToolRowLabel> = {}): ToolRowLabel => ({
    text: target ? verb + " " + target : verb,
    verb,
    target,
    isPath: false,
    meta: "",
    icon,
    title: target ? verb + " " + target : verb,
    ...extra,
  });
  const pathOut = (verb: string, path: string, meta = ""): ToolRowLabel => {
    const target = relPath(path, opts.cwd);
    return out(verb, target, { isPath: !!target, meta, title: path ? verb + " " + path : verb });
  };
  const v = (done: string, doing: string) => (running ? doing : done);
  if (isSecretTool(raw)) {
    // The call's output names a file path; the row shows the receipt instead.
    const { label } = secretAsk(inp);
    const text = running
      ? "Asking for " + (label || SECRET_FALLBACK_LABEL)
      : secretReceipt(label, secretOutcomeOfOutput(seg.output, seg.status));
    return out(text, "", { title: text });
  }
  switch (raw) {
    case "Read":
      return pathOut(v("Read", "Reading"), str(inp.file_path || inp.path));
    case "Edit":
    case "MultiEdit": {
      const edits = Array.isArray(inp.edits) ? inp.edits : null;
      const { added, removed } = edits
        ? edits.reduce(
            (a: { added: number; removed: number }, e) => {
              const c = editLineCounts(e);
              return { added: a.added + c.added, removed: a.removed + c.removed };
            },
            { added: 0, removed: 0 },
          )
        : editLineCounts(inp);
      return pathOut(v("Edited", "Editing"), str(inp.file_path), "+" + added + " \u2212" + removed);
    }
    case "NotebookEdit":
      return pathOut(v("Edited", "Editing"), str(inp.notebook_path || inp.file_path));
    case "Write":
      return pathOut(v("Wrote", "Writing"), str(inp.file_path), "+" + segLineCount(inp.content));
    case "Bash": {
      const d = first(inp.description);
      return d ? out(v("Ran", "Running"), d) : out(v("Ran", "Running"), "$ " + first(inp.command));
    }
    case "BashOutput":
      return out(v("Checked", "Checking"), "background shell");
    case "KillShell":
      return out(v("Stopped", "Stopping"), "background shell");
    case "Grep":
      return out(v("Searched for", "Searching for"), first(inp.pattern));
    case "Glob":
      return out(v("Found files", "Finding files"), first(inp.pattern));
    case "LS":
      return pathOut(v("Listed", "Listing"), str(inp.path));
    case "ToolSearch":
      return out(v("Searched tools", "Searching tools"), first(inp.query));
    case "WebFetch":
      return out(v("Fetched", "Fetching"), host(str(inp.url)));
    case "WebSearch":
      return out(v("Searched the web:", "Searching the web:"), first(inp.query));
    case "Skill":
      return out(v("Loaded skill", "Loading skill"), first(inp.skill || inp.name));
    case "TodoWrite":
      return out(v("Updated todos", "Updating todos"));
    case PLAN_TOOL:
      return out("Proposed a plan");
    case ANSWERABLE_TOOL: {
      const q = (Array.isArray(inp.questions) ? inp.questions : []).map(asRecord).find((x) => typeof x.question === "string");
      return out(v("Asked", "Asking"), q ? first(q.question) : "");
    }
    case "Task":
    case "Agent":
      return out(first(inp.description) || first(inp.subagent_type) || raw);
    case "Monitor":
      return out(v("Watched", "Watching"), first(inp.description) || first(inp.command));
  }
  const expert = expertToolLabel(raw, expertOf(inp), !running) ?? canvasToolLabel(raw, inp, !running);
  if (expert) return out(expert, "", { title: raw });
  const mcp = mcpRowName(raw);
  if (mcp) return out(mcp, "", { title: raw });
  return out(raw);
}

/** The first meaningful line of a subagent's result for its card: links reduced
 *  to their text, backticks / bullets / heading marks stripped. "" for none. */
export function agentResultLine(output: unknown): string {
  const raw = typeof output === "string" ? output : "";
  for (const l of raw.split("\n")) {
    const t = l
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/`+/g, "")
      .replace(/^[\s>#*\-+\u2022]+/, "")
      .replace(/\*\*|__/g, "")
      .trim();
    if (t) return t;
  }
  return "";
}

/** A thinking row's label: the first line of the thought, a verb when empty. */
export function thinkingRowLabel(text: string, done: boolean): string {
  const line = String(text ?? "")
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
    .find(Boolean);
  return line || (done ? "Thought" : "Thinking");
}

/** T:15561-15571 — a presence check, not `||`: "" is a real glyph choice, and
 *  `hasOwnProperty` rather than `in` so "toString" cannot reach a function. */
export function toolStatusGlyph(status: string): string {
  return Object.prototype.hasOwnProperty.call(TOOL_STATUS_GLYPH, status)
    ? TOOL_STATUS_GLYPH[status]
    : TOOL_STATUS_GLYPH.running;
}

/** T:15481-15483 — "" is an empty result and null is "no result yet"; only the
 *  first has anything to show. Capped defensively (see CHIP_OUTPUT_CAP). */
export function chipOutput(output: string | null | undefined): string | null {
  if (typeof output !== "string" || output === "") return null;
  return output.length > CHIP_OUTPUT_CAP ? output.slice(0, CHIP_OUTPUT_CAP) : output;
}

/** T:15484-15493 — the media type lands in a `data:` URL, so it is validated
 *  rather than trusted. A rejected image is skipped, never coerced. */
export function chipImageUrl(media_type: unknown, data: unknown): string | null {
  const type = String(media_type ?? "");
  const raw = String(data ?? "");
  if (!/^image\/[\w.+-]+$/.test(type) || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) return null;
  return "data:" + type + ";base64," + raw.replace(/\s+/g, "");
}

/** A `text`/`thinking`/`notice` segment's body, "" when it has none. */
export function segText(seg: Segment | null | undefined): string {
  return seg && "text" in seg && typeof seg.text === "string" ? seg.text : "";
}

export interface QuestionModel {
  /** The questions this window can actually answer, in order. */
  questions: Question[];
  /** All of them usable, none dropped, no duplicate texts (T:14061-14075). */
  answerable: boolean;
  /** One question, one choice → each option IS the button (T:14077-14079). */
  oneShot: boolean;
  /** Everything on the input beyond `questions`, for the leftover dump. */
  extra: Record<string, unknown> | null;
}

/** T:14056-14082 — the validation an AskUserQuestion card is built from, split
 *  out because it is the half worth testing without a DOM. */
export function questionModel(input: unknown): QuestionModel {
  const inp = asRecord(input);
  const raw = Array.isArray(inp.questions) ? inp.questions : [];
  const questions = raw.filter(isUsableQuestion);
  // Two questions with the SAME text is the quietest way a payload is
  // unanswerable: `answers` is keyed by question text, so the pair collapses.
  const answerable =
    questions.length > 0 &&
    questions.length === raw.length &&
    new Set(questions.map((q) => q.question)).size === questions.length;
  return {
    questions,
    answerable,
    oneShot: answerable && questions.length === 1 && !questions[0].multiSelect,
    extra: leftoverInput(inp, ["questions"]),
  };
}

/** T:14058-14060 — an option is usable when its label is a non-empty string. */
export function questionOptions(q: Question): QuestionOption[] {
  return (Array.isArray(q.options) ? q.options : []).filter((o) => {
    const opt = asRecord(o);
    return typeof opt.label === "string" && !!opt.label;
  });
}

function isUsableQuestion(q: unknown): q is Question {
  const item = asRecord(q);
  return (
    typeof item.question === "string" &&
    !!item.question &&
    questionOptions(item as unknown as Question).length > 0
  );
}

/** T:14477-14479 — the plan card's body, "" when the input carries no usable
 *  plan (in which case `plan` falls into the leftover dump instead). */
export function planBody(input: unknown): string {
  const plan = asRecord(input).plan;
  return typeof plan === "string" && plan ? plan : "";
}

/**
 * ExitPlanMode input keys the plan card deliberately does NOT surface through
 * the raw disclosure dump, and which must not fall into `leftoverInput`'s
 * `<pre>` either.
 *
 * The disclosure rule behind that dump is "no input key the model chose is
 * invisible" — a payload the user is being asked to approve has to be readable
 * in full. `planFilePath` is not dumped as raw JSON for that rule: the CLI
 * writes the plan to a scratch file of its own and names the path back to
 * itself, so a JSON dump rendered `{"planFilePath":
 * "/Users/…/plans/make-a-3-step-plan-….md"}` verbatim inside the card — an
 * absolute internal path, on both the first render and every "Keep planning"
 * revision (QA round 3a, defect 3). It says nothing about what is being
 * approved and a raw path is an id in the UI (design-principles §2), so it is
 * covered here rather than dumped as JSON.
 *
 * It is NOT invisible, though (D890 code review, finding 4): `planFilePath`
 * still has something worth telling the reader — the plan was saved
 * somewhere real — so `planFilePath()` below reads it back out for a quiet
 * "Saved to <path>" line the card, the popup and the historical chip each
 * render on their own, instead of the raw key/value pair.
 *
 * `plan` is NOT in here: it is covered only when it is USABLE (`planBody`
 * returns it), because a card that swallowed an unrenderable plan would imply a
 * plan was read when none was.
 */
export const PLAN_HIDDEN_INPUT_KEYS: readonly string[] = ["planFilePath"];

/** The quiet "Saved to <path>" line's own text, "" when the CLI did not send a
 *  usable `planFilePath` (see `PLAN_HIDDEN_INPUT_KEYS`'s docblock). */
export function planFilePath(input: unknown): string {
  const v = asRecord(input).planFilePath;
  return typeof v === "string" && v ? v : "";
}
