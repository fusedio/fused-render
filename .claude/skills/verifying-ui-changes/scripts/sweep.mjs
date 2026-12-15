#!/usr/bin/env node
// Screenshot one or more pages across widths x themes x engines, with the
// probes installed before the page's own scripts (so load-time flashes and
// layout shifts count), and print what the probes found.
//
//   npm install --prefix .claude/skills/verifying-ui-changes/scripts   # once
//   node .claude/skills/verifying-ui-changes/scripts/sweep.mjs \
//     --url http://127.0.0.1:PORT/tasks [--url …] \
//     [--widths 390,900,1100,1440] [--themes light,dark] [--engines chromium,webkit] \
//     [--wait 2500] [--out <dir>]
//
// Probes run in every frame (workspace tabs draw the route in an iframe);
// report.json lists their results frame by frame.
// chromium uses the installed Google Chrome (falls back to Playwright's own).
// webkit needs `npx --prefix … playwright-core install webkit` once; it is the
// engine the macOS app window runs, so WebKit-only bugs show up here.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const vals = [];
  args.forEach((a, i) => { if (a === `--${name}`) vals.push(args[i + 1]); });
  return vals.length ? vals : fallback;
};
const list = (name, fallback) => opt(name, [fallback])[0].split(",").filter(Boolean);

const urls = opt("url", []);
if (!urls.length) {
  console.error("usage: sweep.mjs --url http://127.0.0.1:PORT/<route> [--url …] [--widths …] [--themes …] [--engines …] [--wait ms] [--out dir]");
  process.exit(2);
}
const widths = list("widths", "390,900,1100,1440").map(Number);
const themes = list("themes", "light,dark");
const engines = list("engines", "chromium,webkit");
const wait = Number(opt("wait", ["2500"])[0]);
const out = opt("out", [join(here, "out", new Date().toISOString().replace(/[:.]/g, "-"))])[0];
mkdirSync(out, { recursive: true });
const probes = readFileSync(join(here, "probes.js"), "utf8");

const launch = async (engine) => {
  if (engine === "webkit") return webkit.launch();
  try { return await chromium.launch({ channel: "chrome" }); } catch { return chromium.launch(); }
};
// Readable name per requested URL; the index keeps two URLs that differ only
// in their query (/bots/tasks vs /bots/tasks?task=k1) from sharing a file.
const slug = (u) => {
  let path = u;
  try { const { pathname, search } = new URL(u); path = pathname + search; } catch { /* keep raw */ }
  return path.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "root";
};
const name = (i) => `${String(i + 1).padStart(2, "0")}-${slug(urls[i])}`.slice(0, 120);

// The app keeps Appearance in localStorage (frontend/src/platform/lib/theme.ts
// THEME_KEY) and a fresh profile defaults to Dark, ignoring the OS, so
// colorScheme alone cannot give a light pass. Seed the pref per context
// before any page script runs; contexts share nothing, so passes can't leak.
const THEME_KEY = "fused-render:theme";
const seedTheme = ({ key, theme }) => {
  try { localStorage.setItem(key, theme); } catch { /* opaque origin */ }
};

// Probe results from every frame: workspace tabs draw the route inside an
// iframe (iframe.ws-frame), and covered() only measures its own document.
const probeFrames = async (page) => {
  const frames = [];
  for (const frame of page.frames()) {
    const url = frame.url();
    if (frame.isDetached() || (frame !== page.mainFrame() && (!url || url === "about:blank"))) continue;
    const entry = { frame: frame === page.mainFrame() ? "main" : frame.name() || url, url };
    try {
      Object.assign(entry, await frame.evaluate(() =>
        window.__uiProbe ? { ...window.__uiProbe.report(), ...window.__uiProbe.covered() } : { probe: "not installed" }));
    } catch (e) {
      entry.probeError = String(e.message).split("\n")[0];
    }
    frames.push(entry);
  }
  return frames;
};

