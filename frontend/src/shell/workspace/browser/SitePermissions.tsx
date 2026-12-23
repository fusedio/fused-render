// THE SITE PERMISSIONS CONTROL (D1788 / SPEC BT-31; Chrome's tune icon at the
// address field's start): one square between the bar's nav buttons and the
// address, for a tab on a web page. Idle it is a quiet tune glyph; while the
// page uses the camera or microphone (the engine's count, not the page's word)
// it shows that device's glyph in the recording red, captioned "Using your
// camera" / "Using your microphone" — the same fact as the tab's corner mark.
//
// Its popover, for THIS site in THIS profile: Camera and Microphone (and
// Location / Clipboard once answered), each Allowed / Ask / Blocked with a
// menu to change it; Screen sharing "Ask every time", not changeable (D1785);
// "Reset permissions for this site". A change is kept at once for every
// window and launch; a kind blocked while in use says "Reload to apply" with
// a Reload button (the engine cannot take back a device a page holds).
//
// A request answered from a remembered Allow (no sheet) shows once per run per
// site a quiet line beside the square for a few seconds — "Camera and
// microphone allowed for meet.google.com · Change" — never a modal.
import { useEffect, useState } from "react";
import { Mic, SlidersHorizontal, Video } from "lucide-react";
import { SITE_PERMISSION_KINDS, type SitePermissionKind, type SitePermissionState } from "@platform/lib/browser-native";
import { NativeSelect, NativeSelectOption } from "@platform/shadcn/ui/native-select";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";
import { capturePhrase, SITE_PERMISSION_NAMES, SITE_PERMISSION_WORDS, type CaptureMark } from "./browser-lib";

const ICON = { size: 16, strokeWidth: 2, "aria-hidden": true } as const;
/** How long the remembered-Allow line stays (ms). */
export const PERM_HINT_MS = 6000;

/** The popover's picture of the site: native's `site-perms` answer. */
export interface SitePerms {
  site: string;
  perms: Record<SitePermissionKind, SitePermissionState>;
  reload: boolean;
}

/** The kinds the popover lists: camera and microphone always, the others
 *  once the site has an answer for them. */
export function shownKinds(perms: Record<SitePermissionKind, SitePermissionState> | null): SitePermissionKind[] {
  return SITE_PERMISSION_KINDS.filter((k) => k === "camera" || k === "microphone" || (perms !== null && perms[k] !== "ask"));
}

const deviceGlyph = (capture: CaptureMark | null) =>
  capture?.camera ? <Video {...ICON} /> : capture?.microphone ? <Mic {...ICON} /> : null;

/** The in-use mark alone, on a host that keeps no site permissions (D1810):
 *  the same glyph and words as the control's, and nothing to press. */
export function InUseMark({ capture }: { capture: CaptureMark | null }) {
  const using = capturePhrase(capture);
  if (!using) return null;
  return (
    <span className="browser-in-use" role="img" aria-label={using} data-hint={using}>
      {deviceGlyph(capture)}
    </span>
  );
}

export function SitePermissionsControl({
  site,
  capture,
  info,
  hint,
  sharing,
  disabled,
  onAsk,
  onSet,
  onReset,
  onReload,
  onHintDone,
}: {
  /** The page's host ("meet.google.com"). */
  site: string;
  capture: CaptureMark | null;
  /** The last `site-perms` answer for this page, or null before one. */
  info: SitePerms | null;
  /** The remembered-Allow line to show now, or null. */
  hint: string | null;
  /** Can pages here share the screen at all (D1810)? No row without. */
  sharing: boolean;
  disabled: boolean;
  onAsk: () => void;
  onSet: (kind: SitePermissionKind, state: SitePermissionState) => void;
  onReset: () => void;
  onReload: () => void;
  onHintDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  // The line goes by itself after a while, and at once when the popover opens.
  useEffect(() => {
    if (!hint) return;
    const t = window.setTimeout(onHintDone, PERM_HINT_MS);
    return () => window.clearTimeout(t);
  }, [hint, onHintDone]);
  const using = capturePhrase(capture);
  const label = using || "Site permissions";
  const openIt = (on: boolean) => {
    setOpen(on);
    if (on) {
      onAsk();
      if (hint) onHintDone();
    }
  };
  const glyph = deviceGlyph(capture) ?? <SlidersHorizontal {...ICON} />;
  // Cleared by the page when it moves to another address (BrowserPage).
  const fresh = info;
  return (
    <span className="browser-perm-wrap">
      <Popover open={open} onOpenChange={openIt}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className={"bar-ctl bar-ctl-icon browser-perm-btn" + (using ? " is-in-use" : "")}
              aria-label={using ? `${using}. Site permissions` : label}
              data-hint={open ? "" : label}
              disabled={disabled}
            >
              {glyph}
            </button>
          }
        />
        <PopoverContent align="start" sideOffset={6} className="browser-perm-pop w-72" aria-label={`Permissions for ${site}`}>
          <div className="browser-perm-site" title={site}>
            {site}
          </div>
          {using && <div className="browser-perm-using">{using}</div>}
          <ul className="browser-perm-rows">
            {shownKinds(fresh ? fresh.perms : null).map((k) => {
              const state = fresh ? fresh.perms[k] : null;
              const name = SITE_PERMISSION_NAMES[k];
              return (
                <li key={k} className="browser-perm-row">
                  <span className="browser-perm-name">{name}</span>
                  <NativeSelect
                    size="sm"
                    aria-label={name}
                    value={state ?? ""}
                    disabled={!fresh}
                    onChange={(e) => {
                      const v = e.currentTarget.value;
                      if (v === "allow" || v === "ask" || v === "block") onSet(k, v);
                    }}
                  >
                    {state === null && <NativeSelectOption value="">…</NativeSelectOption>}
                    <NativeSelectOption value="allow">{SITE_PERMISSION_WORDS.allow}</NativeSelectOption>
                    <NativeSelectOption value="ask">{SITE_PERMISSION_WORDS.ask}</NativeSelectOption>
                    <NativeSelectOption value="block">{SITE_PERMISSION_WORDS.block}</NativeSelectOption>
                  </NativeSelect>
                </li>
              );
            })}
            {sharing && (
              <li className="browser-perm-row">
                <span className="browser-perm-name">Screen sharing</span>
                <span className="browser-perm-fixed">Ask every time</span>
              </li>
            )}
          </ul>
          {fresh?.reload && (
            <div className="browser-perm-reload" role="status">
              <span>Reload to apply</span>
              <button type="button" className="btn btn-secondary" onClick={onReload}>
                Reload
              </button>
            </div>
          )}
          <button type="button" className="btn btn-secondary browser-perm-reset" disabled={!fresh} onClick={onReset}>
            Reset permissions for this site
          </button>
        </PopoverContent>
      </Popover>
      {hint && !open && (
        <span className="browser-perm-hint" role="status" data-hint={hint}>
          <span className="browser-perm-hint-text">{hint}</span>
          <button type="button" className="browser-perm-hint-btn" onClick={() => openIt(true)}>
            Change
          </button>
        </span>
      )}
    </span>
  );
}

