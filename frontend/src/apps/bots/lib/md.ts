// Markdown → HTML for a bot bubble: marked (GFM, so pipe tables, fences, task lists, autolinks) → DOMPurify →
// the thread's ONE dangerouslySetInnerHTML site (Thread.tsx HtmlMsg). Same pins and the same two rules as the
// Claude chat funnel (apps/claude/protocol/markdown.ts), which is not imported because it carries highlight.js and
// the terminal dock along with it:
//   * raw HTML the model writes is shown as TEXT (escaped), never rendered — a stray `<table>` or an unclosed
//     `<div>` must not lay out the transcript, and DOMPurify stays the security boundary rather than the only one;
//   * links open in a new tab with rel=noopener; DOMPurify's URI allow-list drops `javascript:` hrefs.
// Layout hooks the CSS and Thread.tsx lean on: `.wide` wraps a top-level block that wants the whole thread width (a 4+
// column table or a code fence with a line over 80 chars); `.capped` hides table rows past the 12th; `.tfoot` holds the
// "Show all N rows" (data-tmore) button, and a wide table's `.tpanel` title bar the "Copy as CSV" (data-tcsv) one; Thread.tsx's
// delegated click handles both through `closest(".wide")`; `.seg` is the bubble around a run of prose beside a panel;
// GitHub links (a github.com href, or a bare `owner/repo#N`) carry the GitHub mark (D1733);
// `.nw` marks a short cell that stays on one line.
// Replaced the hand-rolled port of OpenBot's md() (no tables, so a comparison came out as a wall of `|`).
import DOMPurify from "dompurify";
import { Marked, type Token, type Tokenizer, type Tokens } from "marked";

import { faviconHtml, withLeadHtml } from "../../claude/protocol/link-icons";
import { esc } from "./format";

let render: ((t: string) => string) | null = null;
let stage: Marked | null = null;

const DOUBLE_TILDE_DEL = /^(~~)(?=[^\s~])([^\n]*?[^\s~])\1(?=[^~]|$)/;
function doubleTildeOnly(this: Tokenizer, src: string): Tokens.Del | undefined {
  const cap = DOUBLE_TILDE_DEL.exec(src);
  if (!cap) return undefined;
  return { type: "del", raw: cap[0], text: cap[2], tokens: this.lexer.inlineTokens(cap[2]) };
}

const GH_REF = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)(?![\w])/;
// An `owner/repo#N` that does not continue a longer path or word: the character before must not be one a repo ref
// could have grown out of (so `x.com/a/b#1` and `http://host/o/r#1` stay out).
const GH_REF_AT = /(?<![A-Za-z0-9_.\-/:])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+(?![\w])/;

const isGithubHost = (href: string): boolean => {
  try {
    const u = new URL(href);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "github.com" || h.endsWith(".github.com");
  } catch {
    return false;
  }
};

/** The one link shape: new tab, and a GitHub mark before a github.com href (other hosts get no icon: the bots page has no favicon-error handler). */
function linkHtml(href: string, text: string, title?: string): string {
  const t = title ? ` title="${esc(title)}"` : "";
  const body = isGithubHost(href) ? withLeadHtml(faviconHtml(href), text) : text;
  return `<a href="${esc(href || "")}"${t} target="_blank" rel="noopener">${body}</a>`;
}

/** Inline `owner/repo#123` becomes a link to that pull request (D1733; GitHub redirects /pull/N to the issue when N is one). */
const githubRefExt = {
  name: "ghref",
  level: "inline" as const,
  start(src: string) {
    return GH_REF_AT.exec(src)?.index;
  },
  tokenizer(this: { lexer: { state: { inLink: boolean } } }, src: string) {
    if (this.lexer.state.inLink) return undefined;
    const m = GH_REF.exec(src);
    if (!m) return undefined;
    return { type: "ghref", raw: m[0], owner: m[1], repo: m[2], num: m[3] };
  },
  renderer(tok: { [k: string]: unknown }) {
    const { owner, repo, num } = tok as { owner: string; repo: string; num: string };
    return linkHtml(`https://github.com/${owner}/${repo}/pull/${num}`, esc(`${repo}#${num}`), `${owner}/${repo}#${num}`);
  },
};

/** Configured once, lazily: its OWN Marked instance: `marked.use` on the shared singleton would overwrite (or be overwritten by) the Claude chat's config
 * whenever both modules load in one process (bun test). */
