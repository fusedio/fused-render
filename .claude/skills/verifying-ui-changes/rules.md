# UI rules (fused-render): what "good" means here. Read before building; testers check against it.
# UI decisions with numbers (D1569 …) live in DECISIONS.md. Missed rule in review → add one line, replace stale ones, stay under ~50 lines.

## Never broken (blocks the PR)
- No clipped menus, pickers, dialogs or text at 1440, ~1100 and 390 px wide.
- Every visible button, row and link fully drawn, aligned and clickable. No dead clicks.
- No overlapping elements, stray scrollbars or sideways page scroll.
- No console errors on load or in any flow you ran. State survives a reload.

## Consistency
- One word per concept everywhere; same status → same colour, icon and casing in every view.
- Same element (row, card, chip, menu, head) → same look and behaviour wherever it shows. See twins.md.
- One unread state: dots clear everywhere together. Opening counts as read; a close never does; Mark as unread holds until the next open or news (D1693). NEW only for unread.
- Same task state shows the same ring on rail, card head and list row.
- Tooltips on rail rings and doors: title only, one line, same form when active. (D1584)
- Every column header: one band, one padding. (D1584)
- Use the workbench's own node icons; invent no glyphs.
- "Same as X" means open X and compare both side by side, not from memory.

## Reuse, don't restyle
- Reuse the existing component and its CSS class before writing new CSS. New CSS for an existing kind of element is a defect.
- Menus follow their kind's rules; a kebab menu equals the right-click menu of the same thing.
- Equal elements get equal padding; align on the existing grid.

## Simplicity
- Show only what the user needs to act on this screen; nest the rest.
- Only critical actions get visible buttons; the rest go behind hover or the kebab.
- Plain product words, short. No internal ids or jargon in the UI.
- Every action gives feedback (loading, saved, failed); destructive or long actions have cancel/undo.

## Windows and hover
- Hover preview closes on leave; a clicked window closes on one outside press; a pinned window changes only by unpin.
- Hover never changes a clicked or pinned window. Nothing in one window opens or closes the other.
- Pins are never hidden or closed by opening the panel.
- Never pop a hover card while a mouse button is held (text selection).
- Entering the rail from outside waits 300 ms; inside it is instant.
- Opening one window must not move or dim the other; scrim only on the hovered window.

## Continuity and motion
- Moving between items keeps the window open and swaps content in place: no close/reopen flicker.
- Hovering between items: no jumping or jitter, pinned or not.
- Opening a menu from a head must not shift the head or its anchor.
- Tab or task switch must not re-render, jump or reflow the page. (D1558)
- Reload restores pins, positions and open state with no flash.
- Swapping hover slots (count/time vs star/Open/kebab) must not change width. (D1569)
- The composer and Stop never disappear while a question card is open. (D1583)

## Placement and content
- Arrow beside Open only where the door is icon-only; never beside the word.
- Tags are whole or hidden, never cut to an icon; the PR tag outlasts the branch tag.
- Folder names do not truncate unless long.
- Left-rail clicks never replace a tab: every open is a new tab or the exact-address tab. (D1576, D1585, D1591)

## Scope
- Ship only the change asked for. List review-suggested UI changes in the PR instead of applying them.
