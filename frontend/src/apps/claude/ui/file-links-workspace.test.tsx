// With the Workspace-tabs flag on, a LOCAL file link in a chat opens a workspace
// TAB (always a new one: a plain open would navigate the active tab away), not
// the preview overlay; with it off nothing changes.
import { installDomShim, installPortalContainer, removePortalContainer } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, expect, test } from "bun:test";
import { act, create } from "react-test-renderer";

import { bootWorkspaceHost, registerWorkspaceImpl, resetWorkspaceHostForTests } from "@platform/lib/workspace-bridge";
import { viewUrlForFsPath } from "@platform/lib/router";
import { FilePreviewModal } from "./FilePreviewModal";
import { FilePreviewProvider, useFilePreview } from "./filePreview";
import { MarkdownView, PATH_ACTIVATE_SELECTOR } from "./MarkdownView";

const mounted: Array<ReturnType<typeof create>> = [];
function mount(el: React.ReactElement) {
  installPortalContainer();
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(el);
  });
  mounted.push(r);
  return r;
}
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  removePortalContainer();
  resetWorkspaceHostForTests();
});

function withHost() {
  const calls: Array<[string, unknown]> = [];
  const d = document as unknown as { documentElement?: unknown };
  if (!d.documentElement) d.documentElement = { classList: { add() {} } };
  bootWorkspaceHost(() => {});
  registerWorkspaceImpl({ openHref: (u: string, o?: unknown) => void calls.push([u, o]) } as never);
  return calls;
}

function Opener({ path }: { path: string }) {
  const open = useFilePreview();
  return <button onClick={() => open?.(path)} />;
}
const click = (r: ReturnType<typeof create>) => act(() => r.root.findByType("button").props.onClick());
const modals = (r: ReturnType<typeof create>) => r.root.findAllByType(FilePreviewModal);

test("in a workspace the chat opener opens a new tab and renders no overlay", () => {
  const calls = withHost();
  const r = mount(
    <FilePreviewProvider cwd="/canvas">
      <Opener path="notes/a.md" />
    </FilePreviewProvider>,
  );
  click(r);
  expect(calls).toEqual([[viewUrlForFsPath("/canvas/notes/a.md"), { newTab: true }]]);
  expect(modals(r)).toHaveLength(0);
});

test("without a workspace the same opener shows the overlay", () => {
  const r = mount(
    <FilePreviewProvider cwd="/canvas">
      <Opener path="notes/a.md" />
    </FilePreviewProvider>,
  );
  click(r);
  expect(modals(r)).toHaveLength(1);
});

test("a Cmd-click on a markdown link opens the workspace tab, not window.open", () => {
  const calls = withHost();
  const opens: string[] = [];
  const w = globalThis as unknown as { window?: { open?: (u: string) => void } };
  const before = w.window;
  w.window = { ...(before as object), open: (u: string) => void opens.push(u) } as typeof before;
  try {
    const r = mount(<MarkdownView text="x" enhance={false} cwd="/canvas" />);
    const el = { getAttribute: (k: string) => (k === "data-path" ? "/Users/u/a b.md" : null) };
    const ev = {
      target: { closest: (sel: string) => (sel === PATH_ACTIVATE_SELECTOR ? el : null) },
      preventDefault() {},
      metaKey: true,
    };
    const root = r.root.findAll((n) => n.type === "div" && !!n.props.dangerouslySetInnerHTML)[0]!;
    act(() => root.props.onClick(ev));
    expect(calls).toEqual([[viewUrlForFsPath("/Users/u/a b.md"), { newTab: true }]]);
    expect(opens).toEqual([]);
  } finally {
    w.window = before;
  }
});
