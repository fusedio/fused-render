// The launcher's one view (SPEC §57), driven against a small fake DOM: the rows it draws, the keys, the three rules
// both hosts get (no stale pick, the kept empty-query list, the combobox wiring), and the Bots gate.
import { beforeEach, describe, expect, test } from "bun:test";
import type { LauncherRow } from "./launcher-lib";
import { mountLauncherView, resetLauncherViewForTests, type LauncherViewHost } from "./launcher-view";

type Listener = (e: unknown) => void;
class FakeEl {
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  attrs: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  dataset: Record<string, string> = {};
  style = { setProperty() {}, background: "" };
  className = "";
  id = "";
  value = "";
  type = "";
  autocomplete = "";
  spellcheck = true;
  placeholder = "";
  alt = "";
  src = "";
  draggable = true;
  title = "";
  hidden = false;
  tabIndex = 0;
  html = "";
  ownText = "";
  focused = false;
  scrollHeight = 0;
  clientHeight = 0;
  onerror: (() => void) | null = null;
  constructor(public tagName: string, public ownerDocument: unknown) {}
  get classList() {
    const parts = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (c: string) => { if (!parts().includes(c)) this.className = [...parts(), c].join(" "); },
      remove: (c: string) => { this.className = parts().filter((p) => p !== c).join(" "); },
      contains: (c: string) => parts().includes(c),
      toggle: (c: string, on: boolean) => {
        if (on) { if (!parts().includes(c)) this.className = [...parts(), c].join(" "); }
        else this.className = parts().filter((p) => p !== c).join(" ");
      },
    };
  }
  append(...n: FakeEl[]) { for (const c of n) this.appendChild(c); }
  appendChild(c: FakeEl) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  set textContent(t: string) { this.children = []; this.ownText = t; }
  get textContent(): string { return this.ownText + this.children.map((c) => c.textContent).join(""); }
  set innerHTML(h: string) { this.children = []; this.html = h; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  addEventListener(t: string, f: Listener) { (this.listeners[t] ??= []).push(f); }
  removeEventListener(t: string, f: Listener) { this.listeners[t] = (this.listeners[t] ?? []).filter((x) => x !== f); }
  fire(t: string, e: Record<string, unknown> = {}) {
    const ev = { target: this, preventDefault() {}, stopPropagation() {}, ...e };
    for (let n: FakeEl | null = this; n; n = n.parent) for (const f of n.listeners[t] ?? []) f(ev);
  }
  focus() { this.focused = true; }
  scrollIntoView() {}
  closest(sel: string): FakeEl | null {
    const cls = sel.replace(/^\./, "");
    for (let n: FakeEl | null = this; n; n = n.parent) if (n.classList.contains(cls)) return n;
    return null;
  }
  querySelector(sel: string): FakeEl | null {
    const cls = sel.replace(/^\./, "");
    for (const c of this.children) {
      if (c.classList.contains(cls)) return c;
      const d = c.querySelector(sel);
      if (d) return d;
    }
    return null;
  }
  all(cls: string): FakeEl[] {
    return this.children.flatMap((c) => [...(c.classList.contains(cls) ? [c] : []), ...c.all(cls)]);
  }
}
const doc = {
  createElement: (t: string) => new FakeEl(t.toUpperCase(), doc),
  createTextNode: (t: string) => { const n = new FakeEl("#text", doc); n.ownText = t; return n; },
};

const row = (o: Partial<LauncherRow>): LauncherRow => ({ kind: "app", path: "/Users/me/x", name: "x", ...o });
const HOME = row({ home: true, kind: "home", path: "", url: "/", name: "Fused Render" });
const BOTS = row({ home: true, kind: "bots", path: "", url: "/bots", name: "Fused Bot" });
const A = row({ name: "Alpha", path: "/Users/me/Fused/alpha", url: "/apps/Users/me/Fused/alpha" });
const B = row({ name: "Beta", path: "/Users/me/Fused/beta", url: "/apps/Users/me/Fused/beta" });

// A fetch whose replies the test lands, by query.
function fakeFetch() {
  const waiting: { text: string; url: string; land: (apps: LauncherRow[]) => void; reply: (body: object) => void }[] = [];
  const f = ((url: string) => {
    const text = decodeURIComponent(String(url).split("q=")[1]?.split("&")[0] ?? "");
    return new Promise((resolve) => {
      waiting.push({
        text,
        url: String(url),
        land: (apps) => resolve({ ok: true, json: async () => ({ apps, files: [] }) }),
        reply: (body) => resolve({ ok: true, json: async () => body }),
      });
    });
  }) as unknown as typeof fetch;
  return { f, waiting };
}
const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

