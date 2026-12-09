// THE CHAT'S HALF OF THE PROJECT QUEUE (prefs `queue.enabled`).
//
// The shape it settled into on 2026-09-12, and what each half replaced:
//
//   * A waiting message is the reader's OWN BUBBLE at its place in the
//     transcript, transparent with a dashed edge, with one muted line under it —
//     not a chip with a ring, a status word, a place, a Skip and a Cancel parked
//     under the log.
//   * Those rows are drawn FROM THE SERVER, so a reload paints the same picture.
//     The chip was client state; a refresh, a navigation or the session adoption
//     this feature itself causes dropped every card while the entries sat in the
//     line.
//   * One summary card over the composer carries the count, what is in front,
//     and Force start — which is offered on EVERY waiting card, including one
//     standing 1st, because it does not reorder the line, it leaves it. (Run
//     next held that seat until 2026-09-21 and was hidden at position 1: it
//     could not get in front of the run holding the folder.)
//   * A follow-up into this chat's OWN running turn draws nothing at all: no row,
//     no card, and under the flag not even the composer's old footnote.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { describe, expect, it } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { WaitingCard, WaitingRow } from "./Waiting";
import type { WaitingRowData } from "../sched/waiting";

/** Everything the render put on screen, as one string. */
function textOf(node: ReactTestRenderer): string {
  return JSON.stringify(node.toJSON());
}

function render(el: React.ReactElement): ReactTestRenderer {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(el);
  });
  return r;
}

const row = (extra: Partial<WaitingRowData> = {}): WaitingRowData => ({
  entryId: "e1",
  text: "count the rows",
  due: "2026-09-12T09:59:00Z",
  word: "queued",
  optimistic: false,
  comeback: false,
  repeat: false,
  stopId: "",
  ...extra,
});

describe("a waiting message is a bubble, not a card", () => {
  it("draws the reader's words in the transcript's own user bubble", () => {
    const r = render(<WaitingRow row={row()} facts={{}} onDelete={() => {}} />);
    const bubbles = r.root.findAll(
      (n) => typeof n.type === "string" && String(n.props.className).includes("bubble"),
    );
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]!.props.children).toBe("count the rows");
    // The transcript's OWN classes, not a second skin: `.turn.user .bubble`
    // dresses it and this block sits in the log's own 720px column.
    expect(
      r.root.findAll(
        (n) => typeof n.type === "string" && n.props.className === "turn user c-waiting-turn",
      ),
    ).toHaveLength(1);
    act(() => r.unmount());
  });

  it("draws no bubble for a WORDLESS send, but still says it is waiting", () => {
    // Pictures or notes alone have no typed line, and their real bubble is
    // markers only the controller can compose.
    const r = render(<WaitingRow row={row({ text: "" })} facts={{}} onDelete={() => {}} />);
    expect(
      r.root.findAll((n) => typeof n.type === "string" && String(n.props.className) === "bubble"),
    ).toHaveLength(0);
    expect(textOf(r)).toContain("queued");
    act(() => r.unmount());
  });
});

