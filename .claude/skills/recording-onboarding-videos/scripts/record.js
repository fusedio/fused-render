// Onboarding clip recorder for the TABS layout (workspace host): every page is
// a tab in an iframe, so the drawn cursor and the privacy scrubs run in EVERY
// frame (init scripts reach iframes), and actions target the active tab frame.
// ORIGIN=http://127.0.0.1:<port> OUT=<dir> node record.js compose,tasks,...
//   -> $OUT/raw-<name>/<video>.webm + $OUT/<name>-meta.json (+ start/end pngs)
// The canvas clip is NOT here: see canvas-frames.js.
const { chromium } = require('playwright-core');
const fs = require('fs');
const B = process.env.ORIGIN;
if (!B) throw new Error('set ORIGIN to the dev server, e.g. ORIGIN=http://127.0.0.1:2443');
const W = 1280, H = 801;
const OUT = (process.env.OUT || process.cwd() + '/out') + '/';
const { INIT } = require('./init');
const sleep = (p, ms) => p.waitForTimeout(ms);
const closeTour = async (p, f) => { for (let i = 0; i < 3; i++) for (const ctx of [p, f]) { const b = ctx.locator('.driver-popover-close-btn'); if (await b.count()) { await b.first().click().catch(() => {}); await sleep(p, 300); } } };
// The active tab's document.
const tab = async (p) => { for (const h of await p.$$('iframe.ws-frame')) { const bb = await h.boundingBox(); if (bb && bb.width > 0) return await h.contentFrame(); } return p.mainFrame(); };
const glide = async (p, loc, dx) => { const r = await loc.boundingBox(); const x = r.x + (dx ?? Math.min(r.width / 2, 120)), y = r.y + r.height / 2; await p.mouse.move(x, y, { steps: 28 }); await sleep(p, 250); return [x, y]; };
// One-way eased scroll of the tab's biggest scroller (or `sel`): it ends where
// it stops, so the clip holds its last frame.
const scroll = async (f, sel, dist, ms) => f.evaluate(({ sel, dist, ms }) => new Promise((res) => {
  const pick = () => { if (sel) { const e = document.querySelector(sel); if (e) return e; } let best = document.scrollingElement, max = 0; document.querySelectorAll('*').forEach((e) => { const d = e.scrollHeight - e.clientHeight; const o = getComputedStyle(e).overflowY; if (d > max && (o === 'auto' || o === 'scroll') && e.clientHeight > 300) { max = d; best = e; } }); return best; };
  const el = pick(), t0 = performance.now(), from = el.scrollTop;
  const step = (t) => { const k = Math.min(1, (t - t0) / ms); const e = k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2; el.scrollTop = from + dist * e; if (k < 1) requestAnimationFrame(step); else res(); };
  requestAnimationFrame(step);
}), { sel, dist, ms });
const open = async (p, path, wait) => { await p.goto(B + path); await sleep(p, wait); const f = await tab(p); await closeTour(p, f); return f; };
const CLIPS = {
  compose: async (p) => {
    const f = await open(p, '/apps', 5000);
    const ta = f.locator('textarea').first();
    await p.mouse.move(900, 560);
    return async () => {
      await sleep(p, 500);
      const [x, y] = await glide(p, ta, 140); await p.mouse.click(x, y); await sleep(p, 300);
      await ta.pressSequentially('A dashboard of the CSVs in my Downloads folder', { delay: 95 });
      await sleep(p, 2200);
    };
  },
  canvases: async (p) => {
    const f = await open(p, '/canvases?env=prod', 9000);
    await p.mouse.move(62, 760);
    return async () => { await sleep(p, 600); await scroll(f, null, +(process.env.DIST || 420), 5200); await sleep(p, 1600); };
  },
  tasks: async (p) => {
    const f = await open(p, '/tasks', 6000);
    await p.mouse.move(62, 760); await sleep(p, 1500);
    return async () => { await sleep(p, 600); await scroll(f, null, +(process.env.DIST || 360), 5200); await sleep(p, 1600); };
  },
  community: async (p) => {
    const f = await open(p, '/marketplace', 14000);
    await p.mouse.move(62, 760);
    return async () => { await sleep(p, 600); await scroll(f, null, +(process.env.DIST || 520), 5200); await sleep(p, 1600); };
  },
  play: async (p) => {
    await open(p, '/ai-models/playground', 6000);
    await p.mouse.move(1000, 700);
    return async () => { const pts = [[160, 230], [160, 275], [160, 320], [160, 390], [160, 440], [160, 490], [500, 580]]; for (const [x, y] of pts) { await p.mouse.move(x, y, { steps: 20 }); await sleep(p, 650); } await sleep(p, 600); };
  },
  search: async (p) => {
    const f = await open(p, '/home', 7000);
    const inp = f.locator('input[placeholder*="Search your files"]').first();
    await p.mouse.move(62, 760);
    return async () => {
      await sleep(p, 500);
      const [x, y] = await glide(p, inp); await p.mouse.click(x, y); await sleep(p, 350);
      await inp.pressSequentially(process.env.Q || 'parquet', { delay: 150 });
      await sleep(p, 1500);
      for (let i = 0; i < 4; i++) { await p.keyboard.press('ArrowDown'); await sleep(p, 430); }
      await sleep(p, 1400);
    };
  },
  s3: async (p) => {
    const f = await open(p, '/explorer/view/s3%3A', 7000);
    await p.mouse.move(900, 600);
    return async () => {
      await sleep(p, 900);
      // The s3:// page is a folder of buckets (D1669): a click on the bucket's row opens it.
      const row = f.locator('tr[data-bucket-row]').filter({ hasText: 'fused-asset' }).first();
      let [x, y] = await glide(p, row.getByText('fused-asset', { exact: false }).first(), 30); await p.mouse.click(x, y); await sleep(p, 1900);
      const F = process.env.FOLDER || 'census';
      const g = await tab(p);
      [x, y] = await glide(p, g.getByText(F, { exact: true }).first(), 20); await p.mouse.click(x, y); await sleep(p, 500);
      const g2 = await tab(p);
      if (!(g2.url().includes(F))) { await p.mouse.dblclick(x, y); console.log('dblclick'); }
      await sleep(p, 2600);
      console.log((await tab(p)).url());
    };
  },
};
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const b = await chromium.launch({ channel: 'chrome', headless: true });
  for (const name of process.argv[2].split(',')) {
    fs.rmSync(OUT + 'raw-' + name, { recursive: true, force: true });
    const c = await b.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, colorScheme: 'dark', recordVideo: { dir: OUT + 'raw-' + name, size: { width: W, height: H } } });
    await c.addInitScript(INIT);
    const p = await c.newPage(); const t0 = Date.now();
    const act = await CLIPS[name](p);
    await p.screenshot({ path: OUT + name + '-start.png' });
    const start = (Date.now() - t0) / 1000; await act(); const end = (Date.now() - t0) / 1000;
    await p.screenshot({ path: OUT + name + '-end.png' });
    await c.close();
    const file = fs.readdirSync(OUT + 'raw-' + name)[0];
    fs.writeFileSync(OUT + name + '-meta.json', JSON.stringify({ start, end, file }));
    console.log(name, start.toFixed(2), end.toFixed(2), file);
  }
  await b.close();
})();
