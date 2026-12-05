// WHICH URL PARAMS NOTHING MAY PERSIST (LSN-12, D326). One name: `_side`.
//
// `_side` named the side pane a page drew beside itself (which companion, or
// shut). No page draws one any more — Claude's chats live in the workspace's
// right panel and Git is a page mode — and nothing in the app writes the param.
// It can still ARRIVE: a favourite saved in the pane era, a typed or pasted
// address. The host takes `_side=claude` (the chat door) and `_side=git` (the
// page's Git mode) off a tab's URL as it opens (shell/workspace workspace-lib
// `splitArrival`); any other value (`off`, `mcp`) stays on the tab's URL, read
// by nothing. This strip is what keeps that leftover out of the one store that
// records URLs by itself — RECENTS (`apps/explorer/lib/recents.ts`), whose rows
// hold what the file was, not what the chrome around it once did. Bookmarks
// are an explicit capture and keep their URL verbatim.
//
// Kept DOM-free and separate from its caller so a bun test can pin the rule
// without importing the hooks and network around it.
const SESSION_OMIT = new Set(["_side"]);

// TEXTUAL, not URLSearchParams: a stored/recorded query is the shell's query
// string VERBATIM, and round-tripping it would quietly rewrite a template's own
// params (`q=a+b%2Cc`, `stretch=2,1471`) on every record.
export function stripSessionParams(search: string): string {
  if (search === "") return "";
  return search
    .split("&")
    .filter((p) => p !== "" && !SESSION_OMIT.has(p.split("=", 1)[0]))
    .join("&");
}