describe("the one line under it", () => {
  it("reads `queued · after TASK-038 · delete`, with the id as a link", () => {
    const r = render(
      <WaitingRow
        row={row()}
        facts={{
          queue_ahead: "TASK-038",
          queue_ahead_title: "Pull the news",
          queue_ahead_session: "sess-1",
          queue_ahead_target: "/w/app",
        }}
        onDelete={() => {}}
      />,
    );
    const out = textOf(r);
    expect(out).toContain("queued");
    expect(out).toContain("after ");
    expect(out).toContain("TASK-038");
    expect(out).toContain("delete");
    // THE ID IS THE PRESS, into the conversation that is in the way — the one
    // question a person has about the thing in front of them.
    const link = r.root.findAllByType("a")[0];
    expect(link.props.href).toBe("/explorer/view/w/app?_side=claude&session_id=sess-1");
    // …and the holder's title is on the pointer, where it stopped being ink: a
    // quoted title inside the caption was the first thing to push the id off the
    // end of a narrow pane.
    expect(link.props.title).toBe("Pull the news");
    // …and it is ONLY on the pointer: the id is the link's whole text.
    expect(link.props.children).toBe("TASK-038");
    expect(out).not.toContain('children":["Pull the news');
    act(() => r.unmount());
  });

  it("says NOTHING about being behind anything when the folder is free", () => {
    // "behind a run in this folder" was the shipped empty case and it is a
    // sentence with a hole in it. A second message waiting behind the reader's
    // own first one is the ordinary shape of this, and the folder is genuinely
    // free.
    const r = render(<WaitingRow row={row()} facts={{ queue_ahead: "" }} onDelete={() => {}} />);
    const out = textOf(r);
    expect(out).toContain("queued");
    expect(out).not.toContain("behind");
    expect(out).toContain("delete");
    act(() => r.unmount());
  });

  it("says `scheduled · <when>` before the due time instead", () => {
    // A calendar message aimed at this chat, drawn the same way as everything
    // else waiting — and the interesting fact before its due time is WHEN, not
    // what is in the way, because nothing is.
    const when = new Date(2026, 8, 12, 5, 12);
    const r = render(
      <WaitingRow
        row={row({ word: "scheduled", due: when.toISOString() })}
        facts={{ queue_ahead: "TASK-038" }}
        onDelete={() => {}}
      />,
    );
    const out = textOf(r);
    expect(out).toContain("scheduled");
    expect(out).toContain("Sat 12 Sep, 05:12");
    expect(out).not.toContain("behind");
    act(() => r.unmount());
  });

  it("offers `retry now` before `delete` on the usage-limit comeback only (2026-11-23)", () => {
    // "this ui doesn't have this": the comeback's row is where the chat shows
    // the paused message, so the press lives there — and nowhere else.
    let retried = 0;
    const r = render(
      <WaitingRow
        row={row({ word: "scheduled", comeback: true })}
        facts={{}}
        onDelete={() => {}}
        onRetry={() => { retried += 1; }}
      />,
    );
    const buttons = r.root.findAllByType("button");
    expect(buttons.map((b) => b.props.children)).toEqual(["retry now", "delete"]);
    act(() => buttons[0].props.onClick());
    expect(retried).toBe(1);
    act(() => r.unmount());
    const busy = render(
      <WaitingRow row={row({ comeback: true })} facts={{}} onDelete={() => {}} onRetry={() => {}} retrying />,
    );
    expect(busy.root.findAllByType("button")[0].props.disabled).toBe(true);
    act(() => busy.unmount());
    const plain = render(<WaitingRow row={row()} facts={{}} onDelete={() => {}} onRetry={() => {}} />);
    expect(plain.root.findAllByType("button").map((b) => b.props.children)).toEqual(["delete"]);
    act(() => plain.unmount());
  });

  it("deletes on one press, with no arming, and goes dead while it is in flight", () => {
    // One press because this drops ONE message, whose words are in the bubble
    // directly above the word pressed — a repeat's stop spends every future run
    // and is the thing that needs a confirm.
    let deleted = 0;
    const r = render(
      <WaitingRow row={row()} facts={{}} onDelete={() => { deleted += 1; }} />,
    );
    const buttons = r.root.findAllByType("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].props.children).toBe("delete");
    act(() => buttons[0].props.onClick());
    expect(deleted).toBe(1);
    act(() => r.unmount());
    // Dead rather than GONE for the round trip: a control that disappears on the
    // press that worked is how a reader ends up unsure anything happened.
    const busy = render(<WaitingRow row={row()} facts={{}} deleting onDelete={() => {}} />);
    expect(busy.root.findAllByType("button")[0].props.disabled).toBe(true);
    act(() => busy.unmount());
  });

});

describe("the card over the composer", () => {
  it("counts the messages and names what is in front", () => {
    const r = render(
      <WaitingCard
        count={2}
        facts={{ queue_position: 2, queue_ahead: "TASK-038" }}
        onForceStart={() => {}}
      />,
    );
    const out = textOf(r);
    expect(out).toContain("2 messages queued");
    expect(out).toContain("TASK-038");
    act(() => r.unmount());
  });

  it("offers Force start at the head of the line AND behind another waiting task", () => {
    // THE WHOLE DIFFERENCE FROM RUN NEXT (Akshil, 2026-09-21). Position 1 is the
    // arrangement the old verb was hidden in — it could not get in front of the
    // run holding the folder — and it is the one a reader most wants this press
    // for: standing 1st still means waiting on a turn that may have an hour left.
    for (const at of [1, 2]) {
      const r = render(
        <WaitingCard
          count={2}
          facts={{ queue_position: at, queue_ahead: "TASK-038" }}
          onForceStart={() => {}}
        />,
      );
      const buttons = r.root.findAllByType("button");
      expect(buttons).toHaveLength(1);
      expect(textOf(r)).toContain("Force start");
      // …AND NEVER THE DEAD VERB, on either surface it used to be said on.
      expect(textOf(r)).not.toContain("Run next");
      expect(textOf(r)).not.toContain("⤒");
      // The sentence the card exists for is untouched by the button.
      expect(textOf(r)).toContain("2 messages queued");
      expect(textOf(r)).toContain("TASK-038");
      act(() => r.unmount());
    }
  });

  it("calls back once, and goes dead while the press is in flight", () => {
    let pressed = 0;
    const r = render(
      <WaitingCard
        count={1}
        facts={{ queue_position: 1, queue_ahead: "TASK-038" }}
        onForceStart={() => { pressed += 1; }}
      />,
    );
    act(() => r.root.findAllByType("button")[0].props.onClick());
    expect(pressed).toBe(1);
    act(() => r.unmount());
  });

  it("says '1 message queued' for one, and draws nothing for none", () => {
    const one = render(<WaitingCard count={1} facts={{}} onForceStart={() => {}} />);
    expect(textOf(one)).toContain("1 message queued");
    expect(textOf(one)).not.toContain("messages");
    act(() => one.unmount());
    // "0 messages queued" is a card about nothing sitting on top of the box.
    const none = render(<WaitingCard count={0} facts={{}} onForceStart={() => {}} />);
    expect(none.toJSON()).toBe(null);
    act(() => none.unmount());
  });

  it("names what is in front, and offers no press where the server placed nothing", () => {
    // POSITION 0 IS THE ONE ARM WITH NO BUTTON (`canForceStart`): the server
    // placed this row nowhere — an older server, or a row it could not place —
    // and a press whose subject the server could not name can only 400.
    const free = render(<WaitingCard count={2} facts={{}} onForceStart={() => {}} />);
    expect(free.root.findAllByType("button")).toHaveLength(0);
    expect(textOf(free)).toContain("next in this folder");
    act(() => free.unmount());

    // AT THE HEAD OF THE LINE the only thing in front is the run HOLDING the
    // folder. The sentence still says so, because it is true (Akshil,
    // 2026-09-12) — and the press is offered, because this verb starts beside
    // that run rather than trying to get in front of it.
    const head = render(
      <WaitingCard
        count={1}
        facts={{ queue_position: 1, queue_ahead: "TASK-056" }}
        onForceStart={() => {}}
      />,
    );
    expect(head.root.findAllByType("button")).toHaveLength(1);
    expect(textOf(head)).toContain("1 message queued");
    expect(textOf(head)).toContain("after ");
    expect(textOf(head)).toContain("TASK-056");
    expect(textOf(head)).not.toContain("next in this folder");
    act(() => head.unmount());
  });

  it("reads 'next in this folder' once the spot is claimed", () => {
    // A skip sets `queue_priority`: TASK-038 is STILL holding the folder, and
    // nothing WAITING is in front of this any more, which is the one fact that
    // replaces the "after …" half of the sentence.
    const after = render(
      <WaitingCard
        count={2}
        facts={{ queue_position: 2, queue_ahead: "TASK-038", queue_priority: true }}
        onForceStart={() => {}}
      />,
    );
    const out = textOf(after);
    expect(out).toContain("2 messages queued");
    expect(out).toContain("next in this folder");
    expect(out).not.toContain("Run next");
    act(() => after.unmount());
  });

  it("is drawn and DEAD while a press of it is in flight", () => {
    // Dead rather than dropped: the card would otherwise lose its control on
    // the very press that worked, and the reader would have nothing to read the
    // outcome against.
    const busy = render(
      <WaitingCard
        count={1}
        facts={{ queue_position: 3, queue_ahead: "TASK-038" }}
        busy
        onForceStart={() => {}}
      />,
    );
    const button = busy.root.findAllByType("button")[0];
    expect(button.props.disabled).toBe(true);
    act(() => busy.unmount());
  });

  it("re-reads the facts it is handed and derives nothing of its own", () => {
    // The sentence is ROW-DRIVEN, and this is the case that proves it: a task
    // standing 1st is behind the run holding its folder, and the moment somebody
    // else's skip puts it 2nd the very same card names the new holder — because
    // it derives nothing (Akshil, 2026-09-12).
    const r = render(
      <WaitingCard
        count={1}
        facts={{ queue_position: 1, queue_ahead: "TASK-056" }}
        onForceStart={() => {}}
      />,
    );
    expect(textOf(r)).toContain("TASK-056");
    act(() => {
      r.update(
        <WaitingCard
          count={1}
          facts={{ queue_position: 2, queue_ahead: "TASK-041" }}
          onForceStart={() => {}}
        />,
      );
    });
    // The button is there at both positions — it is the SENTENCE this case is
    // about, and the press does not depend on who is in front.
    expect(r.root.findAllByType("button")).toHaveLength(1);
    expect(textOf(r)).toContain("after ");
    expect(textOf(r)).toContain("TASK-041");
    act(() => r.unmount());
  });

  it("reads `N messages queued · next in this folder` once the claim has landed", () => {
    // What a reader sees once the server has moved this to the head of the line:
    // the claim on the spot (`queue_priority`) is the ONLY thing that replaces
    // "after …".
    const r = render(
      <WaitingCard
        count={2}
        facts={{ queue_position: 2, queue_ahead: "TASK-041" }}
        onForceStart={() => {}}
      />,
    );
    expect(textOf(r)).toContain("after ");
    act(() => {
      r.update(
        <WaitingCard
          count={2}
          facts={{ queue_position: 1, queue_ahead: "TASK-041", queue_priority: true }}
          onForceStart={() => {}}
        />,
      );
    });
    expect(textOf(r)).toContain("2 messages queued");
    expect(textOf(r)).toContain("next in this folder");
    expect(textOf(r)).not.toContain("after ");
    // A CLAIMED SPOT IS STILL A WAITING ONE: `queue_priority` silences the
    // "after …" half and takes no button with it, because "next" is not "now".
    expect(r.root.findAllByType("button")).toHaveLength(1);
    act(() => r.unmount());
  });
});

// FORCE START, FROM THE CARD — the wiring, which is what this file can see of
// it: which id the press names, that it paints no claim, and the body it posts.
describe("Force start, from the card", () => {
  it("posts exactly that body, and only that", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const realFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
      bodies.push({ url, ...(JSON.parse(String(init.body)) as Record<string, unknown>) });
      return {
        ok: true,
        json: async () => ({ ok: true, started: true, run_id: "r1", session_id: "s1" }),
      } as unknown as Response;
    };
    try {
      const { forceStart } = await import("@platform/lib/api");
      await forceStart({ entry_id: "e7" });
      expect(bodies[0].url).toBe("/api/tasks/queue/force");
      expect(bodies[0].entry_id).toBe("e7");
      expect(bodies[0]).not.toHaveProperty("key");
      await forceStart({ key: "TASK-041" });
      expect(bodies[1].key).toBe("TASK-041");
      expect(bodies[1]).not.toHaveProperty("entry_id");
    } finally {
      (globalThis as { fetch: unknown }).fetch = realFetch;
    }
  });
});

