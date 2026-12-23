// The ONE place model prose becomes markup. Every other component in this
// directory puts tool text in through a text node (T:15150-15153): a tool's
// input and output are raw bytes — a file's contents, a command's stdout, an
// MCP server's answer — and only `text`, `thinking` and a plan are prose.
//
// The funnel itself lives in protocol/markdown.ts (marked → DOMPurify, never
// marked alone). This component is the render site and the code-block pass.
import { memo, useContext, useEffect, useMemo, useRef } from "react";

import { useHome } from "@platform/lib/home-path";
import { useBrowserAssist } from "@platform/lib/browser-flag";
import { openCallBreakoutsFor } from "@platform/lib/call-breakouts";
import { notify } from "@platform/lib/notifications";
import { activateRemoteLink } from "@platform/lib/remote-links";
import { navigateUrl } from "@platform/lib/router";
import { openFileInWorkspaceTab } from "@platform/lib/workspace-bridge";

import { paneSrcFor } from "../pane/paneUrl";
import { resolveAgainst } from "../protocol/filePaths";
import { globeHtml, markHostFailed } from "../protocol/link-icons";
import { enhanceCodeBlocks, renderMd, renderMdInert } from "../protocol/markdown";
import { CallHandoff } from "./call-handoff";
import { useFilePreview } from "./filePreview";
import { linkifyEnabled, linkifyPaths, PATH_LINK_CLASS } from "./linkifyPaths";

/** The components permitted to call `dangerouslySetInnerHTML`, by name. The
 *  template pins the same list with a test (D246: `addAssistantTurn`,
 *  `makeTyper.tick`, `buildTextView`, `buildThinkingView`, `buildPlanCard`,
 *  plus the chip's plan body per D248) — here every one of those routes through
 *  this single component, so the list is one entry long and the parity test
 *  asserts nothing else in `ui/` reaches for it. */
export const INNER_HTML_SITES = ["MarkdownView"] as const;

/** What a click or Enter opens in the preview: inline code `linkifyPaths`
 *  marked, or a markdown link the renderer rewrote to a local file
 *  (`protocol/markdown.ts` `link`). Both carry the path in `data-path`. */
export const PATH_ACTIVATE_SELECTOR = "." + PATH_LINK_CLASS + ", a[data-path]";

export interface MarkdownViewProps {
  text: string;
  className?: string;
  /** Highlight and add copy buttons after paint. FALSE on the streaming path:
   *  `attachCodeCopy` must never run per frame (T:14998-15055). */
  enhance?: boolean;
  /** FALSE: links become their text and images vanish (`renderMdInert`) — for
   *  a row that is itself one click target, the folded reply. */
  links?: boolean;
  /** The chat's working directory — a shell fence's "run" button types into
   *  the terminal drawer `cd`'d here first, so a relative command lands where
   *  the chat is actually working rather than wherever the drawer happens to
   *  be. Omitted where the caller has no cwd to give (ThinkingView, PlanCard). */
  cwd?: string | null;
}

/**
 * MEMOIZED ON BOTH SIDES, and it is the transcript's whole per-frame cost.
 *
 * `renderMd` is marked.parse + DOMPurify.sanitize: not cheap, and running it in
 * the render body meant every re-render re-parsed EVERY text and thinking
 * segment of EVERY turn. The typer paints at ~25 fps while a reply streams
 * (protocol/typer PAINT_MIN_MS), so a transcript that was O(tail) per frame in
 * the template became O(whole transcript) per frame here — which is precisely
 * what T:15545-15554 went out of its way to avoid. `useMemo` keeps one parse per
 * distinct string; `memo` keeps the frames that changed nothing out entirely.
 */
