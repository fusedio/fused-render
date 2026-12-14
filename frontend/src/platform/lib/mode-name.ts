// Display name for a template-mode key. Split out of ModeSwitcher.tsx when the
// mode control grew a visible LABEL (the shared ModeMenu shows icon + name):
// while the name only ever reached a tooltip, a bare capitalize was good
// enough; on screen, `Claude_split` is a defect. Pure and dependency-free so
// it can be unit-tested (mode-name.test.ts) without a DOM.

// Modes the shell renders with no template folder (SPEC PT-12/D81) — their
// keys are internal sentinels and must never be shown as typed.
const SENTINEL_NAMES: Record<string, string> = {
  _render: "Preview",
  _listing: "Listing",
};

// Registry keys whose conventional casing a generic capitalize would destroy.
// Deliberately a short list of the ones that actually ship: an unknown key
// falls through to the humanizer rather than being guessed at.
const NICE_NAMES: Record<string, string> = {
  duckdb: "DuckDB",
  geojson: "GeoJSON",
  json: "JSON",
  csv: "CSV",
  html: "HTML",
  sql: "SQL",
  pdf: "PDF",
  mcp: "MCP",
  // The canvas node templates (SPEC §53.2): named for what the node IS. The
  // file's other modes sit beside them in the same menu ("Code", "Markdown"),
  // so the folder's `canvas_` prefix would say nothing a reader needs there.
  canvas_widget: "Widget",
  canvas_note: "Note",
  canvas_udf: "UDF",
  // A canvas, by what the user sees (owner, 2026-12-14). The keys stay, so
  // old URLs (`?_mode=canvas`) and remembered modes keep working: a canvas
  // folder's live mode (`workbench`, shell/CanvasFolder) is the canvas
  // itself, and its canvas.toml's template view (`canvas`) is a preview of
  // that canvas's layout.
  workbench: "Canvas",
  canvas: "Preview",
};

export function modeTitle(mode: string): string {
  const sentinel = SENTINEL_NAMES[mode];
  if (sentinel) return sentinel;
  const nice = NICE_NAMES[mode];
  if (nice) return nice;
  // Sentence case, not Title Case: "Claude split" reads as one view's name,
  // "Claude Split" reads as a product.
  const words = mode.split(/[_-]+/).filter(Boolean);
  if (words.length === 0) return mode;
  return [words[0].charAt(0).toUpperCase() + words[0].slice(1), ...words.slice(1)].join(" ");
}
