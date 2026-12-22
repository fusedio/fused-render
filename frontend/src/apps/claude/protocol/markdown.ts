// The chat's one markdown funnel: marked → DOMPurify → innerHTML, never marked
// alone (T:14935-15055 `_mdSetup` / `renderMd` / `attachCodeCopy`). Same pins
// as the vendored libs (marked 12.0.2, DOMPurify 3.4.13, highlight.js 11.11.1).
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { Marked, type Tokenizer, type Tokens } from "marked";

import { browserFeatureOn } from "@platform/lib/browser-flag";
import { callIdFromHref } from "@platform/lib/call-breakouts";
import { canRunInTerminal, openTerminal } from "@platform/lib/terminalDockStore";

import { appRouteFromHref, localPathFromHref } from "./filePaths";
import { faviconHtml, localLinkIconHtml, withLeadHtml } from "./link-icons";

let md: ((t: string) => string) | null = null;
let stage: Marked | null = null;

/**
 * THE RAW-HTML RULE, and there is exactly one of it (Akshil, 2026-09-08, #16):
 *
 *   > Model-authored raw HTML is shown as TEXT. It is never rendered, and that
 *   > is true in the chat, in a wall tile and in the peek popup alike.
 *
 * Before this, `<div>hi</div>` in a reply came out three different ways
 * depending on how the model happened to indent it: as an invisible empty block
 * (marked passes raw HTML straight through and DOMPurify keeps a `<div>`), as a
 * code block (four leading spaces make it one), or as literal text (inside a
 * fence). The same reply then looked like three different messages across the
 * three hosts, which is exactly the report.
 *
 * "Show it" is the right end of that choice rather than "render it":
 *   * a reply that TALKS ABOUT html — most of them, in a coding tool — wants the
 *     tag visible, which is already what a fenced block does; escaping makes the
 *     unfenced case AGREE with the fenced one instead of contradicting it;
 *   * rendering it lets the model lay out the transcript: a stray `<table>` or an
 *     unclosed `<div>` reflows the turns under it, and there is no markdown a
 *     user can type that does that;
 *   * DOMPurify still runs and is still the security boundary — it is simply no
 *     longer the only thing between a model's `<img onerror=…>` and the page.
 *
 * `renderer.html` is marked@12's hook for BOTH the block `html` token and the
 * inline `html`/`tag` tokens (node_modules/marked/lib/marked.cjs:1914 and
 * :1970), so this ONE override covers every route raw markup can take. marked's
 * own output — emphasis, links, lists, GFM tables, fences — is untouched: that
 * is markup this file generated, not markup the model wrote.
 */
function rawHtmlAsText(html: string): string {
  return escapeHtml(html);
}

/**
 * Strikethrough needs the DOUBLE tilde. marked's GFM `del` rule also takes a
 * single one (`~x~`), and a model writes `~105 MB` or `(~4 M rows)` far more
 * often than it strikes anything, so two of those in one paragraph came out as
 * "~~105 MB raw file (~~4 M rows)" — struck through, with the tildes gone
 * (Akshil, 2026-11-08). `~~` keeps working; a lone `~` is now text.
 *
 * AND IT STAYS ON ITS LINE: `[^\n]` where marked has `[\s\S]`. With
 * `breaks: true` every newline is a hard break, and an unclosed `~~` on one
 * line pairing with a `~~` three lines down struck everything between
 * (his second test, same day) — GFM-legal, but not what either line meant.
 */
export const DOUBLE_TILDE_DEL = /^(~~)(?=[^\s~])([^\n]*?[^\s~])\1(?=[^~]|$)/;

function doubleTildeOnly(this: Tokenizer, src: string): Tokens.Del | undefined {
  const cap = DOUBLE_TILDE_DEL.exec(src);
  if (!cap) return undefined;
  return { type: "del", raw: cap[0], text: cap[2], tokens: this.lexer.inlineTokens(cap[2]) };
}

/** T:14944-14972 — configured once, lazily (its OWN Marked instance, not the shared `marked`
 * singleton: bots/lib/md.ts configures a different link renderer, and two
 * `marked.use()` callers in one process silently overwrite each other). */
/** True when a link's visible text is itself a URL or path (not a prose label). */
function textIsUrl(text: string, href: string): boolean {
  const t = text.replace(/<[^>]*>/g, "").trim();
  return /^(https?:\/\/|www\.|s3:\/\/|file:\/\/|\/|~\/)/i.test(t) || (!!href && t === href);
}

