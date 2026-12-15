// Where an expert lives, in its pane (ExpertPane.tsx, ExpertFolders.tsx): no Folders tab for an expert that lives
// nowhere; the folders it has moved into as rows that open that folder's chat; and, with one open, that folder: what
// it knows there (edited as text, the save carrying the text the edit started from), what waits, Learn saying when
// there was nothing to learn, and Remove asking first.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";
import type { Expert } from "@platform/lib/experts";
import type { ExpertPlace } from "@platform/lib/expert-places";

const { ExpertPane } = await import("./ExpertPane");
const { settleConfirm, useConfirm } = await import("../dialogs/ask");
const { resetPollForTests } = await import("../state/store");

const S = "/api/experts/canvas", P = `${S}/places/ab12cd34`;
const taxi: ExpertPlace = {
  id: "ab12cd34", expert: "canvas", key: "canvas:place.ab12cd34", home: "/x/canvas/places/taxi-ab12cd34", dir: "/w/taxi", name: "taxi",
  exists: true, created: 1, last: { text: "**Noted.** Pickup times are `local`.", at: 5 }, facts: 3, waiting: 2, working: false, tasks_running: 1,
};
const gone: ExpertPlace = { ...taxi, id: "ffff0000", key: "canvas:place.ffff0000", dir: "/w/old", name: "old", exists: false, last: null, facts: 0, waiting: 0, tasks_running: 0 };

const realFetch = globalThis.fetch;
const calls: string[] = [];
let learnStarts = false;
const answers: Record<string, unknown> = {
  [`${S}/memory`]: { text: "" }, [`${S}/skills`]: { skills: [] }, [`${S}/notes`]: { notes: [] }, [`${S}/changes`]: { changes: [] },
  [`${S}/overview`]: { card: null, helped: { task: 0, breakout: 0, chat: 0, app: 0 }, recent: [], facts: 0, skills: 0, ask: [], topics: [], learned: null, session_id: "" },
  [`${S}/places`]: { places: [taxi, gone] },
  [`${P}/memory`]: { text: "- [2 · 2026-12-10] Pickup times are local.\n- [1 · 2026-12-09] The fare column is cents.\n" },
  [`${P}/waiting`]: { waiting: [{ kind: "task", title: "Fix the fare chart", at: 4 }, { kind: "chat", title: "Its chat here", at: 3 }] },
  "/api/experts": [],
};
(globalThis as { fetch: unknown }).fetch = (url: string | URL, init?: RequestInit) => {
  const u = String(url), method = init?.method || "GET";
  const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
  // Only the expert's own routes are recorded: the page's poll and anything else get a quiet answer.
  if (u.startsWith(S)) calls.push(`${method} ${u}${init?.body && method !== "GET" ? ` ${String(init.body)}` : ""}`);
  if (method === "POST" && u === `${P}/learn`) return json({ started: learnStarts });
  if (method === "PUT" && u === `${P}/memory`) return json({ text: "- merged on the server\n" });
  if (method === "DELETE" && u === P) return json({ ok: true });
  return json(method === "GET" && u in answers ? answers[u] : u.startsWith("/api/bots?") ? { ts: 1, usage: null, imessage: null, bots: [] } : { ok: true });
};
afterAll(() => { (globalThis as { fetch: unknown }).fetch = realFetch; });

const loc = globalThis.location as { pathname: string };
const realPath = loc.pathname;
const mounted: ReactTestRenderer[] = [];
beforeEach(() => { calls.length = 0; learnStarts = false; resetPollForTests(); });
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  loc.pathname = realPath;
});

const nowhere: Expert = { id: "canvas", name: "Canvas", about: "Canvases", folder: "", face: null, home: "/x/canvas", backend: "claude", model: "sonnet", effort: "medium", working: false, created: 0, last: null, updating: false, last_update: null, new: false };
const lives: Expert = { ...nowhere, places: ["has:canvas.toml"], place_count: 2, waiting: 2 };
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const text = (r: ReactTestRenderer) => JSON.stringify(r.toJSON());
// A tab is named by its id's last part (PaneParts.tsx `<uid>-<tab>`): "folders" is Folders.
const tabName = (n: { props: { id?: string } }) => String(n.props.id).split("-").pop() || "";
const tabs = (r: ReactTestRenderer) => r.root.findAll((n) => n.type === "button" && n.props.role === "tab").map(tabName);
const tab = (r: ReactTestRenderer, name: string) => r.root.find((n) => n.type === "button" && n.props.role === "tab" && tabName(n) === name);
const button = (r: ReactTestRenderer, label: string) => r.root.find((n) => n.type === "button" && n.props.children === label);
async function mount(s: Expert) {
  let r!: ReactTestRenderer;
  act(() => { r = create(createElement(ExpertPane, { s })); });
  mounted.push(r);
  await settle();
  return r;
}

test("an expert that lives nowhere looks as it always did: no Folders tab, and its folders are never read", async () => {
  const r = await mount(nowhere);
  expect(tabs(r)).toEqual(["overview", "memory", "skills", "learning"]);
  expect(text(r)).not.toContain("Folders");
  expect(calls.filter((c) => c.includes("/places"))).toEqual([]);
});

