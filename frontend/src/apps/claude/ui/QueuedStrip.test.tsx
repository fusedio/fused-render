import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const { QueuedStrip } = await import("./QueuedStrip");

const render = (props: Partial<Parameters<typeof QueuedStrip>[0]>) =>
  renderToStaticMarkup(
    createElement(QueuedStrip, { lines: [], running: true, onSendNow: () => {}, onPull: () => {}, ...props }),
  );

describe("QueuedStrip", () => {
  test("renders nothing with no lines", () => {
    expect(render({})).toBe("");
  });
  test("every line is its own row; send now is on the first row only, while running", () => {
    // `onSendNow` takes no id: it sends the head of the queue.
    const out = render({ lines: [{ id: "a", text: "again", local: true }, { id: "b", text: "again", local: true }] });
    expect(out.match(/c-queue-row/g)).toHaveLength(2);
    expect(out.match(/<\/kbd> send now</g)).toHaveLength(1);
    expect(out.indexOf("</kbd> send now")).toBeLessThan(out.indexOf("c-queue-row", out.indexOf("c-queue-row") + 1));
    expect(out).not.toContain(">edit<");
  });
  test("the meta comes BEFORE the dashed bubble: Queued, send now, edit, then the words", () => {
    const out = render({ lines: [{ id: "a", text: "the words", pending: "queued" }] });
    const at = (needle: string) => out.indexOf(needle);
    const sendNow = "</kbd> send now";
    expect(at("Queued<")).toBeGreaterThan(-1);
    expect(at("Queued<")).toBeLessThan(at(sendNow));
    expect(at(sendNow)).toBeLessThan(at(">edit<"));
    expect(at(">edit<")).toBeLessThan(at("c-queue-text"));
    expect(out).toContain("c-queue-meta");
  });
  test("no send-now when nothing is running", () => {
    expect(render({ running: false, lines: [{ id: "a", text: "x", local: true }] })).not.toContain("</kbd> send now");
  });
  test("an outbox line can be pulled back; a held one says what it waits for", () => {
    const out = render({ lines: [{ id: "a", text: "x", pending: "queued" }, { id: "b", text: "y", pending: "held" }] });
    expect(out.match(/>edit</g)).toHaveLength(2);
    expect(out).toContain("queued until this turn is done");
  });
  test("a line still on its way to the run is listed with nothing to press", () => {
    // Not the page's to pull back, not yet the run's to be sent ahead of.
    const out = render({ lines: [{ id: "a", text: "on its way", pending: "sending" }] });
    expect(out).toContain("on its way");
    expect(out).not.toContain("</kbd> send now");
    expect(out).not.toContain(">edit<");
  });
  test("a compact tile lists the lines with no actions", () => {
    const out = render({ compact: true, lines: [{ id: "a", text: "x", pending: "queued" }] });
    expect(out).toContain("c-queue-compact");
    expect(out).toContain("c-queue-row");
    expect(out).not.toContain("</kbd> send now");
    expect(out).not.toContain(">edit<");
  });

  // THE ARRIVAL FLASH (styles/sched.css `.c-queue-row.is-arriving`): on a line
  // that joined while the strip was up, and on nothing else.
  const mountStrip = (lines: Parameters<typeof QueuedStrip>[0]["lines"], ready = true) => {
    let isReady = ready;
    const props = (next: typeof lines) => ({ lines: next, running: true, onSendNow: () => {}, onPull: () => {}, ready: isReady });
    let r!: ReactTestRenderer;
    act(() => {
      r = create(createElement(QueuedStrip, props(lines)));
    });
    const arriving = () =>
      r.root
        .findAll((n) => n.type === "li")
        .filter((n) => String(n.props.className).split(" ").includes("is-arriving"))
        .map((n) => String(n.findByProps({ className: "c-queue-text" }).props.children));
    return {
      tags: () => r.root.findAllByProps({ className: "c-queue-tag" }).map((n) => String(n.props.children)),
      arriving,
      set: (next: typeof lines, nowReady = isReady) => {
        isReady = nowReady;
        act(() => r.update(createElement(QueuedStrip, props(next))));
      },
      unmount: () => act(() => r.unmount()),
    };
  };
  test("a line that was already waiting when the strip mounted does not flash", () => {
    // A rail card opened on hover, a pane switched back to: the chat mounts
    // with its queue in it, and nothing just happened (Bugbot, PR #2347).
    const s = mountStrip([{ id: "a", text: "old", local: true }]);
    expect(s.arriving()).toEqual([]);
    expect(s.tags()).toEqual([]);
    s.set([{ id: "a", text: "old", local: true }]);
    expect(s.arriving()).toEqual([]);
    s.unmount();
  });
  test("a line that joins flashes, alone, whether the strip was empty or not", () => {
    const s = mountStrip([]);
    s.set([{ id: "a", text: "first", local: true }]);
    expect(s.arriving()).toEqual(["first"]);
    // …and says so in a word, for as long as the arrival lasts.
    expect(s.tags()).toEqual(["Queued"]);
    s.set([{ id: "a", text: "first", local: true }, { id: "b", text: "second", local: true }]);
    expect(s.arriving()).toEqual(["first", "second"]);
    // One leaving is not an arrival for the ones that stay.
    const t = mountStrip([{ id: "a", text: "old", local: true }, { id: "b", text: "older", local: true }]);
    t.set([{ id: "b", text: "older", local: true }]);
    expect(t.arriving()).toEqual([]);
    t.set([{ id: "b", text: "older", local: true }, { id: "c", text: "new", local: true }]);
    expect(t.arriving()).toEqual(["new"]);
    s.unmount();
    t.unmount();
  });
  test("lines a still-loading chat restores are the baseline, and the next one after it is an arrival", () => {
    // A cold reopen: the strip mounts empty before the history read returns,
    // and the restore then brings the lines that were waiting all along.
    const s = mountStrip([], false);
    s.set([{ id: "a", text: "was waiting", local: true }], false);
    expect(s.arriving()).toEqual([]);
    s.set([{ id: "a", text: "was waiting", local: true }], true);
    expect(s.arriving()).toEqual([]);
    s.set([{ id: "a", text: "was waiting", local: true }, { id: "b", text: "typed now", local: true }], true);
    expect(s.arriving()).toEqual(["typed now"]);
    s.unmount();
  });
  test("a line the strip stopped drawing for a while has not arrived when it is drawn again", () => {
    const s = mountStrip([{ id: "a", text: "continue", local: true }]);
    s.set([{ id: "h", text: "held twin", local: true }]);
    expect(s.arriving()).toEqual(["held twin"]);
    // The held twin is pulled back: the first line is drawn again. It never left.
    s.set([{ id: "a", text: "continue", local: true }]);
    expect(s.arriving()).toEqual([]);
    s.unmount();
  });
  test("a line only the run's inbox knows never arrives, whenever it shows up", () => {
    // Another tab's, a reload's, the first poll of a run this page attached to.
    const s = mountStrip([]);
    s.set([{ id: "inbox-1", text: "from elsewhere" }]);
    expect(s.arriving()).toEqual([]);
    expect(s.tags()).toEqual([]);
    s.unmount();
  });
  test("an id with a newline in it is one id", () => {
    // An inbox row with no id of its own is keyed by its words.
    const s = mountStrip([]);
    s.set([{ id: "first\nsecond", text: "two lines", local: true }]);
    expect(s.arriving()).toEqual(["two lines"]);
    s.unmount();
  });
});
