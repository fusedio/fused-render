// The live listening view's pure half (D1786): the time, the "not hearing the
// others" line, the folded view's last words, and the store's keying.
import { describe, expect, test } from "bun:test";
import { captionsLine, clearListenLive, detailsLine, elapsedText, lastLine, notHearingLine, QUIET_OTHERS_S, setListenLive, type ListenLive } from "./listen-live";

const pic = (over: Partial<ListenLive> = {}): ListenLive => ({
  others: 0, you: 0, heardOthers: false, heardYou: false, youMuted: false, youOn: true, sources: 1, since: 1000, lines: [],
  captions: "none", diag: { streams: 1, arriving: null, captured: false, way: "clone", voices: 0 }, speaking: null, ...over,
});

describe("listen live view", () => {
  test("elapsed time reads like a clock", () => {
    expect(elapsedText(1000, 1000_000)).toBe("0:00");
    expect(elapsedText(1000, (1000 + 723) * 1000)).toBe("12:03");
    expect(elapsedText(1000, (1000 + 3723) * 1000)).toBe("1:02:03");
    expect(elapsedText(1000, 900_000)).toBe("0:00");
  });

  test("not hearing the others: only after 20 s of listening with nothing from them", () => {
    const later = (1000 + QUIET_OTHERS_S + 1) * 1000;
    expect(notHearingLine(pic(), true, (1000 + 5) * 1000)).toBeNull();
    expect(notHearingLine(pic(), true, later)).toContain("Check the call");
    expect(notHearingLine(pic({ sources: 0 }), true, later)).toContain("reload the call page");
    expect(notHearingLine(pic({ heardOthers: true }), true, later)).toBeNull();
    expect(notHearingLine(pic(), false, later)).toBeNull();
    expect(notHearingLine(null, true, later)).toBeNull();
  });

  test("the call's captions: turn them on when off, no warning while they stand in (D1787)", () => {
    const later = (1000 + QUIET_OTHERS_S + 1) * 1000;
    expect(notHearingLine(pic({ captions: "off" }), true, later)).toContain("Turn on captions");
    expect(notHearingLine(pic({ captions: "used" }), true, later)).toBeNull();
    expect(captionsLine(pic({ captions: "used" }), true)).toBe("Using the call’s captions");
    expect(captionsLine(pic({ captions: "used", heardOthers: true }), true)).toBeNull();
    expect(captionsLine(pic({ captions: "on" }), true)).toBeNull();
  });

  test("details say the capture's facts in plain words (D1787)", () => {
    expect(detailsLine(pic({ captions: "off", diag: { streams: 4, arriving: true, captured: false, way: "clone", voices: 0 } })))
      .toBe("4 voice streams found · sound arriving: yes · captured: no · captions: off");
    expect(detailsLine(pic({ diag: { streams: 0, arriving: null, captured: false, way: "", voices: 0 } }))).toBe("0 voice streams found");
    expect(detailsLine(pic({ diag: { streams: 1, arriving: null, captured: true, way: "clone", voices: 0 } }))).toBe("1 voice stream found · sound arriving: unknown · captured: yes");
    // Voices this call can name (D1798): a count, never more.
    expect(detailsLine(pic({ diag: { streams: 1, arriving: true, captured: true, way: "out", voices: 3 } }))).toBe(
      "1 voice stream found · sound arriving: yes · captured: yes · voices known: 3",
    );
  });

  test("the folded view shows the newest words, final or not", () => {
    expect(lastLine(pic())).toBeNull();
    expect(lastLine(pic({ lines: [{ who: "Others", text: "a", final: true }, { who: "You", text: "b", final: false }] }))?.text).toBe("b");
  });

  test("the store takes and drops a view's picture", () => {
    setListenLive("w9", pic());
    clearListenLive("w9");
    clearListenLive("w9");
  });
});

describe("the ended call's line (D1792)", () => {
  test("words per state", async () => {
    const { callNotesLine } = await import("./listen-live");
    expect(callNotesLine("summarising")).toBe("Writing notes…");
    expect(callNotesLine("saved")).toBe("Notes saved");
    expect(callNotesLine("pending")).toBe("Summary pending");
    expect(callNotesLine("short")).toBe("Too short to summarise");
    expect(callNotesLine("off")).toBe("Not summarised");
  });
});
