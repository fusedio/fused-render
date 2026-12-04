// The file-explorer walkthrough. It was the whole first-run tour once; this is
// what is left of it: three controls a plain folder view always has, walked
// left to right along its own crumb bar.
//
// Every step is one short phrase. A replay is read in a second or skipped, so
// the copy names the control's job with a concrete verb and stops there — the
// long explanations the older steps carried (split panes, right-click menus)
// were paragraphs nobody finishes on a tour they asked to see again.
//
// Three steps LEFT this file rather than being shortened. "Side by side" and
// "Ask AI" pointed at the folder's side pane, which a folder view no longer
// draws (Claude's chats live in the window's right panel), and
// `.listing-head-menu` no longer exists in any markup — its actions are the
// bar's right-click menu now (topbar-menu.ts). Each was pointing at nothing
// and presentSteps was silently dropping it.
import type { Tour } from "./registry";

export const explorerTour: Tour = {
  id: "explorer",
  title: "File explorer",
  // FOLDER VIEWS only, not "/explorer" itself: that route is the launcher page
  // (recents/sessions/repos) with none of this tour's chrome, and a matches()
  // that claimed it made a replay asked for there find no targets and silently
  // do nothing.
  matches: (pathname) => pathname.startsWith("/explorer/view/"),
  // A REAL folder — the user's home directory, asked of the server, since no
  // fixed path exists to write down. /explorer can't be the start: see above.
  // Imported dynamically INSIDE the function: the api module (and the router,
  // which reads location at module init) must not ride along into every
  // DOM-free import of the registry — this file's whole layer is loadable in a
  // bare test runtime, and only this one code path may fetch.
  startPath: async () => {
    const { getConfig } = await import("@platform/lib/api");
    // The router's own codec, not an inlined split-on-"/".
    const { viewUrlForFsPath } = await import("@platform/lib/router");
    return viewUrlForFsPath((await getConfig()).home);
  },
  steps: () => [
    // The bar's own box, not `.crumbs` inside it: over a folder the bar portals
    // into the listing's column (listing/folder-chrome.ts) and carries the
    // arrows, the star and the search row with it, so `#breadcrumb` is the strip
    // the next two steps are both inside of.
    {
      element: "#breadcrumb",
      popover: {
        title: "Your location",
        description: "Every view lives in the URL.",
      },
    },
    // The ★ at the tail of the path (Breadcrumb.tsx's BookmarkStar, which takes
    // the id as a prop so a split panel's per-pane copies stay anonymous — this
    // is the one that is rendered with it).
    {
      element: "#bookmark-btn",
      popover: {
        title: "Bookmark",
        description: "Bookmark this view for one-click return.",
      },
    },
    {
      element: ".listing-search",
      popover: {
        title: "Search",
        description: "Search files in this folder and below.",
      },
    },
  ],
};
