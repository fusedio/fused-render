// THE PANEL'S FRAMED VIEW (SPEC §56 WS-19): a file drawn in one of its modes
// — a slim head (the hide, a title) over one frame. A frame here sits
// directly under the host, which is already a param boundary, so no
// PeekFrame. (The Bots page was the other until it became a tab, WS-50.)
import { X } from "lucide-react";
import { embedSrc } from "@platform/lib/layout-codec";
import { basename } from "@platform/lib/format";
import { modeTitle } from "@apps/explorer/ModeSwitcher";

/** The head every non-chat view wears: the hide, then the title — the
 *  chat head's height and paddings (workspace.css `.ws-panel-head`). */
export function PanelHead({ title, onHide }: { title: string; onHide: () => void }) {
  return (
    <div className="ws-panel-head ws-panel-slimhead">
      <button type="button" className="task-head-btn task-head-lead is-close" aria-label="Hide the panel" data-hint="Hide the panel" onClick={onHide}>
        <X size={14} strokeWidth={2} aria-hidden="true" />
      </button>
      <span className="ws-panel-title">{title}</span>
    </div>
  );
}

/** A FILE IN ONE OF ITS MODES — the frame the rail's mode card draws
 *  (Preview's `fileModes.src`). */
export function ModeView({ mode, file, rev, onHide }: { mode: string; file: string; rev: string | null; onHide: () => void }) {
  // At the tab's revision when it shows one (Preview's `fileModes.src`).
  const src = embedSrc(file, "?" + new URLSearchParams({ _mode: mode, ...(rev ? { _snapshot: rev } : {}) }).toString());
  const title = `${modeTitle(mode)} · ${basename(file) || file}`;
  return (
    <>
      <PanelHead title={title} onHide={onHide} />
      <div className="ws-panel-body">
        <iframe key={src} data-ws-role="panel" className="ws-panel-frame is-loaded" title={title} src={src} />
      </div>
    </>
  );
}
