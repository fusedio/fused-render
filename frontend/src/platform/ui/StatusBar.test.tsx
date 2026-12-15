// StatusBar's own composition rules (D565, code review finding #8; the
// status-bar merge narrowed this to two sections, a follow-up revision split
// Models back out into its own chip for a third): Models, Activity and
// Notifications, left to right, always rendered — replacing
// `tests/test_queue_dock.py::test_the_bar_reserves_space_inside_main_not_the_floating_column`,
// which only ever grepped the stylesheet for a literal `.status-bar:empty`
// string and could not see whether the bar actually behaves this way. The
// bare-`<DownloadManager />` fallback for an omitted `activity` prop is left
// to that pytest's own source check (`{activity ?? <DownloadManager />}`):
// the real `DownloadManager` polls `/api/jobs` on mount, which this file
// cannot exercise without mocking `@platform/lib/api` — the exact
// contamination risk DownloadManager.test.tsx's own header comment documents
// for the identical reason.
import { expect, test } from "bun:test";
import { create, type ReactTestRendererJSON } from "react-test-renderer";

// StatusBar's bare-DownloadManager fallback pulls in router.ts (a terminal
// row's rowClick dispatches through `navigateToJobPage`), which reads
// `location` at module scope — so the shim has to land before the import,
// via a dynamic import exactly like JobRow.test.tsx's own.
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();
const { default: StatusBar } = await import("@platform/ui/StatusBar");

function classesOf(node: ReactTestRendererJSON | ReactTestRendererJSON[] | null): string[] {
  const nodes = Array.isArray(node) ? node : node ? [node] : [];
  return nodes
    .filter((n): n is ReactTestRendererJSON => typeof n !== "string")
    .map((n) => n.props?.className as string);
}

test("renders all three sections, left to right: models, activity, repoUpdates", () => {
  const tree = create(
    <StatusBar
      models={<div className="fake-models">m</div>}
      activity={<div className="fake-activity">a</div>}
      repoUpdates={<div className="fake-updates">u</div>}
    />,
  ).toJSON();
  const bar = tree as ReactTestRendererJSON;
  expect(bar.props.className).toBe("status-bar");
  expect(classesOf(bar.children as unknown as ReactTestRendererJSON[])).toEqual([
    "fake-models",
    "fake-activity",
    "fake-updates",
  ]);
});

test("the System chip renders first, alone in the left-hugging start slot", () => {
  const tree = create(
    <StatusBar
      terminalDock={<div className="fake-terminal">t</div>}
      system={<div className="fake-system">s</div>}
      models={<div className="fake-models">m</div>}
      activity={<div className="fake-activity">a</div>}
    />,
  ).toJSON();
  const bar = tree as ReactTestRendererJSON;
  const kids = bar.children as unknown as ReactTestRendererJSON[];
  expect(classesOf(kids)).toEqual([
    "status-bar-start",
    "fake-terminal",
    "fake-models",
    "fake-activity",
  ]);
  expect(classesOf(kids[0].children as unknown as ReactTestRendererJSON[])).toEqual([
    "fake-system",
  ]);
});

test("the Updates chip sits in the start slot before System", () => {
  const tree = create(
    <StatusBar
      updates={<div className="fake-upd">v</div>}
      system={<div className="fake-system">s</div>}
      activity={<div className="fake-activity">a</div>}
    />,
  ).toJSON();
  const kids = (tree as ReactTestRendererJSON).children as unknown as ReactTestRendererJSON[];
  expect(classesOf(kids)).toEqual(["status-bar-start", "fake-activity"]);
  expect(classesOf(kids[0].children as unknown as ReactTestRendererJSON[])).toEqual(["fake-upd", "fake-system"]);
});

test("no System chip, no start slot: the right-packed run is untouched", () => {
  const tree = create(
    <StatusBar
      terminalDock={<div className="fake-terminal">t</div>}
      activity={<div className="fake-activity">a</div>}
    />,
  ).toJSON();
  const bar = tree as ReactTestRendererJSON;
  expect(classesOf(bar.children as unknown as ReactTestRendererJSON[])).toEqual([
    "fake-terminal",
    "fake-activity",
  ]);
});

test("omitted sections render nothing for their slot — not an empty wrapper", () => {
  const tree = create(<StatusBar activity={<div className="fake-activity">a</div>} />).toJSON();
  const bar = tree as ReactTestRendererJSON;
  // React drops `undefined` children outright — the bar has exactly the one
  // real section, no placeholder node standing in for the others.
  expect(classesOf(bar.children as unknown as ReactTestRendererJSON[])).toEqual(["fake-activity"]);
});
