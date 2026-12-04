// Canvas clip, frame by frame: ctrl+wheel (a pinch) about a background point,
// one screenshot per step, so the zoom is smooth whatever the embed is doing.
// Afterwards the exact inverse zoom puts the saved viewport back (the clone's
// canvas.toml [canvas.viewport] syncs to the server: check it after).
// ORIGIN=... OUT=... [CANVAS=prod/<name>] [PX PY F N STEP LOAD] node canvas-frames.js
const { chromium } = require('playwright-core');
const fs = require('fs');
const PX = +(process.env.PX || 795), PY = +(process.env.PY || 300), F = +(process.env.F || 2.2), N = +(process.env.N || 64);
const B = process.env.ORIGIN;
if (!B) throw new Error('set ORIGIN to the dev server, e.g. ORIGIN=http://127.0.0.1:2443');
const OUT = (process.env.OUT || process.cwd() + '/out') + '/cv-frames/';
const CANVAS = process.env.CANVAS || 'prod/H3_LiDAR_Manhattan';
(async () => {
  fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
  const b = await chromium.launch({ channel: 'chrome', headless: true });
  const c = await b.newContext({ viewport: { width: 1280, height: 801 }, colorScheme: 'dark' });
  await c.addInitScript(require('./init').INIT);
  const p = await c.newPage();
  await p.goto(`${B}/canvases/${CANVAS}?focus=canvas`); await p.waitForTimeout(+(process.env.LOAD || 40000));
  const emb = p.frames().find((f) => f.url().includes('fused.io/workbench'));
  const zoomTxt = async () => emb.evaluate(() => { const e = [...document.querySelectorAll('*')].find((x) => x.children.length === 0 && /^\d+%$/.test((x.textContent || '').trim())); return e ? e.textContent.trim() : '?'; }).catch(() => 'err');
  await p.mouse.move(PX, PY); await p.waitForTimeout(800);
  console.log('start zoom', await zoomTxt());
  let i = 0; const shot = async () => p.screenshot({ path: OUT + String(i++).padStart(4, '0') + '.png' });
  await shot();
  const total = Math.log2(F) / 0.02; // d3-zoom: factor = 2^(0.02 * -deltaY) with ctrl
  const w = Array.from({ length: N }, (_, k) => Math.sin(Math.PI * (k + 0.5) / N)); const ws = w.reduce((a, x) => a + x, 0);
  await p.keyboard.down('Control');
  for (let k = 0; k < N; k++) { await p.mouse.wheel(0, -total * w[k] / ws); await p.waitForTimeout(+(process.env.STEP || 140)); await shot(); }
  await p.keyboard.up('Control');
  await p.waitForTimeout(1500); await shot();
  console.log('end zoom', await zoomTxt(), 'frames', i);
  // Put the saved view back: the same zoom, inverted, about the same point.
  await p.keyboard.down('Control');
  for (let k = 0; k < N; k++) { await p.mouse.wheel(0, total * w[k] / ws); await p.waitForTimeout(30); }
  await p.keyboard.up('Control');
  await p.waitForTimeout(4000);
  console.log('restored zoom', await zoomTxt());
  await b.close();
})();
