// Who owns the explorer's CRUMB BAR right now — the shell, or whichever view
// underneath it has the merged field (a folder's Listing, or a plain file's
// FileSearchField).
//
// Over a FOLDER the bar's `···` sits at the far end of a bar whose other end
// is the path, three hundred pixels from the search box that is the folder's
// actual control. So a folder view CLAIMS the bar: the splits go away and the
// `···` re-renders inside the listing's search row, next to the thing it acts
// on (Listing.tsx). A plain FILE claims the bar too (FileSearchField.tsx), for
// the same reason the star and the click-to-edit path give way to the field's
// own copies. The bar itself never moves: it stays where it always rendered,
// spanning the shell's full width.
//
// A module store rather than a prop because the two components are SIBLINGS —
// App renders <Breadcrumb> above <Listing>/<Preview>, and which of those the
// content resolves to is decided several levels down (a directory's `_mode`
// can leave the listing for `git` without remounting the bar). The
// same shape as lib/ui-overlay and fs-clipboard: state that lives just outside
// a remount boundary, with a subscribe/snapshot pair for useSyncExternalStore.
//
// A STACK, not a boolean: a claim is released on unmount, and a swap can hold
// two folder views at once (folder→folder hop, scaffold→resolved), so a
// straight `false` on release would leave the bar hidden or doubly rendered
// depending on which side of the swap ran last. The newest claim wins — during
// a swap that is the incoming view, whichever order the commit runs in. Claims
// are idempotent per caller (each returns its own release, called at most once
// by the effect that made it).
type Claim = Record<string, never>;

let claims: Claim[] = [];
const subscribers = new Set<() => void>();

function notify(): void {
  for (const fn of subscribers) fn();
}

export function claimFolderChrome(): () => void {
  const claim: Claim = {};
  claims.push(claim);
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const i = claims.indexOf(claim);
    if (i >= 0) claims.splice(i, 1);
    notify();
  };
}

export function folderChromeClaimed(): boolean {
  return claims.length > 0;
}

export function subscribeFolderChrome(fn: () => void): () => void {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}

// Test seam: the store outlives any component, so a test that claims must be
// able to put it back.
export function resetFolderChrome(): void {
  claims = [];
  notify();
}