export const MarkdownView = memo(function MarkdownView({
  text,
  className,
  enhance = true,
  links = true,
  cwd,
}: MarkdownViewProps) {
  const ref = useRef<HTMLDivElement>(null);
  const openPreview = useFilePreview();
  const home = useHome();
  const callHandoff = useContext(CallHandoff);
  const assistOn = useBrowserAssist(); // the call-end line's Open comes and goes with it (D1815)
  const html = useMemo(() => (links ? renderMd(text) : renderMdInert(text)), [text, links, assistOn]);
  useEffect(() => {
    // After paint, once per FINAL render: hljs rewrites the `<code>` it
    // highlights, and the copy button reads its `<pre>`'s text before joining
    // the tree, so both need the nodes React has already committed.
    if (enhance && ref.current) enhanceCodeBlocks(ref.current, { cwd });
    // Inline `code` naming a real file becomes a click target for the preview
    // overlay. The inert variant (`links={false}`) never does, and neither
    // does a streaming tail (`enhance` false): a stat per frame is not free.
    // An `s3://` address the local bucket index holds becomes a link to the
    // explorer: that needs no preview opener, so it runs without one too.
    const root = ref.current;
    if (!root || !links || !enhance) return;
    const local = linkifyEnabled({ links, enhance, hasOpener: !!openPreview });
    if (!local && !/s3:\/\//i.test(html)) return;
    let stale = false;
    void linkifyPaths(root, { cwd, home, local, live: () => !stale && ref.current === root });
    return () => {
      stale = true;
    };
  }, [html, enhance, links, cwd, home, openPreview]);
  // A favicon that 404s becomes the globe. `error` does not bubble, so it is
  // caught on the way DOWN (capture) by one listener on the container; the
  // failing host is remembered so later renders skip the request.
  useEffect(() => {
    const root = ref.current;
    if (!root || typeof root.addEventListener !== "function") return;
    const onError = (ev: Event) => {
      const img = ev.target as HTMLElement | null;
      if (!img || img.tagName !== "IMG" || !img.classList.contains("c-link-fav")) return;
      const host = img.getAttribute("data-host");
      if (host) markHostFailed(host);
      const holder = document.createElement("span");
      holder.innerHTML = globeHtml();
      const globe = holder.firstElementChild;
      if (globe) img.replaceWith(globe);
    };
    root.addEventListener("error", onError, true);
    return () => root.removeEventListener("error", onError, true);
  }, []);
  const onPathActivate = (target: EventTarget | null, newTab = false) => {
    // THE CALL-END LINE'S OPEN (D1800): the call's breakouts as windows. A
    // new-tab gesture does nothing (there is no page to open in a tab).
    const callId = (target as Element | null)?.closest?.("a[data-call-breakouts]")?.getAttribute("data-call-breakouts");
    if (callId) {
      if (newTab) return true;
      void openCallBreakoutsFor(callId, callHandoff ? { handoff: callHandoff } : {}).then((ok) => {
        if (!ok) notify({ title: "No breakouts to open for this call", tone: "info" });
      });
      return true;
    }
    // A link to one of the app's own pages (`data-app-route`, a canvas
    // comment thread) goes there in place, as a SPA hop: on the canvas's own
    // page that is the page reading its new `comment=` ask, not a reload. A
    // new-tab gesture is left to the anchor's real href.
    const route = (target as Element | null)?.closest?.("a[data-app-route]")?.getAttribute("data-app-route");
    if (route) {
      if (newTab) return false;
      void navigateUrl(route);
      return true;
    }
    // An S3 link (`data-s3`, linkifyPaths) opens the explorer on its address,
    // not the preview overlay: the overlay stats and frames LOCAL files only.
    if (activateRemoteLink(target, newTab)) return true;
    const el = (target as Element | null)?.closest?.(PATH_ACTIVATE_SELECTOR);
    const raw = el?.getAttribute("data-path");
    if (!raw) return false;
    // An inline-code link was only marked where an opener exists (linkifyPaths);
    // a markdown link to a local file is marked at render time and still has to
    // open somewhere without one — the viewer in a new tab, its href. A
    // Cmd/Ctrl/Shift or middle click asks for that tab too; it is opened here,
    // not by the href, so `~` is resolved first.
    const path = resolveAgainst(raw, cwd, home);
    if (openPreview && !newTab) openPreview(path);
    else if (openFileInWorkspaceTab(path)) {
      // In a workspace the new tab is the host's.
    } else if (typeof window !== "undefined") {
      window.open(paneSrcFor({ mode: "_render", path: "" }, path), "_blank", "noopener");
    }
    return true;
  };
  return (
    <div
      ref={ref}
      className={className}
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(ev) => {
        const newTab = ev.metaKey || ev.ctrlKey || ev.shiftKey;
        if (onPathActivate(ev.target, newTab)) ev.preventDefault();
      }}
      onAuxClick={(ev) => {
        if (ev.button !== 1) return;
        if (onPathActivate(ev.target, true)) ev.preventDefault();
      }}
      onKeyDown={(ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        const newTab = ev.metaKey || ev.ctrlKey || ev.shiftKey;
        if (onPathActivate(ev.target, newTab)) ev.preventDefault();
      }}
    />
  );
});

export default MarkdownView;