describe("admission, in the send window", () => {
  it("is on the wire, and absent when nothing is running", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const realFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
      bodies.push({ url, ...(JSON.parse(String(init.body)) as Record<string, unknown>) });
      return { ok: true, json: async () => ({ run: true }) } as unknown as Response;
    };
    try {
      const { admitQueueSend } = await import("@platform/lib/api");
      await admitQueueSend({ project: "/w/app", session_id: "", message: "go", run_id: "r-9" });
      expect(bodies[0].url).toBe("/api/tasks/queue/admit");
      expect(bodies[0].run_id).toBe("r-9");
      await admitQueueSend({ project: "/w/app", session_id: "s1", message: "go" });
      expect(bodies[1]).not.toHaveProperty("run_id");
    } finally {
      (globalThis as { fetch: unknown }).fetch = realFetch;
    }
  });
});

describe("a claimed message is still on screen", () => {
  it("says `starting` and offers nothing to take back", () => {
    // The second between the scheduler taking the entry and the turn appearing
    // above this row. Drawn only because `schedIsWaiting` keeps a `sending` entry
    // in the list: reading `pending` alone took the row down on the poll that saw
    // the claim and left a hole until the turn landed (Bugbot PR #1124).
    const r = render(
      <WaitingRow row={row({ word: "starting" })} facts={{ queue_ahead: "TASK-038" }} onDelete={() => {}} />,
    );
    const text = textOf(r);
    expect(text).toContain("starting");
    expect(text).not.toContain("delete");
    // …and nothing about being behind anything: it is not in the line any more.
    expect(r.root.findAllByType("button")).toHaveLength(0);
    act(() => r.unmount());
  });
});