function mdSetup(): (t: string) => string {
  if (md) return md;
  stage = new Marked({
    gfm: true,
    breaks: true,
    tokenizer: { del: doubleTildeOnly },
    renderer: {
      // See rawHtmlAsText above: the one raw-HTML rule, for every host.
      html: rawHtmlAsText,
      // Positional (href, title, text): marked@12's signature. DOMPurify's
      // document-level sanitize enforces the URI allow-list; this only keeps
      // the raw href from breaking out of the attribute.
      link(href: string, _title: string | null | undefined, text: string) {
        // A link to a LOCAL file (`/Users/…`, `~/x`, `file:///…`) is rewritten
        // to the viewer's own URL and tagged `data-path` for MarkdownView's
        // click handler. Left alone, `file:` fails DOMPurify's URI allow-list
        // (the href is dropped and the click does nothing) and a bare `/x`
        // opens a 404 under the shell's origin.
        // THE CALL-END LINE'S OPEN (D1800): `fused:call-breakouts/<call id>`
        // is no URL a browser can follow (DOMPurify would drop it): an in-app
        // link tagged `data-call-breakouts`, which MarkdownView opens as the
        // call's breakout windows.
        const callId = callIdFromHref(href);
        // The Browser switch off: the words, no dead control (D1803).
        if (callId && !browserFeatureOn()) return text;
        if (callId) return `<a class="c-call-breakouts" href="#" role="button" data-call-breakouts="${attr(callId)}">${text}</a>`;
        const local = localPathFromHref(href);
        const cls = textIsUrl(text, href || "") ? ` class="c-link-url"` : "";
        if (local) {
          return (
            `<a${cls} href="/render?path=${attr(encodeURIComponent(local))}" data-path="${attr(local)}"` +
            ` target="_blank" rel="noopener noreferrer">${withLeadHtml(localLinkIconHtml(local), text)}</a>`
          );
        }
        // A link to one of the app's own pages (a canvas comment thread) is
        // tagged `data-app-route`: MarkdownView opens it in place, and the
        // href stays real so Cmd/Ctrl/middle-click still opens a tab.
        const route = appRouteFromHref(href);
        if (route) return `<a${cls} href="${attr(route)}" data-app-route="${attr(route)}">${text}</a>`;
        return `<a${cls} href="${attr(href || "")}" target="_blank" rel="noopener noreferrer">${withLeadHtml(faviconHtml(href || ""), text)}</a>`;
      },
    },
  });
  md = (t) =>
    DOMPurify.sanitize(stage!.parse(t, { async: false }) as string, {
      FORBID_TAGS: ["style", "form", "input", "iframe"],
      ADD_ATTR: ["target", "rel", "loading", "referrerpolicy"],
    });
  return md;
}

/** The marked stage alone (no sanitizer), for tests: the DOMPurify stage cannot run in bun. */
export function parseMarkdownStage(text: string): string {
  mdSetup();
  return stage!.parse(text, { async: false }) as string;
}

/** An attribute value: keeps a raw href or path from breaking out of its quotes. */
function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** T:14974-14996. Tolerant of an unclosed fence mid-stream (odd ``` count →
 *  close it). The vendor-less `<pre>` fallback survives as the throw path. */
export function renderMd(text: string): string {
  const fences = (text.match(/```/g) || []).length;
  if (fences % 2 === 1) text += "\n```";
  try {
    return mdSetup()(text);
  } catch {
    return "<pre>" + escapeHtml(text) + "</pre>";
  }
}

/** The same markup with every link UNWRAPPED to its text and every image
 *  dropped — for a row that is itself one pointer target (the folded reply,
 *  Bugbot on d4233e8). Done on the SANITIZED output rather than on the input:
 *  GFM makes `<a>`s out of bare `https://…`, `www.…` and `user@host` at parse
 *  time, so no pre-render filter can be total, and DOMPurify has already made
 *  the string safe to edit with a tag-shaped regex. */
export function renderMdInert(text: string): string {
  return renderMd(text)
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, "$1")
    .replace(/<span class="c-link-ico[^"]*"[^>]*>[\s\S]*?<\/span>/gi, "")
    .replace(/<img\b[^>]*>/gi, "");
}

/** What a `<pre>` puts on the clipboard (T:15015-15023): its `<code>`, else
 *  its per-line `<span>`s joined (an Edit chip's diff), else its text. */
function copyText(pre: HTMLElement): string {
  const code = pre.querySelector("code");
  if (code) return code.textContent ?? "";
  const lines = pre.querySelectorAll(":scope > span");
  if (lines.length) return Array.from(lines, (s) => s.textContent ?? "").join("\n");
  return pre.textContent ?? "";
}

/** T:15040-15042. */
export const COPY_RESET_MS = 1200;

/** Fence languages a reader would paste at a shell prompt, not read as code. */
const SHELL_LANGS = new Set(["bash", "sh", "shell", "zsh", "console"]);

/**
 * The text a shell fence's "run" button types into the terminal drawer, or
 * `null` when the block isn't one the drawer should offer to run at all.
 *
 * `console` is a transcript, not a script — each line already carries its own
 * `$ ` prompt (and sometimes bare output lines with none), so only the
 * prompted lines are runnable and the `$ ` itself is not part of the command.
 * The other shell languages are typed as written, multi-line included: a
 * block that reads as an ordinary script (`cd foo`, then `./build.sh` on the
 * next line) should run as one, and `execute: false` means each embedded
 * newline still lands as an Enter at the prompt — so a multi-line block runs
 * line-by-line as the reader watches, rather than silently in one shot the
 * way `execute: true` would.
 */
/** The pure half of `shellRunCommand`, exported so the language/prompt logic
 *  above is tested directly rather than through a constructed DOM tree. */
