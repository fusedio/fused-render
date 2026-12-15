// The expert task tools as plain words (docs/experts.md), for
// the tool row, the status line and the approval card: "Used the Canvas
// expert", never "fused render: expert pull".
const TOOL_RE = /^mcp__fused[_-]render__expert_(pull|note|breakout|create|edit|skill_save|skill_delete)$/;
/** The tool whose allowed card opens a breakout with the expert it names. */
export const EXPERT_BREAKOUT_TOOL = "mcp__fused_render__expert_breakout";

export function isExpertTool(name: unknown): boolean {
  return TOOL_RE.test(String(name ?? ""));
}

/** The expert a call names: its input's `expert`, or for a create the `name` of the one it makes. */
export function expertOf(input: Record<string, unknown> | null | undefined): unknown {
  return typeof input?.expert === "string" ? input.expert : input?.name;
}

/** The label for an expert tool call, or null for any other tool. `name` is
 *  the expert the call names (`expertOf` its input, or the status line's
 *  detail, which is the same); only pull may name none. */
export function expertToolLabel(tool: unknown, name: unknown, done: boolean): string | null {
  const m = TOOL_RE.exec(String(tool ?? ""));
  if (!m) return null;
  const named = typeof name === "string" ? name.trim() : "";
  const who = named ? `the ${named} expert` : "an expert";
  switch (m[1]) {
    case "pull":
      if (!named) return done ? "Looked up the experts" : "Looking up the experts";
      return done ? `Used ${who}` : `Using ${who}`;
    case "note":
      return done ? `Sent a note to ${who}` : `Sending a note to ${who}`;
    case "create":
      return done ? `Created ${who}` : `Creating ${who}`;
    case "edit":
      return done ? `Edited ${who}` : `Editing ${who}`;
    case "skill_save":
      return done ? `Saved a skill of ${who}` : `Saving a skill of ${who}`;
    case "skill_delete":
      return done ? `Removed a skill of ${who}` : `Removing a skill of ${who}`;
    default:
      return `Breakout with ${who}`;
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const folderName = (path: string): string => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/** What the approval card for a create or an edit says: the one-line `sub`, the `body` the user reads, and the
 *  input keys they cover. Null for every other tool (the breakout's card stays the generic one). The create card
 *  names the expert and the app it will belong to: on Claude, and wherever the permission server raises the card
 *  itself, it fills `app` in when the model left it out; a host's own card may not carry it. */
export function expertCard(
  tool: unknown,
  input: Record<string, unknown>,
): { sub: string; body: string; covered: string[] } | null {
  const m = TOOL_RE.exec(String(tool ?? ""));
  if (!m || !["create", "edit", "skill_save", "skill_delete"].includes(m[1]!)) return null;
  const who = str(input.expert) ? `the ${str(input.expert)} expert` : "an expert";
  if (m[1] === "create") {
    const app = str(input.app);
    const named = str(input.name);
    const head = named ? `New expert ${named}` : "New expert";
    const skills = Array.isArray(input.skills) ? input.skills : [];
    const lines = [str(input.about)];
    if (str(input.subject)) lines.push("", "Subject:", str(input.subject));
    for (const s of skills) {
      const row = (s ?? {}) as Record<string, unknown>;
      lines.push("", `Skill ${str(row.title)}: ${str(row.trigger)}`, str(row.body));
    }
    return {
      sub: app
        ? `${head} for the app ${folderName(app)}`
        : `${head}${named ? "," : ""} for the app this task works in if it is in one`,
      body: lines.join("\n").trim(),
      covered: ["name", "about", "subject", "skills", "app"],
    };
  }
  if (m[1] === "edit") {
    const lines = (["name", "about", "subject"] as const)
      .filter((k) => typeof input[k] === "string")
      .map((k) => `${k}: ${str(input[k])}`);
    return { sub: `Change ${who}`, body: lines.join("\n"), covered: ["expert", "name", "about", "subject"] };
  }
  const skill = str(input.skill) ? `the skill ${str(input.skill)}` : "a skill";
  if (m[1] === "skill_save") {
    return {
      sub: `Save ${skill} of ${who}`,
      body: [`When: ${str(input.trigger)}`, "", str(input.body)].join("\n").trim(),
      covered: ["expert", "skill", "trigger", "body"],
    };
  }
  return { sub: `Remove ${skill} of ${who}`, body: "", covered: ["expert", "skill"] };
}
