# Twin surfaces (fused-render): what the user sees as one thing. Change one, check all.
# `code:` globs are relative to frontend/src; impact.py matches them against the files you touch.
# "window A/B" = the right-rail cards. A twin the review or the user catches → add one line here.

## Task chat windows
- surfaces: window A (rail list card, + New task, Tasks/Bots/Git door cards), window B (favourite + bot cards), pinned/floating windows, Tasks page panel, right panel chat
- code: shell/claude-rail/{RailPeek,FavouritePeek,BotPeek,DoorCard,TasksPeek,ListCardHost,PlusCardHost,BotCardHost,RailPin}.tsx, shell/TaskPeek.tsx, shell/TaskCards.tsx, shell/workspace/panel/ChatView.tsx, apps/claude/{ClaudeChat,ChatMount}.tsx
- must match: one chat state per session (shared controller, no A/B difference); same send/stop/composer, NEW/unread, queue; same hover/temp/pinned model; no jump when swapping content
- exceptions: place tag only on window B, hidden on window A for the page's own place (#2469, #2287); B height cap lifted only while pinned (#2329); reply line only on hover preview (#2287)

## Task head (every host)
- surfaces: rail windows, Tasks panel, right panel chat, New task form, Tasks-card chat, favourite card
- code: shell/TaskHead.tsx, shell/TaskPeekWho.tsx, styles/task-head.css, apps/claude/ui/{Topbar,Kebab,WorktreeHintChip}.tsx, shell/claude-rail/PlaceTags.tsx
- must match: same two-line head, fold ladder (never hide ×/←, place, Open, ⋮), PR tag last to leave, branch tag whole or hidden, star on the time (row 2), Archive on status icon hover, no ↗ beside "Open"
- exceptions: page tools (camera/comment) only in the panel head (D1569); arrow only on an icon-only door (#2218)

## Rail row hover vs Tasks list row
- surfaces: right-rail ring hover row, Tasks page row, rail door tooltips, left-rail icon hints
- code: platform/lib/hints*, styles/tasks.css, shell/claude-rail/claude-rail-lib.ts, shell/sidebar-rail-lib.ts
- must match: title only (wraps) + count + time; same width as the window; scrim only on the window the ring opens (30%); pinned/active ring same row form; one line, no mid-word break
- exceptions: none

## Tasks card vs Bots card (and Git, + doors)
- surfaces: Tasks door card, Bots door card, Git card, + New task card
- code: shell/claude-rail/{DoorCard,TasksPeek,tasks-peek-store,door-card-store,PlusCardHost,plus-card-store}.*, apps/bots/components/BotList.tsx
- must match: one chassis (DoorCard): hover/pin/toggle, grips, clear of window B, Escape, resize + magnet, hover bridge
- exceptions: Tasks/Bots are left tabs; the right-rail Tasks card shows only while the panel is closed, and "Open" goes to the tab (D1554, D1555)

## Favourites vs normal tasks
- surfaces: favourite ring (window B), list ring (window A), pinned bot faces
- code: shell/claude-rail/{FavouritePeek,BotPeek,RailPeek,fav-peek-store,bot-card-store}.*
- must match: same head, hover row, pin/drag rules, ring status/unread marks, icon behaviour
- exceptions: B shows the place tag, A does not (#2287); unstar keeps the task icon (#2469); no favourites on the left rail (D1591)

## Canvas vs explorer/app files
- surfaces: canvas node chat, explorer file page, app page, folder page (rail scoping + sort)
- code: apps/canvases/CanvasWorkspace.tsx, apps/explorer/Preview.tsx, shell/claude-rail/claude-rail-lib.ts
- must match: node/file rail = own chats first, rest of the place faded (same sort path); place tags follow own place; folder rail = first level only (#2480)
- exceptions: canvas tag has the node icon, folder tag name only (#2287)

## Tabs: pages vs panel vs rail
- surfaces: tab strip, left rail, right rail/panel, + menu
- code: shell/workspace/*, shell/GlobalSidebar.tsx, shell/sidebar-rail-lib.ts
- must match: every open = a new tab or the exact-address tab; one header band for all columns (D1584); panel chat marks the active tab
- exceptions: explorer file hop stays in its tab (D1591); canvas/Home/Tasks/Bots single tab; an Explorer menu's "Open in New Tab" is always a new tab, even on the address on screen (D1702)

## Item name everywhere (favourite, tab, recent)
- surfaces: + menu Favourites, /new-tab Favourites, tab strip label, Recent rows, rail place tag
- code: shell/workspace/{newtab-rows,TabStrip,NewTabMenu,NewTab}.tsx, shell/workspace/newtab-lib.ts
- must match: same display name + icon for one item (app entry page = app name + app icon, not index.html)
- exceptions: a user-renamed favourite or its own emoji is kept