export function shellRunText(lang: string | undefined, text: string): string | null {
  const normLang = lang?.toLowerCase();
  if (!normLang || !SHELL_LANGS.has(normLang)) return null;
  if (!text.trim()) return null;
  if (normLang !== "console") return text.replace(/\s+$/, "");
  const lines = text
    .split("\n")
    .filter((line) => line.startsWith("$ "))
    .map((line) => line.slice(2));
  return lines.length ? lines.join("\n") : null;
}

function shellRunCommand(pre: HTMLElement, text: string): string | null {
  const code = pre.querySelector("code");
  const lang = (code?.className.match(/language-(\S+)/) || [])[1];
  return shellRunText(lang, text);
}

/** T:14998-15055 `attachCodeCopy`: highlight `pre code.language-x` for
 *  registered languages only (idempotent on `.hljs`), then give every `<pre>`
 *  a zero-footprint `span.copywrap > button.copybtn`, plus a `button.runbtn`
 *  ahead of it where the drawer exists (`canRunInTerminal()`) and the fence is
 *  a shell language. Run once per FINAL render — never on the per-frame
 *  stream path. */
export function enhanceCodeBlocks(root: ParentNode, opts: { cwd?: string | null } = {}): void {
  wrapTables(root);
  root.querySelectorAll<HTMLElement>("pre code").forEach((el) => {
    if (el.classList.contains("hljs")) return;
    const lang = (el.className.match(/language-(\S+)/) || [])[1];
    if (lang && hljs.getLanguage(lang)) {
      try {
        hljs.highlightElement(el);
      } catch {
        /* unhighlighted is fine */
      }
    }
  });
  // Build the controls in the document the nodes live in: a plan popup
  // portals into the TOP document while this module runs in an iframe.
  const doc = (root as Node).ownerDocument ?? document;
  root.querySelectorAll<HTMLElement>("pre").forEach((pre) => {
    if (pre.querySelector(".copywrap")) return;
    // Read BEFORE the buttons join the tree, or the label rides along.
    const text = copyText(pre);
    const wrap = doc.createElement("span");
    wrap.className = "copywrap";
    // The model's own suggestion, typed rather than run outright: `execute:
    // false` leaves it sitting at the prompt for the reader to look over and
    // press Enter on, the same review step Copy-then-paste always gave them.
    const runCommand = canRunInTerminal() ? shellRunCommand(pre, text) : null;
    if (runCommand !== null) {
      const r = doc.createElement("button");
      r.className = "runbtn";
      r.textContent = "run";
      r.type = "button";
      r.onclick = () => openTerminal({ cwd: opts.cwd ?? undefined, command: runCommand, execute: false });
      wrap.appendChild(r);
    }
    const b = doc.createElement("button");
    b.className = "copybtn";
    b.textContent = "copy";
    b.type = "button";
    let reset: ReturnType<typeof setTimeout> | null = null;
    b.onclick = () => {
      void navigator.clipboard.writeText(text);
      b.textContent = "copied";
      // One timer per button, replaced rather than stacked: a second click
      // inside the window used to leave the first timer to fire on a node the
      // re-render may already have detached.
      if (reset !== null) clearTimeout(reset);
      reset = setTimeout(() => {
        reset = null;
        if (b.isConnected) b.textContent = "copy";
      }, COPY_RESET_MS);
    };
    wrap.appendChild(b);
    if (pre.firstChild) pre.insertBefore(wrap, pre.firstChild);
    else pre.appendChild(wrap);
  });
}

/** The class the scroll box for a GFM table carries. */
export const TABLE_WRAP_CLASS = "md-tablewrap";

/**
 * A GFM table gets its own horizontal scroller (#14).
 *
 * The table itself stays `width: 100%; border-collapse: collapse` — T's rule, and
 * the right one for a prose column: a shrink-to-fit table reads as a floating
 * fragment. But a five-column table of file paths has a min-content width the
 * 720px measure cannot honour, and without a scroller of its own it either
 * pushes the whole transcript sideways (the chat column is `min-width: 0`
 * precisely to stop that) or has its last column clipped away with no cue.
 *
 * Done in the DOM rather than in CSS because the CSS-only version of it —
 * `display: block; overflow-x: auto` on the `<table>` — takes the table box out
 * of table layout, so the rows shrink-to-fit inside an anonymous box and
 * `width: 100%` stops meaning anything. Idempotent (the wrap is checked for),
 * and it runs on the same FINAL-render pass as the code-block work for the same
 * reason: mid-stream a table is half-parsed, and re-wrapping it every frame
 * would move the box under the reader.
 */
function wrapTables(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>("table").forEach((table) => {
    const parent = table.parentElement;
    if (parent && parent.classList.contains(TABLE_WRAP_CLASS)) return;
    const wrap = table.ownerDocument.createElement("div");
    wrap.className = TABLE_WRAP_CLASS;
    table.replaceWith(wrap);
    wrap.appendChild(table);
  });
}

/** Test seam: is a language registered in the bundled "common" set. */
export function hasLanguage(lang: string): boolean {
  return !!hljs.getLanguage(lang);
}
