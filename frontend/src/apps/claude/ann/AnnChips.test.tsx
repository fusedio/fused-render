// A CHIP OF ANOTHER PAGE IS A DOOR TO THAT PAGE (SPEC §56 WS-53).
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

import { expect, test } from "bun:test";
import { act, create } from "react-test-renderer";
import type { ReactTestInstance } from "react-test-renderer";

const { AnnChips, chipsOf } = await import("./AnnChips");
import type { Annotation } from "./types";

const note = (over: Partial<Annotation>): Annotation => ({ id: "n1", content: "bigger", createdAt: 1, ...over }) as Annotation;

function doors(root: ReactTestInstance): ReactTestInstance[] {
  return root.findAll((n) => n.type === "button" && n.props.className === "c-chip-door");
}

function render(items: ReturnType<typeof chipsOf>, handlers: Record<string, unknown>) {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(<AnnChips items={items} onEdit={() => {}} onRemove={() => {}} {...handlers} />);
  });
  return r;
}

test("another page's chip says so and, pressed, asks to SHOW that page — not to edit", () => {
  const shown: unknown[] = [];
  const edited: unknown[] = [];
  const n = note({ page: "/a", pageLabel: "a.html", pageUrl: "/explorer/view/w/a.html" });
  const items = chipsOf([n], { current: "/b" });
  const r = render(items, { onShowPage: (p: unknown) => shown.push(p), onEdit: (x: unknown) => edited.push(x) });
  const door = doors(r.root)[0];
  expect(door.props.title).toBe("bigger — on a.html, click to show it");
  expect(door.props["aria-label"]).toContain("on a.html");
  expect(door.props["aria-label"]).toContain("click to show that page");
  act(() => door.props.onClick());
  expect(shown).toEqual([{ key: "/a", url: "/explorer/view/w/a.html" }]);
  expect(edited).toEqual([]);
});

test("a note with no stored address still asks, with url null", () => {
  const shown: unknown[] = [];
  const items = chipsOf([note({ page: "/a", pageLabel: "a" })], { current: "/b" });
  const r = render(items, { onShowPage: (p: unknown) => shown.push(p) });
  act(() => doors(r.root)[0].props.onClick());
  expect(shown).toEqual([{ key: "/a", url: null }]);
});

test("once its page is the shown one the same chip edits as before", () => {
  const shown: unknown[] = [];
  const edited: Annotation[] = [];
  const n = note({ page: "/a", pageLabel: "a.html", pageUrl: "/x" });
  const items = chipsOf([n], { current: "/a" });
  const r = render(items, { onShowPage: (p: unknown) => shown.push(p), onEdit: (x: Annotation) => edited.push(x) });
  const door = doors(r.root)[0];
  expect(door.props.title).toBe("bigger — click to edit");
  act(() => door.props.onClick());
  expect(edited).toEqual([n]);
  expect(shown).toEqual([]);
});

test("without onShowPage nothing changes: the chip of another page edits", () => {
  const edited: Annotation[] = [];
  const n = note({ page: "/a", pageLabel: "a.html" });
  const r = render(chipsOf([n], { current: "/b" }), { onEdit: (x: Annotation) => edited.push(x) });
  act(() => doors(r.root)[0].props.onClick());
  expect(edited).toEqual([n]);
});
