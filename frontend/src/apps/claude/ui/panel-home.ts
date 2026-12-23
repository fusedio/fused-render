// THE ACTIVE TAB'S HOME, SAID TO THE RIGHT PANEL (D1682; the workspace host
// provides it around its panel, WorkspaceHost): the folder or file the panel's
// new chat opens on for the tab on screen (`home`, the + menu's "New task in
// …" target) and where that tab stands (`place`, the rail's). A Claude home
// whose own target IS `home` cuts its Recent chats into the rail's two
// sections (claude-rail-lib `homeSplit`); any other home — another folder's
// in the panel, a page's own pane, a rail window — has no provider over it, or
// another target, and lists as before. A leaf module: the shell imports it
// through the barrel without the chat's own chunk.
import { createContext } from "react";
import type { RailPlace } from "@shell/claude-rail/claude-rail-lib";

export interface PanelHome {
  home: string;
  place: RailPlace;
}

/** THE SITE A BROWSER PROFILE'S HOME OPENS ON (D1816): the chat door param ←
 *  and Archive put on a web chat's home, its site file's path. The home then
 *  stands where a browser tab on that site does, until the tab on screen
 *  moves. */
export const HOME_SITE_PARAM = "web_site";

export const PanelHomeContext = createContext<PanelHome | null>(null);
