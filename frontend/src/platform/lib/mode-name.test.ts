import { expect, test } from "bun:test";

import { modeTitle } from "./mode-name";

test("sentinel modes read as their shell names, not as underscore junk", () => {
  expect(modeTitle("_render")).toBe("Preview");
  expect(modeTitle("_listing")).toBe("Listing");
});

test("an ordinary registry key is capitalized", () => {
  expect(modeTitle("code")).toBe("Code");
  expect(modeTitle("tree")).toBe("Tree");
});

test("a multi-word key humanizes to sentence case, not Title_Case", () => {
  // The mode control now shows the NAME beside the icon, so `claude_split`
  // reaching the user verbatim is a visible defect.
  expect(modeTitle("claude_split")).toBe("Claude split");
  expect(modeTitle("log-studio")).toBe("Log studio");
});

test("keys with a conventional casing keep it", () => {
  expect(modeTitle("duckdb")).toBe("DuckDB");
  expect(modeTitle("geojson")).toBe("GeoJSON");
});


test("a canvas folder's live mode reads Canvas, its canvas.toml's view Preview", () => {
  expect(modeTitle("workbench")).toBe("Canvas");
  expect(modeTitle("canvas")).toBe("Preview");
});
