// THE PROFILE CIRCLE (D1741, SPEC BT-15; Chrome's avatar button): at the right
// end of a browser tab's bar, the tab's profile as a letter on its colour,
// its name as the caption. Shown whenever profiles are on; never otherwise.
//
// Its menu (the circle, or ⌘⇧M — also while the web page has the keyboard:
// native hands the key back and the host asks the shown page, browser-host):
// this profile and Edit; the other profiles; Add profile; Manage profiles (the
// + menu's Browser list has the same rows in the same order, D1830); History
// (⌘Y, the profile's History page, D1743); Show profile folder. Picking another profile: a BLANK tab
// switches in place, a loaded one opens the same page in a new tab in that
// profile (D1741 default D2, as Chrome).
//
// The menu portals onto this frame's <body>, where the occlusion scan makes
// it a hole in the web view (browser/occluders.ts).
//
// Also here: what a tab whose profile was deleted shows (`ProfileGone`).
import { useEffect, useRef, useState } from "react";
import { FolderOpen, History, Plus, Settings2 } from "lucide-react";
import { isMac, isMod } from "@platform/lib/platform";
import { preferredProfileId, profileById, profileList, useBrowserProfiles } from "@platform/lib/browser-profiles";
import type { WorkspaceBrowserApi } from "@platform/lib/workspace-bridge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@platform/shadcn/ui/dropdown-menu";
import { isProfileMenuKey, isWebUrl } from "./browser-lib";
import { ProfileAvatar } from "./ProfileAvatar";
import { openProfileDialog } from "./ProfileDialogs";
import { openHistoryPage, openNewTabIn, openPageIn, openProfileFolder, switchThisTab } from "./profile-actions";
import { isHistoryKey } from "./history-lib";

const ICON = { size: 16, strokeWidth: 2, "aria-hidden": true } as const;

// The page's one circle: what ⌘⇧M (and the host's `openProfiles`) opens.
let opener: (() => void) | null = null;

/** Open this page's profile menu (the port's `openProfiles`). */
export function openProfileMenu(): void {
  opener?.();
}

export function ProfileButton({
  api,
  profile,
  on,
  url,
}: {
  api: WorkspaceBrowserApi | null;
  /** The tab's profile (fixed for its view). */
  profile: string | null;
  /** Profiles are on (`useTabProfile`). */
  on: boolean;
  /** The web page the tab is on (null: a blank tab). */
  url: string | null;
}) {
  const store = useBrowserProfiles();
  const [open, setOpen] = useState(false);
  const current = profileById(profile, store);
  const others = profileList(store).filter((p) => p.id !== current?.id);
  const shown = !!api && on && !!current;
  // The default says so once there is another to tell it from.
  const def = others.length > 0 ? preferredProfileId(store) : null;

  // ⌘⇧M in this page (the bar, a field of the page's own): the menu.
  const openRef = useRef(() => {});
  openRef.current = () => {
    if (!shown) return;
    try {
      window.focus();
    } catch {
      /* not ours to focus */
    }
    setOpen(true);
  };
  // ⌘Y in this page: the profile's History page (D1743, as Chrome).
  const historyRef = useRef<() => boolean>(() => false);
  historyRef.current = () => {
    if (!shown || !current) return false;
    openHistoryPage(current.id);
    return true;
  };
  useEffect(() => {
    const run = () => openRef.current();
    opener = run;
    const onKey = (e: KeyboardEvent) => {
      if (isHistoryKey(e, isMod(e))) {
        if (!historyRef.current()) return;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!isProfileMenuKey(e, isMod(e))) return;
      e.preventDefault();
      e.stopPropagation();
      run();
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      if (opener === run) opener = null;
    };
  }, []);

  if (!shown || !current) return null;

  const blank = !isWebUrl(url);
  const pick = (id: string) => {
    if (blank) switchThisTab(id);
    else openPageIn(url!, id);
  };
  const add = () =>
    openProfileDialog({
      kind: "add",
      // The new profile, at once: in place on a blank tab, else a new tab.
      onSaved: (p) => (blank ? switchThisTab(p.id) : openNewTabIn(p.id)),
    });

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="bar-ctl bar-ctl-icon browser-profile-btn"
            aria-label={`Profile: ${current.name}`}
            data-hint={open ? "" : current.name}
          >
            <ProfileAvatar name={current.name} colour={current.colour} />
          </button>
        }
      />
      <DropdownMenuContent align="end" sideOffset={6} className="browser-profile-menu w-auto min-w-60 max-w-80" aria-label="Profiles">
        <DropdownMenuItem className="browser-profile-row" aria-label={`Edit profile ${current.name}${current.id === def ? ", default" : ""}`} onClick={() => openProfileDialog({ kind: "edit", id: current.id })}>
          <ProfileAvatar name={current.name} colour={current.colour} size={28} />
          <span className="browser-profile-name">{current.name}</span>
          {current.id === def && <span className="browser-profile-tag">Default</span>}
          <span className="browser-profile-aside">Edit</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {others.length > 0 && (
          <DropdownMenuGroup>
            <DropdownMenuLabel>Other profiles</DropdownMenuLabel>
            {others.map((p) => (
              <DropdownMenuItem key={p.id} className="browser-profile-row" onClick={() => pick(p.id)}>
                <ProfileAvatar name={p.name} colour={p.colour} />
                <span className="browser-profile-name">{p.name}</span>
                {p.id === def && <span className="browser-profile-tag">Default</span>}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        )}
        <DropdownMenuItem onClick={add}>
          <Plus {...ICON} />
          Add profile
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => openProfileDialog({ kind: "manage" })}>
          <Settings2 {...ICON} />
          Manage profiles
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => openHistoryPage(current.id)}>
          <History {...ICON} />
          History
          <span className="browser-profile-aside">{isMac ? "⌘Y" : "Ctrl+Y"}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => openProfileFolder(current.path)} disabled={current.missing}>
          <FolderOpen {...ICON} />
          Show profile folder
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A TAB WHOSE PROFILE WAS DELETED (another window, another app): it does not
 *  load, and offers the default profile or the default browser instead. */
export function ProfileGone({ api, url }: { api: WorkspaceBrowserApi | null; url: string | null }) {
  const store = useBrowserProfiles();
  const def = profileById(preferredProfileId(store), store);
  return (
    <div className="browser-note" role="status">
      <div className="browser-note-title">This profile was deleted</div>
      <div className="browser-profile-gone-actions">
        {def && (
          <button type="button" className="btn btn-secondary" onClick={() => switchThisTab(def.id)}>
            Open in {def.name}
          </button>
        )}
        {isWebUrl(url) && (
          <button type="button" className="btn btn-secondary" onClick={() => api?.external(url)}>
            Open in default browser
          </button>
        )}
      </div>
    </div>
  );
}
