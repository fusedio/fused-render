import { afterEach, expect, test } from "bun:test";
import { isDiskPath, knowsLine, livesSomewhere, parsePatterns, patternsText, placeCounts, placesApi, PlaceApiError, snippet } from "./expert-places";

const realFetch = globalThis.fetch;
afterEach(() => { (globalThis as { fetch: unknown }).fetch = realFetch; });
function answer(body: unknown, status = 200): { calls: { url: string; init?: RequestInit }[] } {
  const calls: { url: string; init?: RequestInit }[] = [];
  (globalThis as { fetch: unknown }).fetch = (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Promise.resolve(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
  };
  return { calls };
}

test("the Lives in field is one pattern per line: trimmed, blanks and repeats dropped", () => {
  expect(parsePatterns("  ~/work/*  \n\nhas:canvas.toml\r\nre:.*/reports/\\d{4}\nhas:canvas.toml\n")).toEqual(["~/work/*", "has:canvas.toml", "re:.*/reports/\\d{4}"]);
  expect(parsePatterns("")).toEqual([]);
  expect(parsePatterns(" \n \n")).toEqual([]);
  // …and it reads back as it was written.
  expect(patternsText(["~/work/*", "has:canvas.toml"])).toBe("~/work/*\nhas:canvas.toml");
  expect(patternsText(undefined)).toBe("");
  expect(parsePatterns(patternsText(["a", "b"]))).toEqual(["a", "b"]);
});

test("the card's line says what it knows of the folder, or that it is new there", () => {
  expect(knowsLine({ facts: 12 })).toBe("Knows 12 things about this folder");
  expect(knowsLine({ facts: 1 })).toBe("Knows 1 thing about this folder");
  expect(knowsLine({ facts: 0 })).toBe("New here");
  expect(knowsLine(null)).toBe("New here");
});

test("a folder row counts only what is there", () => {
  expect(placeCounts({ facts: 5, waiting: 2, tasks_running: 1 })).toEqual(["knows 5 things", "2 waiting to learn", "1 task running"]);
  expect(placeCounts({ facts: 1, waiting: 0, tasks_running: 2 })).toEqual(["knows 1 thing", "2 tasks running"]);
  expect(placeCounts({ facts: 0, waiting: 0, tasks_running: 0 })).toEqual([]);
});

test("a reply becomes one plain line", () => {
  expect(snippet("**Noted.**\n\n1. Use `local` time")).toBe("Noted. 1. Use local time");
  // An underscore is a mark only at a word's edge: inside a word it is part of a name.
  expect(snippet("_Noted_ for air_quality_daily in __America/New_York__, _not_ UTC_")).toBe("Noted for air_quality_daily in America/New_York, not UTC");
  expect(snippet("Fixed totals() in [report.py](/w/sales/report.py) and [the CSV](/w/sal")).toBe("Fixed totals() in report.py and the CSV");
  expect(snippet(null)).toBe("");
  expect(snippet("x".repeat(400))).toHaveLength(160);
});

test("an expert with no pattern and no folder lives nowhere", () => {
  expect(livesSomewhere({})).toBe(false);
  expect(livesSomewhere({ places: [], place_count: 0 })).toBe(false);
  expect(livesSomewhere({ places: ["has:canvas.toml"] })).toBe(true);
  // A pattern taken away: the folders it moved into are still listed, so they can be removed.
  expect(livesSomewhere({ places: [], place_count: 2 })).toBe(true);
});

test("only a path on disk is asked about", () => {
  expect(isDiskPath("/Users/me/work")).toBe(true);
  expect(isDiskPath("C:\\work")).toBe(true);
  expect(isDiskPath("C:/work")).toBe(true);
  expect(isDiskPath("https://example.com/a")).toBe(false);
  expect(isDiskPath("")).toBe(false);
  expect(isDiskPath(null)).toBe(false);
});

test("the calls spell the contract's routes, and a write carries the guard header", async () => {
  const place = { id: "ab12cd34", expert: "canvas" };
  let f = answer({ experts: [{ id: "canvas", place: null }] });
  expect(await placesApi.here("/w/my canvas")).toEqual([{ id: "canvas", place: null }] as never);
  expect(f.calls[0].url).toBe("/api/experts/here?path=%2Fw%2Fmy%20canvas");
  expect(f.calls[0].init?.method).toBe("GET");

  f = answer({ place });
  expect(await placesApi.ensure("canvas", "/w/c")).toEqual(place as never);
  expect(f.calls[0].url).toBe("/api/experts/canvas/places");
  expect(f.calls[0].init?.method).toBe("POST");
  expect(f.calls[0].init?.body).toBe(JSON.stringify({ path: "/w/c" }));
  expect((f.calls[0].init?.headers as Record<string, string>)["X-Fused"]).toBe("1");

  f = answer({ places: [place] });
  expect(await placesApi.list("canvas")).toEqual([place] as never);
  expect(f.calls[0].url).toBe("/api/experts/canvas/places");

  f = answer({ waiting: [{ kind: "task", title: "Fix pins", at: 3 }] });
  expect(await placesApi.waiting("canvas", "ab12cd34")).toEqual([{ kind: "task", title: "Fix pins", at: 3 }]);
  expect(f.calls[0].url).toBe("/api/experts/canvas/places/ab12cd34/waiting");

  f = answer({ started: false });
  expect(await placesApi.learn("canvas", "ab12cd34")).toEqual({ started: false });
  expect(f.calls[0].url).toBe("/api/experts/canvas/places/ab12cd34/learn");
  expect(f.calls[0].init?.method).toBe("POST");

  f = answer({ ok: true });
  await placesApi.remove("canvas", "ab12cd34");
  expect(f.calls[0].url).toBe("/api/experts/canvas/places/ab12cd34");
  expect(f.calls[0].init?.method).toBe("DELETE");
});

test("a memory save sends the text the edit started from, and answers what is on disk now", async () => {
  let f = answer({ text: "- merged\n" });
  expect(await placesApi.saveMemory("canvas", "ab12cd34", "- mine\n", "- was\n")).toEqual({ text: "- merged\n" });
  expect(f.calls[0].url).toBe("/api/experts/canvas/places/ab12cd34/memory");
  expect(f.calls[0].init?.method).toBe("PUT");
  expect(f.calls[0].init?.body).toBe(JSON.stringify({ text: "- mine\n", base: "- was\n" }));
  // A server that answers without the text: what was sent stands.
  f = answer({ ok: true });
  expect(await placesApi.saveMemory("canvas", "ab12cd34", "- mine\n")).toEqual({ text: "- mine\n" });
  expect(f.calls[0].init?.body).toBe(JSON.stringify({ text: "- mine\n" }));
});

test("a refusal carries the server's sentence; a server without the route reads as nobody living here", async () => {
  answer({ error: "Canvas does not live in that folder." }, 400);
  const e = await placesApi.ensure("canvas", "/tmp").then(() => null, (x) => x);
  expect(e).toBeInstanceOf(PlaceApiError);
  expect((e as PlaceApiError).message).toBe("Canvas does not live in that folder.");
  expect((e as PlaceApiError).status).toBe(400);
  answer({ detail: "It is working there." }, 409);
  expect(await placesApi.remove("canvas", "x").then(() => "", (x: Error) => x.message)).toBe("It is working there.");
  answer("<html>Not Found</html>", 404);
  expect(await placesApi.here("/w").then(() => "", (x: Error) => x.message)).toBe("HTTP 404");
  // An older server answers `/api/experts/here` as an expert that is not there, or as something else entirely.
  answer({ id: "here" });
  expect(await placesApi.here("/w")).toEqual([]);
});