function mount(over: Partial<LauncherViewHost> = {}) {
  const net = fakeFetch();
  const root = new FakeEl("DIV", doc);
  const picks: LauncherRow[] = [];
  let closed = 0;
  const view = mountLauncherView(root as unknown as HTMLElement, {
    onPick: (r) => picks.push(r),
    onClose: () => closed++,
    images: { home: "home.png", bots: "bots.png" },
    shortcut: new FakeEl("SPAN", doc) as unknown as HTMLElement,
    mac: true,
    fetch: net.f,
    ...over,
  });
  const input = view.input as unknown as FakeEl;
  const panel = view.panel as unknown as FakeEl;
  const rows = () => panel.all("lv-row");
  const key = (key: string, o: Record<string, unknown> = {}) =>
    input.fire("keydown", { key, code: "", altKey: false, ctrlKey: false, shiftKey: false, metaKey: false, isComposing: false, ...o });
  const type = (text: string) => {
    input.value = text;
    input.fire("input");
  };
  return { view, root, input, panel, rows, key, type, net, picks, closed: () => closed };
}

beforeEach(() => resetLauncherViewForTests());

describe("the launcher view", () => {
  test("draws the panel: the field as a combobox over the list, the foot with its shortcut slot", () => {
    const m = mount();
    expect(m.panel.className).toBe("lv-panel");
    expect(m.input.getAttribute("role")).toBe("combobox");
    const list = m.panel.querySelector(".lv-list")!;
    expect(m.input.getAttribute("aria-controls")).toBe(list.id);
    expect(m.panel.querySelector(".lv-shortcut")).not.toBeNull();
  });

  test("an opening with nothing kept: no rows, no empty-state copy, until the reply", async () => {
    const m = mount();
    m.view.shown();
    expect(m.rows().length).toBe(0);
    expect(m.panel.querySelector(".lv-empty")!.textContent).toBe("");
    m.key("Enter"); // typed ahead of the reply: queued, and fired when the reply lands
    expect(m.picks.length).toBe(0);
    m.net.waiting[0].land([A, B, HOME, BOTS]);
    await settle();
    expect(m.picks).toEqual([A]);
    m.picks.length = 0;
    expect(m.rows().map((r) => r.querySelector(".lv-name")!.textContent)).toEqual(["Alpha", "Beta", "Fused Render", "Fused Bot"]);
    expect(m.rows()[0].querySelector(".lv-hint")!.textContent).toBe("↩");
    expect(m.rows()[1].querySelector(".lv-hint")!.textContent).toBe("⌥2");
    expect(m.rows()[2].querySelector(".lv-hint")!.textContent).toBe("⌥0");
    expect(m.input.getAttribute("aria-activedescendant")).toBe(m.rows()[0].id);
    m.key("ArrowDown");
    expect(m.rows()[1].classList.contains("lv-sel")).toBe(true);
    expect(m.input.getAttribute("aria-activedescendant")).toBe(m.rows()[1].id);
    m.key("Enter");
    expect(m.picks).toEqual([B]);
  });

  test("a row opens only once it was answered for the text in the field", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A, HOME]);
    await settle();
    m.type("be");
    m.key("Enter");
    m.key("Digit1", { code: "Digit1", altKey: true });
    m.rows()[0].fire("click");
    expect(m.picks).toEqual([]);
    // +0 is always Home.
    m.key("0", { code: "Digit0", altKey: true });
    expect(m.picks).toEqual([HOME]);
    m.net.waiting[1].land([B]);
    await settle();
    expect(m.picks).toEqual([HOME]); // the Home pick cancelled the queued ↩: the late reply opens nothing more
    m.key("Enter");
    expect(m.picks).toEqual([HOME, B]);
  });

  test("palette: ↩ right after `:app ` queues and opens the top recent when the reply lands", async () => {
    const m = mount({ palette: true });
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type(":app ");
    m.key("Enter");
    expect(m.picks).toEqual([]);
    m.net.waiting[1].reply({ recents: { apps: [B, A], canvases: [], files: [], tasks: [] } });
    await settle();
    expect(m.picks).toEqual([B]);
  });

  test("palette: the foot's ':' hint opens the filter menu; Files brings the typed text back; Esc drops it", async () => {
    const m = mount({ palette: true });
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    const keysEl = m.panel.querySelector(".lv-keys")!;
    expect(keysEl.html).toContain('class="lv-hint-btn"');
    const clickHint = () => {
      const btn = new FakeEl("BUTTON", doc);
      btn.className = "lv-hint-btn";
      btn.parent = keysEl;
      btn.fire("click");
    };
    m.type("disk");
    clickHint();
    expect(m.input.value).toBe(":");
    expect(m.rows().map((r) => r.querySelector(".lv-name")!.textContent)).toContain("Files");
    m.key("ArrowDown");
    m.key("ArrowDown");
    m.key("Enter");
    expect(m.panel.all("lv-token")[0].textContent).toBe("Files");
    expect(m.input.value).toBe("disk");
    expect(m.net.waiting[m.net.waiting.length - 1].url).toContain("q=disk");
    // Esc in the menu drops the stash: a later menu choice leaves the field empty.
    m.type("");
    m.key("Backspace"); // the empty field takes the token off
    m.type("zz");
    clickHint();
    m.key("Escape");
    expect(m.input.value).toBe("");
    m.type(":");
    m.key("ArrowDown");
    m.key("ArrowDown");
    m.key("Enter");
    expect(m.input.value).toBe("");
  });

  test("a fast ↩ is queued and opens the first row when its reply lands", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type("be");
    m.key("Enter");
    expect(m.picks).toEqual([]);
    m.net.waiting[1].land([B, A]);
    await settle();
    expect(m.picks).toEqual([B]);
  });

  test("cancelQueued drops a typed-ahead ↩: the late reply opens nothing", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type("be");
    m.key("Enter");
    m.view.cancelQueued();
    m.net.waiting[1].land([B, A]);
    await settle();
    expect(m.picks).toEqual([]);
  });

  test("typing after a queued ↩ cancels it, whichever reply lands", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type("b");
    m.key("Enter");
    m.type("be");
    m.net.waiting[1].land([A]); // the older reply is dropped
    await settle();
    expect(m.picks).toEqual([]);
    m.net.waiting[2].land([B]); // the newer one lands without a pick
    await settle();
    expect(m.picks).toEqual([]);
    m.key("Enter");
    expect(m.picks).toEqual([B]);
  });

  test("the kept empty-query list shows at once on the next opening, and Esc clears then closes", async () => {
    const first = mount();
    first.view.shown();
    first.net.waiting[0].land([A, HOME]);
    await settle();
    first.view.destroy();
    const m = mount();
    m.view.shown();
    expect(m.rows().length).toBe(2);
    m.key("Enter");
    expect(m.picks).toEqual([A]);
    m.type("zz");
    m.key("Escape");
    expect(m.input.value).toBe("");
    expect(m.rows().length).toBe(2); // the kept list, back at once
    expect(m.closed()).toBe(0);
    m.key("Escape");
    expect(m.closed()).toBe(1);
  });

  test("the Bots row is left out where the host offers no Bots; a typed miss says so", async () => {
    let bots = false;
    const m = mount({ showBots: () => bots });
    m.view.shown();
    m.net.waiting[0].land([A, HOME, BOTS]);
    await settle();
    expect(m.rows().length).toBe(2);
    bots = true;
    m.view.refresh();
    expect(m.rows().length).toBe(3);
    m.type("nothing");
    m.net.waiting[1].land([]);
    await settle();
    expect(m.panel.querySelector(".lv-empty")!.textContent).toContain("No app, task, bot or file matches");
  });

  test("bots and tasks are drawn under their own heads; a task row wears its glyph", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([]);
    await settle();
    m.type("da");
    const bot = row({ kind: "bot", path: "b1", id: "b1", name: "Data bot", url: "/bots/b1" });
    const task = row({ kind: "task", path: "k1", id: "TASK-001", name: "Data task", status: "done", url: "/tasks?peek=k1" });
    m.net.waiting[1].land([A, bot, task]);
    await settle();
    expect(m.panel.all("lv-sect").map((h) => h.textContent)).toEqual(["Bots", "Tasks"]);
    expect(m.rows()[2].querySelector(".lv-glyph")).not.toBeNull();
    m.key("Enter");
    expect(m.picks).toEqual([A]);
    m.key("3", { code: "Digit3", altKey: true });
    expect(m.picks).toEqual([A, task]);
  });

  test("the row modifier is ⌥: words off a Mac", async () => {
    const m = mount({ mac: false });
    m.view.shown();
    m.net.waiting[0].land([A, B]);
    await settle();
    expect(m.rows()[1].querySelector(".lv-hint")!.textContent).toBe("Alt+2");
    m.key("2", { code: "Digit2", altKey: true });
    expect(m.picks).toEqual([B]);
  });

  test("the type chips: All and the six types; the Canvases and S3 chips follow the gate", () => {
    let canvases = true;
    const m = mount({ showCanvases: () => canvases });
    const chips = m.panel.all("lv-chip");
    expect(chips.map((c) => c.textContent)).toEqual(["All", "Apps", "Canvases", "Files", "Tasks", "Bots", "S3"]);
    expect(chips[0].getAttribute("aria-pressed")).toBe("true");
    expect(chips.every((c) => !c.hidden)).toBe(true);
    canvases = false;
    m.view.refresh();
    expect(chips.filter((c) => c.hidden).map((c) => c.textContent)).toEqual(["Canvases", "S3"]);
  });

  test("`:` lists the filters to pick: no request, Tasks in both hosts, Enter applies", async () => {
    for (const palette of [false, true]) {
      const m = mount({ palette });
      m.view.shown();
      m.net.waiting[0].land([A]);
      await settle();
      const before = m.net.waiting.length;
      m.type(":");
      expect(m.net.waiting.length).toBe(before);
      const names = () => m.rows().map((r) => r.querySelector(".lv-name")!.textContent);
      // Pages is Cmd+K's filter: the native panel's menu does not list it.
      expect(names()).toEqual(["Apps", "Canvases", "Files", "Tasks", "Bots", "S3", ...(palette ? ["Pages"] : [])]);
      expect(m.rows()[0].querySelector(".lv-sub")!.textContent).toBe(":app");
      expect(m.panel.all("lv-sect").length).toBe(0);
      expect(m.panel.querySelector(".lv-empty")!.textContent).toBe("");
      m.type(":fi");
      expect(m.net.waiting.length).toBe(before);
      expect(names()).toEqual(["Files"]);
      if (!palette) expect(m.panel.all("lv-chip")[3].classList.contains("lv-pending")).toBe(true);
      m.type(":");
      m.key("ArrowDown");
      m.key("ArrowDown");
      m.key("Enter");
      expect(m.input.value).toBe("");
      if (palette) {
        expect(m.panel.all("lv-token")[0].hidden).toBe(false);
        expect(m.panel.all("lv-token")[0].textContent).toBe("Files");
      } else expect(m.panel.all("lv-chip")[3].getAttribute("aria-pressed")).toBe("true");
      expect(m.picks.length).toBe(0);
    }
  });

  test("Tab in the `:` menu applies the highlighted filter like Enter; elsewhere it stays inert", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type(":f");
    m.key("Tab");
    expect(m.input.value).toBe("");
    expect(m.panel.all("lv-chip")[3].getAttribute("aria-pressed")).toBe("true");
    m.view.shown();
    m.type(":");
    m.key("ArrowDown");
    m.key("Tab");
    expect(m.input.value).toBe("");
    expect(m.panel.all("lv-chip")[2].getAttribute("aria-pressed")).toBe("true");
    const m2 = mount();
    m2.view.shown();
    m2.net.waiting[0].land([A]);
    await settle();
    m2.type("abc");
    let prevented = false;
    m2.key("Tab", { preventDefault() { prevented = true; } });
    expect(prevented).toBe(true);
    expect(m2.input.value).toBe("abc");
    expect(m2.panel.all("lv-chip").filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.textContent)).toEqual(["All"]);
  });

  test("leaving the `:` menu clears its rows at once, even if the reply never lands", async () => {
    const m = mount({ palette: true });
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type(":");
    expect(m.rows().length).toBe(7); // five types, S3 and Pages (Cmd+K)
    m.type("alpha");
    expect(m.rows().length).toBe(0);
    expect(m.panel.all("lv-row").some((r) => r.querySelector(".lv-sub")?.textContent === ":app")).toBe(false);
  });

  test("the `:` menu drops Canvases and S3 when the Canvases gate turns off under it", async () => {
    let canvases = true;
    const m = mount({ palette: true, showCanvases: () => canvases });
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type(":");
    expect(m.rows().length).toBe(7); // five types, S3 and Pages (Cmd+K)
    canvases = false;
    m.view.refresh();
    expect(m.rows().map((r) => r.querySelector(".lv-name")!.textContent)).toEqual(["Apps", "Files", "Tasks", "Bots", "Pages"]);
  });

  test("`:zzz` stays plain text and searches", async () => {
    const m = mount({ palette: true });
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type(":zzz");
    expect(m.net.waiting.some((w) => w.url.includes("q=%3Azzz"))).toBe(true);
  });

  test("a reply in flight for earlier text does not overwrite the menu", async () => {
    const m = mount({ palette: true });
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type("al");
    m.type(":");
    m.net.waiting[1].land([B]);
    await settle();
    expect(m.rows().map((r) => r.querySelector(".lv-name")!.textContent)).toEqual(["Apps", "Canvases", "Files", "Tasks", "Bots", "S3", "Pages"]);
  });

  test("palette: the empty line names no type; the plain host keeps its copy", async () => {
    for (const [palette, want] of [[true, "No matches for “zz”"], [false, "No app, task, bot or file matches “zz”"]] as const) {
      const m = mount({ palette });
      m.view.shown();
      m.net.waiting[0].land([A]);
      await settle();
      m.type("zz");
      m.net.waiting[1].reply({ apps: [], files: [] });
      await settle();
      expect(m.panel.querySelector(".lv-empty")!.textContent).toContain(want);
    }
  });

  test("Cmd+K offers the Tasks chip and `:task ` like the native host (D1664)", async () => {
    for (const palette of [true, false]) {
      const m = mount({ palette });
      if (!palette) expect(m.panel.all("lv-chip").map((c) => c.textContent)).toContain("Tasks");
      m.view.shown();
      m.net.waiting[0].land([A]);
      await settle();
      m.type(":task foo");
      expect(m.input.value).toBe("foo");
      expect(m.net.waiting[1].url).toContain("type=task");
    }
  });

  test("Cmd+K draws no chip row (the token in the field shows the filter); the plain host keeps it", () => {
    const p = mount({ palette: true });
    expect(p.panel.all("lv-filters").length).toBe(0);
    expect(p.panel.all("lv-chip").length).toBe(0);
    expect(p.panel.all("lv-token").length).toBe(1);
    expect(mount().panel.all("lv-filters").length).toBe(1);
  });

  test("canvases off: a typed `:canvas ` / `:s3 ` stays plain text, no filter", async () => {
    const m = mount({ showCanvases: () => false });
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type(":canvas foo");
    expect(m.input.value).toBe(":canvas foo");
    expect(m.panel.all("lv-chip").filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.textContent)).toEqual(["All"]);
    expect(m.net.waiting[1].url).not.toContain("type=");
    m.type(":s3");
    expect(m.panel.all("lv-chip").some((c) => c.classList.contains("lv-pending"))).toBe(false);
  });

  test("`:file ` becomes the filter: the field empties, the chip is on, and nothing is asked until text follows", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type(":fi");
    expect(m.panel.all("lv-chip")[3].classList.contains("lv-pending")).toBe(true);
    m.type(":file ");
    expect(m.input.value).toBe("");
    expect(m.panel.all("lv-chip")[3].getAttribute("aria-pressed")).toBe("true");
    expect(m.panel.all("lv-chip")[3].classList.contains("lv-pending")).toBe(false);
    expect(m.input.placeholder).toBe("Search files…");
    expect(m.net.waiting.length).toBe(1); // the opening's; neither ":fi" nor the filter alone asked anything
    expect(m.panel.querySelector(".lv-empty")!.textContent).toBe("Type to search files…");
    expect(m.rows().length).toBe(0);
    m.type("rep");
    expect(m.net.waiting[1].url).toContain("type=file");
    expect(m.net.waiting[1].text).toBe("rep");
  });

  test("the active filter shows as a token inside the field; clicking it clears the filter", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    const token = m.panel.all("lv-token")[0];
    expect(token.hidden).toBe(true);
    m.type(":file ");
    expect(token.hidden).toBe(false);
    expect(token.textContent).toBe("Files");
    expect(m.input.value).toBe("");
    token.fire("click");
    expect(token.hidden).toBe(true);
    expect(m.panel.all("lv-chip").filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.textContent)).toEqual(["All"]);
  });

  test("Esc clears the text, then closes; Backspace on the empty field takes the filter off, but not when held", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    m.type(":app ");
    m.type("al");
    m.key("Escape");
    expect(m.input.value).toBe("");
    expect(m.panel.all("lv-chip")[1].getAttribute("aria-pressed")).toBe("true"); // the filter stays
    m.key("Backspace", { repeat: true }); // a held key stops at the token
    expect(m.panel.all("lv-chip")[1].getAttribute("aria-pressed")).toBe("true");
    m.key("Backspace");
    expect(m.panel.all("lv-chip")[0].getAttribute("aria-pressed")).toBe("true");
    expect(m.closed()).toBe(0);
    m.type(":bot ");
    m.key("Escape"); // empty field, filter on: Esc closes (the filter is not a step)
    expect(m.closed()).toBe(1);
  });

  test("a chip click sets the filter, a second click clears it", () => {
    const m = mount();
    m.view.shown();
    const chips = m.panel.all("lv-chip");
    chips[3].fire("click");
    expect(chips[3].getAttribute("aria-pressed")).toBe("true");
    chips[3].fire("click");
    expect(chips[0].getAttribute("aria-pressed")).toBe("true");
  });

  test("a row is inert while the reply for the current text AND filter is pending", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    expect(m.rows().length).toBe(1);
    m.type(":app ");
    m.type("al");
    m.net.waiting[1].land([B]);
    await settle();
    m.key("Enter");
    expect(m.picks).toEqual([B]);
    m.key("Escape"); // the text goes, the filter stays
    m.key("Backspace");
    m.type("al");
    m.key("Enter"); // the filter-less "al" is not answered yet
    expect(m.picks).toEqual([B]);
  });

  test("the native look is unchanged without palette mode: heads, hints and ⌥digits", async () => {
    const m = mount();
    m.view.shown();
    m.net.waiting[0].land([A, B]);
    await settle();
    expect(m.panel.className).toBe("lv-panel");
    expect(m.net.waiting[0].url).not.toContain("view=palette");
    expect(m.rows()[1].querySelector(".lv-hint")!.textContent).toBe("⌥2");
    m.key("2", { code: "Digit2", altKey: true });
    expect(m.picks).toEqual([B]);
  });

  describe("palette mode", () => {
    const FILE = row({ kind: "file", name: "report.parquet", path: "/Users/me/data/report.parquet", size: 4300000, opened_at: Date.now() / 1000 - 7200 });
    const CANVAS = row({ kind: "canvas", name: "Sales", path: "c1", url: "/canvas/c1", env: "prod" });
    const RECENTS = { recents: { canvases: [CANVAS], files: [FILE], apps: [A] } };

    test("recents draw under their three heads, no hints, ages in the meta column, the panel wears lv-palette", async () => {
      const m = mount({ palette: true });
      expect(m.panel.className).toBe("lv-panel lv-palette");
      m.view.shown();
      expect(m.net.waiting[0].url).toContain("view=palette");
      m.net.waiting[0].reply(RECENTS);
      await settle();
      expect(m.panel.all("lv-sect").map((h) => h.textContent)).toEqual(["Canvases", "Files", "Apps"]);
      expect(m.rows().length).toBe(3);
      expect(m.panel.all("lv-hint").length).toBe(0);
      expect(m.rows()[0].querySelector(".lv-meta")!.textContent).toBe("prod");
      expect(m.rows()[1].querySelector(".lv-meta")!.textContent).toBe("2h");
      expect(m.panel.querySelector(".lv-keys")!.html).toContain("filter by type");
      m.key("1", { code: "Digit1", altKey: true });
      expect(m.picks).toEqual([]);
    });

    test("a chip with nothing typed asks for that type's recents: rows, no section head; no rows keeps the hint", async () => {
      const m = mount({ palette: true });
      m.view.shown();
      m.net.waiting[0].reply(RECENTS);
      await settle();
      m.type(":app ");
      expect(m.net.waiting.length).toBe(2);
      expect(m.net.waiting[1].url).toContain("type=app");
      expect(m.net.waiting[1].url).toContain("view=palette");
      expect(m.panel.querySelector(".lv-empty")!.textContent).toBe(""); // blank until the recents land
      m.net.waiting[1].reply({ recents: { apps: [A], canvases: [], files: [], tasks: [] } });
      await settle();
      expect(m.rows().length).toBe(1);
      expect(m.panel.all("lv-sect").length).toBe(0);
      m.key("Enter");
      expect(m.picks).toEqual([A]);
      // A type with nothing to list keeps the hint; the unfiltered list is not what it landed.
      m.key("Backspace");
      m.type(":task ");
      m.net.waiting[m.net.waiting.length - 1].reply({ recents: { apps: [], canvases: [], files: [], tasks: [] } });
      await settle();
      expect(m.rows().length).toBe(0);
      expect(m.panel.querySelector(".lv-empty")!.textContent).toBe("Type to search tasks…");
    });

    test("the Bots chip asks too (its rows come in `bots`); S3 and the native panel ask nothing", async () => {
      const m = mount({ palette: true });
      m.view.shown();
      m.net.waiting[0].reply(RECENTS);
      await settle();
      m.type(":bot ");
      expect(m.net.waiting[1].url).toContain("type=bot");
      const b = row({ kind: "bot", name: "Helper", path: "b1", url: "/bots/b1" });
      m.net.waiting[1].reply({ bots: [b] });
      await settle();
      expect(m.rows().length).toBe(1);
      m.key("Backspace");
      const n = m.net.waiting.length;
      m.type(":s3 ");
      expect(m.net.waiting.length).toBe(n);
      expect(m.panel.querySelector(".lv-empty")!.textContent).toBe("Type to search s3…");
    });

    test("a bot wears the one bot dot, never the apps' green running dot (D1687)", async () => {
      const m = mount({ palette: true });
      m.view.shown();
      m.net.waiting[0].reply(RECENTS);
      await settle();
      m.type(":bot ");
      const bots = [
        row({ kind: "bot", name: "Err", path: "b1", url: "/bots/b1", status: "error", running: true }),
        row({ kind: "bot", name: "Run", path: "b2", url: "/bots/b2", status: "running", running: true }),
        row({ kind: "bot", name: "Ask", path: "b3", url: "/bots/b3", status: "waiting" }),
        row({ kind: "bot", name: "Off", path: "b4", url: "/bots/b4", status: "idle" }),
        row({ kind: "bot", name: "Nap", path: "b5", url: "/bots/b5", status: "paused" }),
        row({ kind: "bot", name: "Key", path: "b6", url: "/bots/b6", status: "paused", needs_you: true }),
      ];
      m.net.waiting[1].reply({ bots });
      await settle();
      const rows = m.rows();
      // A paused bot wears no dot; one that handed you its browser (`needs_you`, D1639) is blocked.
      expect(rows.map((r) => r.querySelector(".bot-dot")?.getAttribute("data-bot-dot") ?? null)).toEqual(["blocked", "progress", "blocked", null, null, "blocked"]);
      expect(rows.every((r) => !r.querySelector(".lv-dot"))).toBe(true);
      expect(rows.map((r) => r.querySelector(".lv-sub")?.textContent ?? "")).toEqual(["error", "running", "waiting for you", "", "paused", "paused"]);
    });

    test("recent tasks draw under a Tasks head after Apps, with the task glyph and status", async () => {
      const m = mount({ palette: true });
      m.view.shown();
      const t = row({ kind: "task", path: "k1", id: "TASK-001", name: "Data task", status: "done", url: "/tasks?peek=k1" });
      m.net.waiting[0].reply({ recents: { apps: [A], tasks: [t] } });
      await settle();
      expect(m.panel.all("lv-sect").map((h) => h.textContent)).toEqual(["Apps", "Tasks"]);
      expect(m.rows().length).toBe(2);
      expect(m.rows()[1].querySelector(".lv-name")!.textContent).toBe("Data task");
      m.key("ArrowDown");
      m.key("Enter");
      expect(m.picks).toEqual([t]);
    });

    test("typed: one mixed list, the match marked in name and path, the type in the meta column", async () => {
      const m = mount({ palette: true });
      m.view.shown();
      m.net.waiting[0].reply(RECENTS);
      await settle();
      m.type("rep");
      m.net.waiting[1].reply({ mixed: [FILE, A] });
      await settle();
      expect(m.panel.all("lv-sect").length).toBe(0);
      const hits = m.rows()[0].all("lv-hl");
      expect(hits.map((h) => h.textContent)).toEqual(["rep"]);
      expect(m.rows()[0].querySelector(".lv-meta")!.textContent).toBe("File");
      expect(m.rows()[0].all("lv-sep").length).toBeGreaterThan(0);
      expect(m.rows()[1].querySelector(".lv-meta")!.textContent).toBe("App");
      m.key("Enter");
      expect(m.picks).toEqual([FILE]);
    });

    test(":file shows sizes and the cut-off count in the foot", async () => {
      const m = mount({ palette: true });
      m.view.shown();
      m.net.waiting[0].reply(RECENTS);
      await settle();
      m.type(":file ");
      m.type("rep");
      expect(m.net.waiting[2].url).toContain("type=file");
      m.net.waiting[2].reply({ files: [FILE], files_total: 57, files_more: false });
      await settle();
      expect(m.rows()[0].querySelector(".lv-meta")!.textContent).toBe("4.1 MB");
      expect(m.panel.querySelector(".lv-count")!.textContent).toBe("Top 1 of 57");
      expect(m.panel.querySelector(".lv-keys")!.html).toContain("clear filter");
    });
  });
});