test("an expert that lives somewhere lists its folders, each a link to its chat there", async () => {
  const r = await mount(lives);
  expect(tabs(r)).toEqual(["overview", "memory", "skills", "learning", "folders"]);
  expect(text(r)).toContain("Folders");
  act(() => tab(r, "folders").props.onClick());
  const rows = r.root.findAll((n) => n.type === "li" && !!n.props["data-folder"]);
  expect(rows.map((n) => n.props["data-folder"])).toEqual(["ab12cd34", "ffff0000"]);
  const t = text(r);
  expect(t).toContain("taxi");
  expect(t).toContain("Noted. Pickup times are local.");  // its last reply there, as one plain line
  for (const chip of ["knows 3 things", "2 waiting to learn", "1 task running", "no longer lives here"]) expect(t).toContain(chip);
  expect(t).not.toContain("ab12cd34\"]");  // an id is never shown as text
  expect(rows[0].find((n) => n.type === "a").props.href).toBe("/bots/canvas/ab12cd34");
  // The Learning tab counts what waits in its folders, though its own inbox is empty.
  act(() => tab(r, "learning").props.onClick());
  await settle();
  expect(text(r)).toContain("2 conversations waiting in its folders");
  act(() => button(r, "Learn now").props.onClick());
  await settle();
  expect(calls).toContain(`POST ${S}/update {}`);
});

test("with a folder open: what it knows there, what waits, and a Learn that found nothing says so", async () => {
  loc.pathname = "/bots/canvas/ab12cd34";
  const r = await mount(lives);
  await settle();
  // The open folder shows in the Folders tab itself (a sixth tab did not fit the strip), under a way back to the list.
  expect(tabs(r)).toEqual(["overview", "memory", "skills", "learning", "folders"]);
  expect(tab(r, "folders").props["aria-selected"]).toBe(true);
  const back = () => r.root.find((n) => n.type === "button" && n.props.className === "xp-back");
  act(() => back().props.onClick());
  const open = r.root.find((n) => n.type === "a" && n.props["aria-current"] === "page");
  expect(open.props.href).toBe("/bots/canvas/ab12cd34");  // the list, with the open folder's row marked
  expect(r.root.findAll((n) => n.type === "button" && n.props.className === "xp-back")).toHaveLength(0);
  act(() => open.props.onClick({ button: 0, preventDefault() {} }));  // a press on it shows the folder again
  expect(back()).toBeTruthy();
  await settle();
  let t = text(r);
  expect(t).toContain("/w/taxi");
  expect(t).toContain("Pickup times are local.");
  expect(t).toContain("Confirmed 2×");
  expect(r.root.findAll((n) => n.type === "button" && n.props.children === "Forget")).toHaveLength(0);  // edited as text here
  expect(t).toContain("Fix the fare chart");
  expect(r.root.find((n) => n.type === "a" && n.props.children === "Open folder").props.href).toBe("/explorer/view/w/taxi");

  act(() => button(r, "Learn from this folder now").props.onClick());
  await settle();
  await settle();
  expect(calls).toContain(`POST ${P}/learn {}`);
  expect(text(r)).toContain("Nothing new to learn.");
  // One that did start says nothing of the kind.
  learnStarts = true;
  act(() => button(r, "Learn from this folder now").props.onClick());
  await settle();
  await settle();
  expect(text(r)).not.toContain("Nothing new to learn.");

  // Edit swaps the cards for the text; Save sends what the edit started from, and shows the server's merge.
  act(() => button(r, "Edit").props.onClick());
  const base = "- [2 · 2026-12-10] Pickup times are local.\n- [1 · 2026-12-09] The fare column is cents.\n";
  const area = r.root.find((n) => n.type === "textarea");
  expect(area.props.value).toBe(base);
  act(() => area.props.onChange({ target: { value: "- Pickup times are local.\n" } }));
  act(() => button(r, "Save").props.onClick());
  await settle();
  expect(calls).toContain(`PUT ${P}/memory ${JSON.stringify({ text: "- Pickup times are local.\n", base })}`);
  t = text(r);
  expect(t).toContain("merged on the server");
});

test("Remove asks first, and only a yes makes the expert leave the folder", async () => {
  loc.pathname = "/bots/canvas/ab12cd34";
  let asked: ReturnType<typeof useConfirm> = null;
  const Peek = () => { asked = useConfirm(); return null; };
  let peek!: ReactTestRenderer;
  act(() => { peek = create(createElement(Peek)); });
  mounted.push(peek);
  const r = await mount(lives);
  await settle();

  act(() => button(r, "Remove").props.onClick());
  await settle();
  expect(asked!.title).toBe("Remove taxi?");
  expect(asked!.okLabel).toBe("Remove");
  expect(asked!.text).toContain("trash");
  act(() => settleConfirm(asked!.id, false));
  await settle();
  expect(calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);

  act(() => button(r, "Remove").props.onClick());
  await settle();
  act(() => settleConfirm(asked!.id, true));
  await settle();
  await settle();
  expect(calls).toContain(`DELETE ${P}`);
});