const results = [];
const save = () => writeFileSync(join(out, "report.json"), JSON.stringify(results, null, 2));
for (const engine of engines) {
  let browser;
  try { browser = await launch(engine); } catch (e) {
    const hint = engine === "webkit" ? " (run: npx --prefix .claude/skills/verifying-ui-changes/scripts playwright-core install webkit)" : "";
    console.error(`skip ${engine}: ${String(e.message).split("\n")[0]}${hint}`);
    continue;
  }
  try {
    for (const theme of themes) {
      for (const width of widths) {
        let ctx;
        try {
          ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme });
          await ctx.addInitScript(seedTheme, { key: THEME_KEY, theme });
          // On the context, so every frame of every page gets the probes.
          await ctx.addInitScript(probes);
        } catch (e) {
          for (const [i, url] of urls.entries()) results.push({ name: name(i), url, engine, theme, width, error: "context: " + String(e.message).split("\n")[0] });
          save();
          await ctx?.close().catch(() => {});
          continue;
        }
        for (const [i, url] of urls.entries()) {
          // One failed run keeps its error row and the sweep goes on.
          const row = { name: name(i), url, engine, theme, width, status: null, consoleErrors: [] };
          let page;
          try {
            page = await ctx.newPage();
            page.on("console", (m) => { if (m.type() === "error") row.consoleErrors.push(m.text().slice(0, 300)); });
            page.on("pageerror", (e) => row.consoleErrors.push(String(e.message).slice(0, 300)));
            try {
              row.status = (await page.goto(url, { waitUntil: "load", timeout: 30000 }))?.status() ?? null;
            } catch (e) {
              row.consoleErrors.push("navigation: " + String(e.message).split("\n")[0]);
            }
            await page.waitForTimeout(wait);
            const shot = join(out, `${name(i)}-${engine}-${theme}-${width}.png`);
            await page.screenshot({ path: shot });
            row.screenshot = shot;
            row.frames = await probeFrames(page);
          } catch (e) {
            row.error = String(e.message).split("\n")[0];
          } finally {
            await page?.close().catch(() => {});
          }
          results.push(row);
          save();
        }
        await ctx.close().catch(() => {});
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

save();
// One line per run with anything worth a look, frame by frame; details are
// in report.json.
const frameNotes = (f) => {
  const notes = [];
  if (f.probeError) notes.push(`INCOMPLETE: probe failed: ${f.probeError}`);
  if (f.probe === "not installed") notes.push("INCOMPLETE: probe not installed, nothing measured");
  if (typeof f.layoutShift === "object" && f.layoutShift.total > 0.05) notes.push(`layout shift ${f.layoutShift.total}`);
  if (f.flashes?.length) notes.push(`${f.flashes.length} flash candidates`);
  if (f.unpromptedFocus?.length) notes.push(`${f.unpromptedFocus.length} unprompted focus moves`);
  if (f.coveredControls?.length) notes.push(`${f.coveredControls.length} covered controls`);
  if (f.cutOffText?.some((c) => !c.ellipsis)) notes.push("text cut off without ellipsis");
  if (f.spillsOutOfBox?.length) notes.push(`${f.spillsOutOfBox.length} boxes spill text`);
  if (f.pageScrollsSideways) notes.push("page scrolls sideways");
  return notes;
};
for (const r of results) {
  const notes = [];
  if (r.error) notes.push(`FAILED: ${r.error}`);
  if (r.status && r.status >= 400) notes.push(`HTTP ${r.status}`);
  if (r.consoleErrors?.length) notes.push(`${r.consoleErrors.length} console errors`);
  for (const f of r.frames || []) {
    const fn = frameNotes(f);
    if (fn.length) notes.push(f.frame === "main" ? fn.join("; ") : `[frame ${f.frame}] ${fn.join("; ")}`);
  }
  console.log(`${r.engine.padEnd(8)} ${r.theme.padEnd(5)} ${String(r.width).padStart(4)}  ${r.name}  ${notes.join("; ") || "ok"}`);
}
console.log(`\nscreenshots + report.json: ${out}`);