describe("Cmd+K's Pages filter", () => {
  const PAGE = row({ kind: "page", name: "Preferences", path: "", url: "/preferences", subtitle: "/preferences" });
  const HOMEPAGE = row({ kind: "page", name: "Home", path: "", url: "/home", subtitle: "/home" });
  const token = (m: ReturnType<typeof mount>) => m.panel.all("lv-token")[0];
  async function opened(over: Partial<LauncherViewHost> = { palette: true }) {
    const m = mount(over);
    m.view.shown();
    m.net.waiting[0].land([A]);
    await settle();
    return m;
  }

  test("no tab strip under the field, in Cmd+K or the native panel (D1666)", async () => {
    const m = await opened();
    expect(m.panel.all("lv-tabs").length).toBe(0);
    expect(m.panel.all("lv-tab").length).toBe(0);
    expect(mount().panel.all("lv-tab").length).toBe(0);
  });

  test("`:pages ` shows the Pages token, asks type=page with no text and lists every page", async () => {
    const m = await opened();
    m.type(":pages ");
    expect(token(m).hidden).toBe(false);
    expect(token(m).textContent).toBe("Pages");
    const last = m.net.waiting[m.net.waiting.length - 1];
    expect(last.url).toContain("type=page");
    expect(last.url).toContain("view=palette");
    last.reply({ pages: [HOMEPAGE, PAGE] });
    await settle();
    expect(m.rows().map((r) => r.querySelector(".lv-name")!.textContent)).toEqual(["Home", "Preferences"]);
    expect(m.input.placeholder).toBe("Search pages…");
    m.key("ArrowDown");
    m.key("Enter");
    expect(m.picks).toEqual([PAGE]);
  });

  test("typing with the Pages filter on searches pages only", async () => {
    const m = await opened();
    m.type(":pages ");
    m.net.waiting[m.net.waiting.length - 1].reply({ pages: [HOMEPAGE, PAGE] });
    await settle();
    m.type("pref");
    const last = m.net.waiting[m.net.waiting.length - 1];
    expect(last.url).toContain("q=pref");
    expect(last.url).toContain("type=page");
    last.reply({ pages: [PAGE] });
    await settle();
    expect(m.rows().length).toBe(1);
    expect(m.rows()[0].querySelector(".lv-meta")!.textContent).toBe("");
    m.type("zzz");
    m.net.waiting[m.net.waiting.length - 1].reply({ pages: [] });
    await settle();
    expect(m.panel.querySelector(".lv-empty")!.textContent).toBe("No page matches “zzz”");
  });

  test("Tab with no filter menu open changes nothing; the `:` menu keeps Tab for itself", async () => {
    const m = await opened();
    m.key("Tab");
    expect(token(m).hidden).toBe(true);
    m.key("Tab", { shiftKey: true });
    expect(token(m).hidden).toBe(true);
    m.type(":");
    m.key("Tab"); // applies the highlighted filter (Apps), as before
    expect(token(m).textContent).toBe("Apps");
    m.key("Tab"); // a filter is on and no menu is open: inert
    expect(token(m).textContent).toBe("Apps");
  });

  test("`:pages ` and `:page ` pick the Pages filter; `:p` is a menu entry", async () => {
    for (const word of ["pages", "page"]) {
      const m = await opened();
      m.type(`:${word} fil`);
      expect(token(m).textContent).toBe("Pages");
      expect(m.input.value).toBe("fil");
      expect(m.net.waiting[m.net.waiting.length - 1].url).toContain("type=page");
    }
    const m = await opened();
    m.type(":p");
    expect(m.rows().map((r) => r.querySelector(".lv-name")!.textContent)).toEqual(["Pages"]);
  });

  test("Backspace on an empty field takes the Pages filter off (the filter's own keys)", async () => {
    const m = await opened();
    m.type(":pages ");
    m.key("Backspace");
    expect(token(m).hidden).toBe(true);
    expect(m.net.waiting[m.net.waiting.length - 1].url).not.toContain("type=");
  });

  test("a page in the mixed list wears the Page type, a glyph, and opens like any row", async () => {
    const m = await opened();
    m.type("pref");
    m.net.waiting[m.net.waiting.length - 1].reply({ mixed: [PAGE] });
    await settle();
    const r = m.rows()[0];
    expect(r.querySelector(".lv-meta")!.textContent).toBe("Page");
    expect(r.querySelector(".lv-glyph")).not.toBeNull();
    m.key("Enter");
    expect(m.picks).toEqual([PAGE]);
  });

  test("the native panel: `:page` is plain text, with no page filter", async () => {
    const m = await opened({});
    m.type(":pages foo");
    expect(m.input.value).toBe(":pages foo");
    expect(m.net.waiting[m.net.waiting.length - 1].url).not.toContain("type=");
    expect(m.panel.all("lv-chip").map((c) => c.textContent)).not.toContain("Pages");
  });

  test("Cmd+K takes no ⌥0 shell pick and draws no digit hints", async () => {
    const m = await opened();
    m.key("0", { code: "Digit0", altKey: true });
    expect(m.picks.length).toBe(0);
  });
});
