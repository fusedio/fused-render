// A NEW TAB'S PATH BAR (D1618; Akshil, 2026-12-11, on the launcher's own
// search card: "can we have a empty path bar copied from file explorer view so
// i can copy address and paste and enter and it works, that can also double
// down as search"). The explorer's own merged field (SearchField), in the bar
// a folder and a file wear (`#breadcrumb`, its `.crumb-search-slot`), over a
// page that is at no path yet — so the box rests EMPTY (SearchField `bare`).
//
// No logic of its own: the same three hooks a folder's box and a file's box
// call (FileSearchField.tsx), read against the HOME folder — where `~` and a
// relative path resolve, and what a search searches.
//
//   - AN ADDRESS (`~/Projects/app`, `/tmp/x.csv`, a path being typed) stays on
//     this page: the field completes it, and Enter opens the folder or the file
//     it names — in this tab, as any pick on the page does.
//   - ANYTHING ELSE IS A SEARCH, and this page has no list to answer one with:
//     the moment the field's own gate opens for it, the tab goes to the home
//     folder with the query attached (`navigate`'s `opts.q`), whose Listing
//     searches — the hand-off a file's box makes to its parent folder. The bar
//     is the same strip in the same place there, and its field takes the
//     keyboard as it stands, with whatever was typed on the way
//     (listing/typing-carry.ts), so the typing goes on without a letter lost.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { isMod } from "@platform/lib/platform";
import { navigate } from "@platform/lib/router";
import { SearchField } from "@apps/explorer/SearchField";
import { requestSearchFocus } from "@apps/explorer/listing/search-focus";
import { carryTyping, endTypingCarry } from "@apps/explorer/listing/typing-carry";
import { isLiteralAddress } from "@apps/explorer/listing/path-shaped-query";
import { showingSearchHits } from "@apps/explorer/listing/search-body-mode";
import { useCompletion } from "@apps/explorer/listing/useCompletion";
import { useListingSearch } from "@apps/explorer/listing/useListingSearch";
import { useTypedPathAddress } from "@apps/explorer/listing/useTypedPathAddress";

export interface NewTabBarProps {
  home: string;
  /** The field's `<input>`, the page's to focus (Escape on one of its items). */
  inputRef: RefObject<HTMLInputElement>;
  /** ↓ in the empty box: the page's first item takes the keyboard. Returns
   *  whether there was one. */
  onLeaveDown: () => boolean;
}

export function NewTabBar({ home, inputRef, onLeaveDown }: NewTabBarProps) {
  // `urlSync` off: this page's URL carries no query. `fireEmptyScan` off: this
  // instance shows no result (FileSearchField.tsx, the same two).
  const { query, setQuery, q, searching, isPathQuery, gateOpen, commitSearch, prefetchIndex, searchState, awaitingCommit } =
    useListingSearch(home, home, 0, false, undefined, false);
  const typedAddress = useTypedPathAddress(query, home, home);
  const completion = useCompletion(query, home, home);
  const committed = showingSearchHits(searchState, awaitingCommit);

  // THE HAND-OFF (header). A layout effect, as a file's box makes it: ahead of
  // the hook's own request, so no search goes out from this page. A path-
  // shaped query never leaves — the hook runs no search for one either
  // (`isPathQuery`), and its Enter is the field's own. Nor does a LITERAL
  // ADDRESS with a space in it (`~/my folder`): it reads as a search pattern
  // to `isPathQuery`, and the tab left for the home folder's search while
  // the path was still being typed, ahead of the Enter that opens it.
  //
  // ONLY ONCE THE TWO VALUES AGREE (`query === q`): `searching` and the gate
  // are read off the deferred text and `isPathQuery` off the live one, so
  // for the render between them a box just CLEARED (Escape on a typed path)
  // read as a search still two characters long and no longer a path — and
  // the tab went to the home folder with an empty query.
  //
  // ONCE PER TEXT TYPED: the hop normally takes this page away. Where it did
  // not (a hop refused), emptying the box re-arms it, so the next search is
  // not swallowed.
  //
  // NEVER MID-COMPOSITION: an IME's text in the making (Japanese, Chinese, a
  // dead key) is in the box already, and a pause in it would take the tab
  // away with half a word — the rest of the composition lost with the box.
  // The hop waits for the composition's end. State, not a ref: its end must
  // run this effect again.
  const [composing, setComposing] = useState(false);
  const fired = useRef(false);
  useLayoutEffect(() => {
    if (query === "" && q === "") fired.current = false;
    if (fired.current || composing) return;
    if (query !== q || q.trim() === "") return;
    if (!searching || !gateOpen || isPathQuery || isLiteralAddress(query)) return;
    fired.current = true;
    // What is typed while the tab changes pages is kept for the folder's own
    // field (typing-carry.ts): the reader does not stop typing for the hop.
    carryTyping(inputRef.current, query);
    navigate(home, { isDir: true, q: query });
  });

  // The caret starts in the bar, as a browser's new tab puts it in the address
  // field — through the field's own focus request, which opens it empty.
  // A hand-off still in flight is over (a Back to this page inside its few
  // seconds): this box is a new one, never the field that text was for.
  useEffect(() => {
    endTypingCarry();
    requestSearchFocus("");
  }, []);

  // ⌘L / Ctrl+L: the location bar's key, as over a folder (Breadcrumb.tsx —
  // not mounted here). What is typed stays, selected.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!isMod(e) || e.key.toLowerCase() !== "l") return;
      const t = e.target as HTMLElement | null;
      // Another field keeps its own key; the bar's own box selects its text.
      if (t && t !== inputRef.current && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [inputRef]);

  const onKeyDown = (e: KeyboardEvent) => {
    // The box empty: ↓ leaves it for the page's items. With something typed
    // the arrows are the field's own (its dropdown stops them before here).
    if (e.key !== "ArrowDown" || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (e.target !== inputRef.current || query !== "") return;
    if (onLeaveDown()) e.preventDefault();
  };

  return (
    <div
      id="breadcrumb"
      className="ws-newtab-bar"
      onKeyDown={onKeyDown}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
    >
      <div className="crumb-search-slot">
        <SearchField
          bare
          active
          searchInputRef={inputRef}
          fsPath={home}
          home={home}
          query={query}
          q={q}
          setQuery={setQuery}
          searching={searching}
          isPathQuery={isPathQuery}
          committed={committed}
          // Has this query's commit gate opened yet (FileSearchField.tsx on
          // the two things called `awaitingCommit`).
          awaitingCommit={!gateOpen}
          commitSearch={commitSearch}
          prefetchIndex={prefetchIndex}
          typedAddress={typedAddress}
          completion={completion}
          spinner={false}
          searchCount={null}
          searchCountFull={undefined}
          searchCountDetail={null}
          hasPin={false}
          widePin={false}
        />
      </div>
    </div>
  );
}
