// useAppActionRows' rows by role — what the hook hands bar-menus' entryMenu.
// `isEntry: false` keeps every fetch in the hook (getAppEntry,
// useAppDoctorChecks, useAppVersionLabel) from firing on a plain page, which
// is the case these pin: no app rows, and the Embed row of Open in ▸ only
// when the caller has an embed to open. `appShareRows` is plain data.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";

import { appModelsRow, appShareRows, useAppActionRows, type AppActionRows } from "@apps/explorer/EntryActionsMenu";
import type { MenuEntry } from "@platform/ui/ContextMenu";

let renderers: ReactTestRenderer[] = [];
afterEach(() => {
  for (const renderer of renderers) renderer.unmount();
  renderers = [];
});

function renderRows(fsPath: string, onOpenEmbed?: () => void): AppActionRows {
  let rows!: AppActionRows;
  function Probe() {
    rows = useAppActionRows({ fsPath, isEntry: false, onOpenEmbed });
    return null;
  }
  act(() => {
    renderers.push(create(createElement(Probe)));
  });
  return rows;
}

const labels = (items: MenuEntry[]) => items.map((i) => (i === "separator" ? "—" : i.label));

describe("useAppActionRows — a page that is not an app", () => {
  test("no app rows at all: no Open as App, Share, Download app or App settings", () => {
    const rows = renderRows("/repo/notes.txt", () => {});
    expect(rows.isEntry).toBe(false);
    expect(rows.openAs).toEqual([]);
    expect(rows.share).toEqual([]);
    expect(rows.settings).toEqual([]);
    expect(rows.badge).toBeUndefined();
  });
});

describe("appShareRows", () => {
  test("flag on: Share… then Download app; flag off: Download app alone", () => {
    const noop = () => {};
    expect(labels(appShareRows({ sharing: true, onShare: noop, onDownload: noop }))).toEqual([
      "Share…",
      "Download app",
    ]);
    expect(labels(appShareRows({ sharing: false, onShare: noop, onDownload: noop }))).toEqual(["Download app"]);
  });

  test("an export in flight says so and cannot be started twice", () => {
    const [download] = appShareRows({ sharing: false, onShare: () => {}, onDownload: () => {}, exporting: true });
    expect(download).toMatchObject({ label: "Exporting…", disabled: true });
  });
});

describe("appModelsRow", () => {
  test("only an app that declares models gets the AI models row", () => {
    expect(appModelsRow({ dir: "/a/b", name: "b", declares: true }).map((r) => r.label)).toEqual(["AI models"]);
    expect(appModelsRow({ dir: "/a/b", name: "b", declares: false })).toEqual([]);
    expect(appModelsRow({ dir: "/a/b", name: "b", declares: null })).toEqual([]);
  });
});
