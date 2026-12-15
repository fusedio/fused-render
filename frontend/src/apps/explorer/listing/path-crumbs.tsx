// Decision 1: the breadcrumbs shown inside the merged search field
// (Listing.tsx) while it is empty — one field carrying either a path or a
// pattern, magnifier at the left edge, breadcrumbs behind it when there is
// nothing typed. Same segments as Breadcrumb.tsx's own path strip, built the
// same way, but click-to-navigate only: no spring-loaded drag targets, no
// GNOME-style shrink-on-overflow. Those stay with the plain-file bar
// (deferred) — the decision is the merge itself, not carrying every
// crumb-strip behavior into the new home.
import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { navigate } from "@platform/lib/router";
import { cameFromSelParam } from "@apps/explorer/listing/selection";
import { isRemoteLocation } from "@platform/lib/path-url";
import { remoteCrumbs } from "@apps/explorer/listing/remote-crumbs";
import { CRUMB_PATH_ATTR } from "@apps/explorer/topbar-menu";

export const PathStatus = createContext<ReactNode>(null);

export function PathCrumbs({
  fsPath,
  home,
}: {
  fsPath: string;
  home?: string;
}) {
  // Left-aligned at rest, right after the magnifier — a detached path was
  // the exact "icon over here, path over there" arrangement rejected for
  // this bar. A narrow field still has to keep the CURRENT folder readable
  // rather than the root, so overflow is handled by scrolling the strip to
  // its own end (the same tail-pin `#breadcrumb .crumbs` uses) instead of by
  // packing the content against the right edge, which pulled the whole
  // strip away from the glyph even when it was not overflowing at all.
  // Re-pins on `fsPath`/`home` (a new path can overflow where the old one
  // didn't) and on resize (the field's own width can change what overflows
  // with no path change at all) — deliberately NOT on every render: a
  // manual scroll-back to see the root would otherwise get snapped back to
  // the tail by the next unrelated re-render.
  const status = useContext(PathStatus);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const pin = () => {
      el.scrollLeft = el.scrollWidth;
    };
    pin();
    const ro = new ResizeObserver(pin);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fsPath, home]);

  // An S3 folder's Listing claims the bar like a local one, so its resting
  // crumbs are the bucket address's — the same pieces the bar's own strip
  // draws for an S3 file (remote-crumbs.tsx).
  if (isRemoteLocation(fsPath)) {
    return (
      <div className="listing-search-crumbs" ref={ref}>
        {remoteCrumbs(fsPath)}
      </div>
    );
  }

  const underHome = home !== undefined && fsPath.startsWith(home + "/");
  const rest = underHome ? fsPath.slice((home as string).length) : fsPath;
  const allParts = rest.split("/").filter((s) => s.length > 0);
  // A Windows path's first segment is the drive ("C:"): that drive IS the root
  // crumb and targets "C:/" (bare "C:" is cwd-relative, "/" is no root there).
  const isDrive = !underHome && /^[A-Za-z]:$/.test(allParts[0] || "");
  const parts = isDrive ? allParts.slice(1) : allParts;
  const rootTarget = underHome ? (home as string) : isDrive ? allParts[0] + "/" : "/";

  const pieces: ReactNode[] = [
    <a
      key="root"
      href="#"
      className={"path-crumb" + (parts.length === 0 ? " last" : "")}
      // An ancestor names its folder to the bar's right-click (topbar-menu).
      {...(parts.length === 0 ? {} : { [CRUMB_PATH_ATTR]: rootTarget })}
      onClick={(e) => {
        e.preventDefault();
        // `sel` lands the ancestor with the child we came out of highlighted —
        // the same file-manager rule Breadcrumb.tsx's own crumbs and the
        // keyboard's go-up chord follow (listing/selection.ts cameFromSelParam).
        navigate(rootTarget, { isDir: true, sel: cameFromSelParam(rootTarget, fsPath) });
      }}
    >
      {underHome ? "~" : isDrive ? allParts[0] : "/"}
    </a>,
  ];
  let acc = rootTarget === "/" ? "" : rootTarget;
  parts.forEach((part, i) => {
    acc = acc + (acc.endsWith("/") ? "" : "/") + part;
    const target = acc;
    const isLast = i === parts.length - 1;
    if (i > 0 || underHome || isDrive) {
      pieces.push(
        <span key={"sep" + i} className="path-crumb-sep">
          /
        </span>,
      );
    }
    if (isLast) {
      pieces.push(
        <span key={target} className="path-crumb last" title={part}>
          {part}
        </span>,
      );
    } else {
      pieces.push(
        <a
          key={target}
          href="#"
          className="path-crumb"
          title={part}
          {...{ [CRUMB_PATH_ATTR]: target }}
          onClick={(e) => {
            e.preventDefault();
            // Same rule as the root crumb above: land on the ancestor with the
            // child we came out of highlighted.
            navigate(target, { isDir: true, sel: cameFromSelParam(target, fsPath) });
          }}
        >
          {part}
        </a>,
      );
    }
  });

  // This strip does NOT carry the plain-file bar's own `crumbs` class: every
  // `.crumbs` rule in explorer.css — including ones written for the sibling
  // strip that does not exist once a folder is claimed — would match this
  // element too, at a specificity this class alone could not out-rank.
  // `.listing-search-crumbs` below is self-sufficient: whatever it needs
  // from the plain strip's look (the monospace font, the hidden scroll
  // container) is declared on it directly instead of inherited through a
  // shared class name.
  return (
    <div className="listing-search-crumbs" ref={ref}>
      {pieces}
      {status}
    </div>
  );
}
