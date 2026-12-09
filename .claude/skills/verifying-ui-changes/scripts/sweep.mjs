#!/usr/bin/env node
// Screenshot one or more pages across widths x themes x engines, with the
// probes installed before the page's own scripts (so load-time flashes and
// layout shifts count), and print what the probes found.
//
//   npm install --prefix .claude/skills/verifying-ui-changes/scripts   # once
//   node .claude/skills/verifying-ui-changes/scripts/sweep.mjs \
//     --url http://127.0.0.1:PORT/tasks [--url …] \
//     [--widths 390,900,1440] [--themes light,dark] [--engines chromium,webkit] \
//     [--wait 2500] [--out <dir>]
//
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
const widths = list("widths", "390,900,1440").map(Number);
const themes = list("themes", "light,dark");
const engines = list("engines", "chromium,webkit");
const wait = Number(opt("wait", ["2500"])[0]);
const out = opt("out", [join(here, "out", new Date().toISOString().replace(/[:.]/g, "-"))])[0];
mkdirSync(out, { recursive: true });
const probes = readFileSync(join(here, "probes.js"), "utf8");

const launch = async (name) => {
  if (name === "webkit") return webkit.launch();
  try { return await chromium.launch({ channel: "chrome" }); } catch { return chromium.launch(); }
};
const slug = (u) => new URL(u).pathname.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "root";

const results = [];
for (const engine of engines) {
  let browser;
  try { browser = await launch(engine); } catch (e) {
    const hint = engine === "webkit" ? " (run: npx --prefix .claude/skills/verifying-ui-changes/scripts playwright-core install webkit)" : "";
    console.error(`skip ${engine}: ${String(e.message).split("\n")[0]}${hint}`);
    continue;
  }
  for (const theme of themes) {
    for (const width of widths) {
      // The app's theme pref defaults to "system", so colorScheme picks it.
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme });
      await ctx.addInitScript(probes);
      for (const url of urls) {
        const page = await ctx.newPage();
        const consoleErrors = [];
        page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300)); });
        page.on("pageerror", (e) => consoleErrors.push(String(e.message).slice(0, 300)));
        let status = null;
        try {
          status = (await page.goto(url, { waitUntil: "load", timeout: 30000 }))?.status() ?? null;
        } catch (e) {
          consoleErrors.push("navigation: " + String(e.message).split("\n")[0]);
        }
        await page.waitForTimeout(wait);
        const shot = join(out, `${slug(url)}-${engine}-${theme}-${width}.png`);
        await page.screenshot({ path: shot });
        const found = await page.evaluate(() =>
          window.__uiProbe ? { ...window.__uiProbe.report(), ...window.__uiProbe.covered() } : null);
        results.push({ url, engine, theme, width, status, screenshot: shot, consoleErrors, ...found });
        await page.close();
      }
      await ctx.close();
    }
  }
  await browser.close();
}

writeFileSync(join(out, "report.json"), JSON.stringify(results, null, 2));
// One line per run with anything worth a look; details are in report.json.
for (const r of results) {
  const notes = [];
  if (r.status && r.status >= 400) notes.push(`HTTP ${r.status}`);
  if (r.consoleErrors?.length) notes.push(`${r.consoleErrors.length} console errors`);
  if (typeof r.layoutShift === "object" && r.layoutShift.total > 0.05) notes.push(`layout shift ${r.layoutShift.total}`);
  if (r.flashes?.length) notes.push(`${r.flashes.length} flash candidates`);
  if (r.unpromptedFocus?.length) notes.push(`${r.unpromptedFocus.length} unprompted focus moves`);
  if (r.coveredControls?.length) notes.push(`${r.coveredControls.length} covered controls`);
  if (r.cutOffText?.some((c) => !c.ellipsis)) notes.push("text cut off without ellipsis");
  if (r.spillsOutOfBox?.length) notes.push(`${r.spillsOutOfBox.length} boxes spill text`);
  if (r.pageScrollsSideways) notes.push("page scrolls sideways");
  console.log(`${r.engine.padEnd(8)} ${r.theme.padEnd(5)} ${String(r.width).padStart(4)}  ${slug(r.url)}  ${notes.join("; ") || "ok"}`);
}
console.log(`\nscreenshots + report.json: ${out}`);