function setup(): (t: string) => string {
  if (render) return render;
  stage = new Marked({
    gfm: true,
    breaks: true,
    // Strikethrough needs `~~`: marked's GFM rule also strikes on a single `~`, and a bot writes `~105 MB` far more
    // often than it strikes text (the Claude funnel has the same override and the longer note).
    tokenizer: { del: doubleTildeOnly },
    extensions: [githubRefExt],
    renderer: {
      html: (html: string) => esc(html),
      // Positional (href, title, text) is marked@12's signature. Escaping here only keeps the href inside its
      // attribute; DOMPurify's document-level pass enforces which schemes survive.
      link(href: string, _title: string | null | undefined, text: string) {
        return linkHtml(href, text);
      },
      // A table gets its own horizontal scroller: the bubble is a `flex: none` item in a scrolling thread, so a
      // table whose min-content beats the bubble would push the whole transcript sideways. Done here rather than
      // with `display: block; overflow-x: auto` on the <table>, which takes it out of table layout and makes
      // `width: 100%` meaningless (the Claude funnel wraps in the DOM for the same reason).
      // Short cells stay on one line (.nw; the CSS applies it only inside a .wide table). Mirrors marked 12's own cell.
      tablecell(content: string, flags: { header: boolean; align: "center" | "left" | "right" | null }) {
        const tag = flags.header ? "th" : "td";
        const nw = content.replace(/<[^>]+>/g, "").trim().length <= 24 ? ' class="nw"' : "";
        return `<${tag}${nw}${flags.align ? ` align="${flags.align}"` : ""}>${content}</${tag}>\n`;
      },
      table(header: string, body: string) {
        return `<div class="tablewrap"><table><thead>${header}</thead>${body ? `<tbody>${body}</tbody>` : ""}</table></div>`;
      },
    },
  });
  render = (t) =>
    DOMPurify.sanitize(wrapWide(stage!.lexer(t)), {
      FORBID_TAGS: ["style", "form", "input", "iframe"],
      ADD_ATTR: ["target", "rel"],
    });
  return render;
}

const isWideTable = (tok: Token): boolean => tok.type === "table" && (tok as Tokens.Table).header.length >= 4;
const isWide = (tok: Token): boolean =>
  isWideTable(tok) ||
  (tok.type === "code" && (tok as Tokens.Code).text.split("\n").some((l) => l.length > 80));

/** Parse the top-level tokens. A message with a wide TABLE lays out as stacked blocks: each run of other tokens is a
 * `.seg` (the bubble), each wide table its own `.tpanel` (title bar, table, footer when capped; D1733). A message with only wide
 * code fences keeps the older shape: each fence in its own `.wide`, the rest unwrapped. */
function wrapWide(tokens: Token[]): string {
  const parse = (run: Token[]) => stage!.parser(run);
  if (!tokens.some(isWide)) return parse(tokens);
  const panels = tokens.some(isWideTable);
  let out = "";
  let run: Token[] = [];
  const flush = () => {
    if (run.length) {
      const html = parse(run);
      if (!panels) out += html;
      else if (html.trim()) out += `<div class="seg">${html}</div>`;
    }
    run = [];
  };
  for (const tok of tokens) {
    if (!isWide(tok) || (panels && tok.type !== "table")) { run.push(tok); continue; }
    flush();
    if (!panels) { out += `<div class="wide">${parse([tok])}</div>`; continue; }
    const n = (tok as Tokens.Table).rows.length;
    const foot = n > 12 ? `<div class="tfoot"><button type="button" data-tmore="${n}">Show all ${n} rows</button></div>` : "";
    out += `<div class="wide tpanel${n > 12 ? " capped" : ""}"><div class="thead"><span class="tcount">${n} ${n === 1 ? "row" : "rows"}</span><button type="button" data-tcsv>Copy as CSV</button></div>${parse([tok])}${foot}</div>`;
  }
  flush();
  return out;
}

/** The marked stage alone (no sanitizer), for tests: the DOMPurify stage cannot run in bun. */
export function parseMdStage(text: string): string {
  setup();
  return wrapWide(stage!.lexer(text));
}

/** The same Marked instance's tokens, for a renderer that builds React elements from them (components/MdDoc.tsx: the
 *  expert pane's memory.md and its diffs) instead of an HTML string. Inline `text`, `codespan` and `escape` tokens
 *  carry their text HTML-escaped (marked's lexer does that), so such a renderer unescapes them before React escapes
 *  them again. */
export function mdTokens(src: unknown): Token[] {
  setup();
  return stage!.lexer(String(src ?? "").replace(/\r/g, ""));
}

export function md(src: unknown): string {
  // `•` bullets (OpenBot-era bot output) read as lists; an unclosed fence mid-stream closes at EOF.
  let text = String(src ?? "").replace(/\r/g, "").replace(/^(\s*)•\s+/gm, "$1- ");
  if (!text.trim()) return "";
  if (((text.match(/```/g) || []).length & 1) === 1) text += "\n```";
  try {
    return setup()(text);
  } catch {
    return `<pre>${esc(text)}</pre>`;
  }
}
