// The tab strip's page-tools slot (SPEC §56 WS-51): an empty box, last in the
// bar (after the + and the › arrow), handed to the host as it mounts so the
// panel's chat can portal its tools into it — and handed back as null when the
// strip goes.
import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

const { default: TabStrip } = await import("./TabStrip");

const mounted: Array<ReturnType<typeof create>> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});

/** Every element the strip refs: enough of a box for its measures. */
function nodeMock(el: { type: unknown; props: Record<string, unknown> }) {
  return {
    className: el.props.className,
    scrollLeft: 0,
    scrollWidth: 100,
    clientWidth: 400,
    offsetWidth: 0,
    toggleAttribute() {},
    getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }),
    parentElement: { querySelectorAll: () => [] },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
  };
}

test("the slot is the bar's last child, and the host is handed it (then null)", () => {
  const slots: Array<unknown> = [];
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(
      <TabStrip
        tabs={[{ id: "h", label: "Home", kind: "home", icon: null, active: true, home: true }]}
        onSelect={() => {}}
        onClose={() => {}}
        plus={<button type="button" className="ws-strip-new" />}
        onToolsSlot={(el) => slots.push(el)}
      />,
      { createNodeMock: nodeMock },
    );
  });
  mounted.push(r);
  const bar = r.toJSON() as ReactTestRendererJSON;
  const kids = bar.children as ReactTestRendererJSON[];
  expect(kids[kids.length - 1].props.className).toBe("ws-strip-tools");
  // The + stands before it: the tools never sit between the tabs and the +.
  expect(kids[kids.length - 2].props.className).toBe("ws-strip-new");
  expect(slots).toHaveLength(1);
  expect((slots[0] as { className: string }).className).toBe("ws-strip-tools");
  act(() => r.unmount());
  mounted.pop();
  expect(slots[slots.length - 1]).toBeNull();
});
