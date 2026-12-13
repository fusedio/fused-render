import { LayoutDashboardIcon, ListIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { isTabHidden, TAB_VISIBILITY_EVENT } from "@platform/lib/pause-while-hidden";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { ModeMenu, OverflowMenu } from "@apps/explorer/BarMenu";
import { BookmarkStar, BreadcrumbBar } from "@apps/explorer/Breadcrumb";
import { FileSearchField } from "@apps/explorer/FileSearchField";
import { PathStatus } from "@apps/explorer/listing/path-crumbs";
import Listing from "@apps/explorer/Listing";
import { TopbarActions } from "@apps/explorer/Preview";
import { canvasMenuRows } from "@apps/explorer/lib/canvas-rows";

// Shared by the tab frames in this window. Ordinary folders never write it.
const MODE_KEY = "fused.canvas.folderMode";

export function preferCanvasWorkbench(search: string): boolean {
  const query = new URLSearchParams(search);
  // An explicit view, a search or a reveal needs the requested folder view.
  if (["_mode", "q", "sel", "_snapshot"].some((key) => query.has(key))) return false;
  try {
    return sessionStorage.getItem(MODE_KEY) === "workbench";
  } catch {
    return false;
  }
}

export function CanvasModes({ path, listing, select }: {
  path: string;
  listing: boolean;
  select: (listing: boolean) => void;
}) {
  useEffect(() => {
    const remember = () => {
      if (isTabHidden()) return;
      try {
        sessionStorage.setItem(MODE_KEY, listing ? "_listing" : "workbench");
      } catch {
        // Browsing still works with storage disabled.
      }
    };
    remember();
    window.addEventListener(TAB_VISIBILITY_EVENT, remember);
    return () => window.removeEventListener(TAB_VISIBILITY_EVENT, remember);
  }, [listing]);

  return (
    <ModeMenu
      entries={[
        { mode: "workbench", icon: <LayoutDashboardIcon size={16} /> },
        { mode: "_listing", icon: <ListIcon size={16} /> },
      ]}
      active={listing ? "_listing" : "workbench"}
      busy={null}
      onSelect={(mode) => select(mode === "_listing")}
      tabs
      page={path}
    />
  );
}

export function CanvasFolder({ path, home, sync, url, listing, select }: {
  path: string | null;
  home: string;
  sync: ReactNode;
  url: string | null;
  listing: boolean;
  select: (listing: boolean) => void;
}) {
  const [search, setSearch] = useState("");
  useEffect(() => { if (!listing) setSearch(""); }, [listing]);
  if (!path) return (
    <div style={{ minHeight: 48, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
      {sync}
      <BookmarkStar name="" />
    </div>
  );
  return (
    <PathStatus.Provider value={sync}>
      <BreadcrumbBar fsPath={path} home={home} />
      <TopbarActions>
        <CanvasModes path={path} listing={listing} select={select} />
        {!listing && (
          <OverflowMenu title="Canvas actions" items={[
            ...(url ? [{ label: "Open in workbench", icon: MenuIcons.open, onClick: () => window.open(url, "_blank", "noopener,noreferrer") }] : []),
            ...canvasMenuRows(path, home).share,
          ]} />
        )}
      </TopbarActions>
      {listing ? (
        <Listing fsPath={path} barChrome hasWorkbenchMode localQuery={search} />
      ) : (
        <FileSearchField active folder fsPath={path} onSearch={(query) => {
          setSearch(query);
          select(true);
        }} />
      )}
    </PathStatus.Provider>
  );
}
