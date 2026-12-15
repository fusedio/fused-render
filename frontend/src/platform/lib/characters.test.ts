import { expect, test } from "bun:test";
import { canvasHref, knowsLine, learningLine, livesIn, residentCounts, residentStatusWord, snippet } from "./characters";

test("a resident's status reads in the bots' words, and idle says nothing", () => {
  expect(residentStatusWord("running")).toBe("running");
  expect(residentStatusWord("waiting")).toBe("waiting for you");
  expect(residentStatusWord("idle")).toBe("");
});

test("the card's line says what it knows of the canvas, or that it is new there", () => {
  expect(knowsLine({ memory_lines: 12 })).toBe("Knows 12 things about this canvas");
  expect(knowsLine({ memory_lines: 1 })).toBe("Knows 1 thing about this canvas");
  expect(knowsLine({ memory_lines: 0 })).toBe("New here: ask me about this canvas");
  expect(knowsLine(null)).toBe("New here: ask me about this canvas");
});

test("a learning run names the canvas it reads and how far along it is", () => {
  const run = { phase: "digest" as const, canvas: "nyc_taxi_trips", started: 0, done: 0, total: 3 };
  expect(learningLine(run)).toBe("Learning: reading nyc_taxi_trips (1 of 3)");
  // `done` counts canvases already read: the one being read is never past the last.
  expect(learningLine({ ...run, done: 3 })).toBe("Learning: reading nyc_taxi_trips (3 of 3)");
  expect(learningLine({ ...run, total: 0 })).toBe("Learning: reading nyc_taxi_trips");
  expect(learningLine({ ...run, canvas: "", total: 0 })).toBe("Learning");
  expect(learningLine({ ...run, phase: "distill" })).toBe("Distilling what holds across canvases");
});

test("a session row counts only what is there", () => {
  expect(residentCounts({ memory_lines: 5, waiting: 2, tasks_running: 1 })).toEqual(["knows 5 things", "2 waiting to learn", "1 task running"]);
  expect(residentCounts({ memory_lines: 1, waiting: 0, tasks_running: 2 })).toEqual(["knows 1 thing", "2 tasks running"]);
  expect(residentCounts({ memory_lines: 0, waiting: 0, tasks_running: 0 })).toEqual([]);
});

test("a reply becomes one plain line", () => {
  expect(snippet("**Noted.**\n\n1. Use `local` time")).toBe("Noted. 1. Use local time");
  // An underscore is a mark only at a word's edge: inside a word it is part of a name.
  expect(snippet("_Noted_ for air_quality_daily in __America/New_York__, _not_ UTC_")).toBe("Noted for air_quality_daily in America/New_York, not UTC");
  expect(snippet("`hourly_demand` reads tpep_pickup_datetime")).toBe("hourly_demand reads tpep_pickup_datetime");
  expect(snippet(null)).toBe("");
  expect(snippet("x".repeat(400))).toHaveLength(160);
});

test("where it lives, in words", () => {
  expect(livesIn(0)).toBe("Lives in no canvas yet");
  expect(livesIn(1)).toBe("Lives in 1 canvas");
  expect(livesIn(3)).toBe("Lives in 3 canvases");
});

test("a canvas's page is named by its environment and name, encoded", () => {
  expect(canvasHref({ env: "prod", name: "nyc_taxi_trips" })).toBe("/canvases/prod/nyc_taxi_trips");
  expect(canvasHref({ env: "my env", name: "a/b" })).toBe("/canvases/my%20env/a%2Fb");
});
