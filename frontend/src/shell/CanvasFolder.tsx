import { LayoutDashboardIcon, ListIcon } from "lucide-react";
import type { ReactNode } from "react";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { ModeMenu, OverflowMenu } from "@apps/explorer/BarMenu";
import { BreadcrumbBar } from "@apps/explorer/Breadcrumb";
import { FileSearchField } from "@apps/explorer/FileSearchField";
import { PathStatus } from "@apps/explorer/listing/path-crumbs";
import Listing from "@apps/explorer/Listing";
import { TopbarActions } from "@apps/explorer/Preview";
import { canvasMenuRows } from "@apps/explorer/lib/canvas-rows";

export function CanvasModes({ path, listing, select }: {
  path: string;
  listing: boolean;
  select: (listing: boolean) => void;
}) {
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
  if (!path) return <div style={{ minHeight: 48 }}>{sync}</div>;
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
      {listing ? <Listing fsPath={path} barChrome hasWorkbenchMode /> : <FileSearchField active folder fsPath={path} />}
    </PathStatus.Provider>
  );
}