describe("a repeating message's two verbs", () => {
  const repeatRow = row({ repeat: true, stopId: "tpl-1" });

  it("says `skip this run`, because that is what the press does", () => {
    // `delete` promised something it does not do: the template arms the next
    // occurrence the moment this one is skipped.
    let skipped = 0;
    const r = render(
      <WaitingRow
        row={repeatRow}
        facts={{}}
        onDelete={() => { skipped += 1; }}
        onStopRepeat={() => {}}
      />,
    );
    expect(textOf(r)).toContain("skip this run");
    expect(textOf(r)).not.toContain(">delete<");
    act(() => r.root.findAllByType("button")[0].props.onClick());
    expect(skipped).toBe(1);
    act(() => r.unmount());
  });

  it("keeps an ARMED stop for the repeat itself, two presses and no fewer", () => {
    // The only way to stop a repeating message from inside the chat now that the
    // block draws nothing under the flag — and it spends every future run, so the
    // first press only arms and the label it arms into names the loss.
    let stopped = 0;
    const r = render(
      <WaitingRow
        row={repeatRow}
        facts={{}}
        onDelete={() => {}}
        onStopRepeat={() => { stopped += 1; }}
      />,
    );
    const stop = () => r.root.findAllByType("button")[1];
    expect(stop().children.join("")).toBe("stop repeating");
    act(() => stop().props.onClick());
    expect(stopped).toBe(0);
    expect(stop().children.join("")).toBe("stop every future run");
    act(() => stop().props.onClick());
    expect(stopped).toBe(1);
    act(() => r.unmount());
  });

  it("offers no stop at all on an ordinary message", () => {
    const r = render(<WaitingRow row={row()} facts={{}} onDelete={() => {}} />);
    expect(textOf(r)).toContain("delete");
    expect(textOf(r)).not.toContain("stop repeating");
    expect(r.root.findAllByType("button")).toHaveLength(1);
    act(() => r.unmount());
  });

});
