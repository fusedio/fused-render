// Finish-into-Home checker: measures the Home step's Finish morph against the
// real Home it lands on, frame by frame. ORIGIN=... [W H FAKE V=1] node check-finish.js
// Read: 'landed preview' must equal 'real home' (the box), no long tasks.
// NOTHING IS WRITTEN TO THE SERVER: every non-GET
// /api request is fulfilled in the page (onboarding writes answered from a fake
// snapshot, the layout PUT echoed back on later GETs). FAKE=local|workbench
// rewrites the track in every onboarding payload (incl. /api/config).
// Env: FAKE W H ROW REDUCED=1 ESC_AT=ms CLOSE_AT=ms BACK=1 NAME
const { chromium } = require('playwright-core');
const fs = require('fs');
const B = process.env.ORIGIN;
if (!B) throw new Error('set ORIGIN to the dev server, e.g. ORIGIN=http://127.0.0.1:2443');
const FAKE = process.env.FAKE || 'workbench';
const W = +(process.env.W || 1440), H = +(process.env.H || 900);
const NAME = process.env.NAME || `${FAKE}-${W}`;
const OUT = (process.env.OUT || process.cwd() + '/out') + '/fin/';
const sampler = () => {
  window.__trace = []; window.__long = [];
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true }); } catch {}
  const r = (e) => { if (!e) return null; const q = e.getBoundingClientRect(); return [q.x, q.y, q.width, q.height].map((v) => Math.round(v * 10) / 10); };
  const hd = () => { const f = document.querySelector('iframe.ws-frame'); try { return f ? f.contentDocument : document; } catch { return document; } };
  const tick = () => {
    if (window.__on) {
      const cover = document.querySelector('.ob-handoff');
      const cf = cover && cover.querySelector('.ob-home-live-frame');
      const live = cf || document.querySelector('.onboarding .ob-home-live-frame');
      const col = document.querySelector('.onboarding .ob-column');
      window.__trace.push({ t: performance.now(), path: location.pathname, cover: cover ? getComputedStyle(cover).visibility + '@' + (+getComputedStyle(cover).opacity).toFixed(2) : '-',
        frame: r(live), coverFrame: r(cf), col: col ? (+getComputedStyle(col).opacity).toFixed(2) : '-', real: r(document.querySelector('iframe.ws-frame') || document.querySelector('#content > .files-home')), frameOp: (() => { const f = document.querySelector('iframe.ws-frame'); return f ? (+getComputedStyle(f).opacity).toFixed(2) : '-'; })(), busy: hd()?.querySelectorAll('.files-home [aria-busy="true"], .files-home .skel-bar').length ?? -1, grid: !!hd()?.querySelector('.files-home .hw-stage-main') });
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};
(async () => {
  const b = await chromium.launch({ channel: 'chrome', headless: true });
  const ctx = await b.newContext({
    viewport: { width: W, height: H }, colorScheme: process.env.LIGHT ? 'light' : 'dark',
    reducedMotion: process.env.REDUCED ? 'reduce' : 'no-preference',
    recordVideo: { dir: OUT + 'vid-' + NAME, size: { width: W, height: H } },
  });
  await ctx.addInitScript(sampler);
  const p = await ctx.newPage();
  const vid0 = Date.now();
  const errs = [];
  p.on('pageerror', (e) => errs.push('pageerror ' + String(e).slice(0, 200)));
  p.on('console', (m) => { if (m.type() === 'error') errs.push('console ' + m.text().slice(0, 200)); });
  const real = async (path) => (await ctx.request.get(B + path)).json();
  let layout = null;
  const writes = [];
  const fakeTrack = (j) => {
    if (j && j.stages) {
      j.track = FAKE;
      j.stages.about = { ...(j.stages.about || {}), status: 'complete', meta: { ...((j.stages.about || {}).meta || {}), track: FAKE }, updated_at: 1 };
    }
    return j;
  };
  if (!process.env.REAL) await p.route('**/api/**', async (route) => {
    const rq = route.request(); const u = new URL(rq.url()); const path = u.pathname;
    if (rq.method() !== 'GET') {
      writes.push(rq.method() + ' ' + path);
      if (path === '/api/home/layout') {
        if (process.env.PUT_HANG) return; // never answered
        if (process.env.PUT_FAIL) return route.fulfill({ status: 500, json: { detail: 'stub failure' } });
        layout = rq.postDataJSON(); return route.fulfill({ json: { ok: true } });
      }
      if (path.startsWith('/api/onboarding')) {
        const snap = fakeTrack(await real('/api/onboarding'));
        if (path.endsWith('/complete')) snap.completed_at = Date.now() / 1000;
        if (path.endsWith('/dismiss')) snap.dismissed_at = Date.now() / 1000;
        return route.fulfill({ json: snap });
      }
      return route.fulfill({ json: {} });
    }
    if (path === '/api/home/layout' && layout) return route.fulfill({ json: { exists: true, layout } });
    if (path === '/api/home/layout' && process.env.FIRST) return route.fulfill({ json: { exists: false, layout: null } });
    if (path === '/api/onboarding' || path === '/api/config') {
      let res; try { res = await route.fetch(); } catch { return route.abort().catch(() => {}); }
      const j = await res.json();
      if (path === '/api/config') fakeTrack(j.onboarding); else fakeTrack(j);
      return route.fulfill({ response: res, json: j });
    }
    return route.continue();
  });

  if (process.env.BACK) {
    await p.goto(B + '/home'); await p.waitForTimeout(3000);
    await p.evaluate(() => { history.pushState(null, '', '/onboarding?step=home'); window.dispatchEvent(new Event('fused:navigate')); });
  } else {
    if (process.env.WALK) {
      await p.goto(B + '/onboarding?step=agent'); await p.waitForTimeout(6000);
      for (const n of (process.env.WALK).split(',')) { await p.getByRole('button', { name: new RegExp('^' + n + ', step') }).click(); await p.waitForTimeout(1500); }
      console.log('walked to', p.url(), 'history.length', await p.evaluate(() => history.length), 'state', JSON.stringify(await p.evaluate(() => history.state)));
    } else await p.goto(B + '/onboarding?step=home');
  }
  await p.waitForTimeout(5000);
  if (process.env.ROW) { await p.getByText(process.env.ROW, { exact: true }).first().click(); await p.waitForTimeout(1200); }
  const rows = await p.evaluate(() => [...document.querySelectorAll('.onboarding [role=radio]')].map((x) => (x.innerText.split('\n')[0]) + (x.getAttribute('aria-checked') === 'true' ? '*' : '')).join(', '));
  const keys = await p.evaluate(() => document.querySelector('[data-ob-keys]')?.innerText.replace(/\s+/g, ' '));
  const close = await p.evaluate(() => { const c = [...document.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === 'Close setup'); const q = c && c.getBoundingClientRect(); return q ? [q.x + q.width / 2, q.y + q.height / 2] : null; });
  const segs = await p.evaluate(() => [...document.querySelectorAll('.onboarding ol button')].map((x) => x.getAttribute('title')).join(' > '));
  console.log(NAME, '| segments:', segs, '| rows:', rows, '| keys:', keys);
  await p.screenshot({ path: OUT + NAME + '-before.png' });
  const finish = p.getByRole('button', { name: 'Finish', exact: true });
  await p.evaluate(() => { window.__on = true; });
  const t0 = await p.evaluate(() => performance.now());
  if (process.env.SLOW) await p.route('**/api/**', async (route) => { if (route.request().method() === 'GET') await new Promise((r) => setTimeout(r, +process.env.SLOW)); return route.fallback(); });
  await finish.click();
  await p.waitForTimeout(4500);
  await p.evaluate(() => { window.__on = false; });
  await p.screenshot({ path: OUT + NAME + '-after2.png' });
  const trace = await p.evaluate(() => window.__trace);
  let prev = '';
  for (const f of trace) { const sig = `${f.path} cover=${f.cover} col=${f.col} frame=${JSON.stringify(f.frame)} cf=${JSON.stringify(f.coverFrame)} real=${JSON.stringify(f.real)} fop=${f.frameOp} grid=${f.grid}`; if (sig !== prev && process.env.V) console.log(String(Math.round(f.t - t0)).padStart(6) + ' ' + sig); prev = sig; }
  const moving = trace.filter((f, i) => i > 0 && JSON.stringify(f.frame) !== JSON.stringify(trace[i - 1].frame) && f.frame && trace[i-1].frame);
  if (moving.length) { const m0 = moving[0].t, m1 = moving[moving.length - 1].t; const during = trace.filter((f) => f.t >= m0 - 20 && f.t <= m1 + 20); const d = during.slice(1).map((f, i) => f.t - during[i].t); console.log('MOVE', Math.round(m0 - t0), '->', Math.round(m1 - t0), 'ms | frames', during.length, '| frame dt max', Math.max(...d).toFixed(1), 'avg', (d.reduce((a, b) => a + b, 0) / d.length).toFixed(1), '| dt>20ms:', d.filter((x) => x > 20).length); }
  const lastCF = [...trace].reverse().find((f) => f.coverFrame); const lastReal = [...trace].reverse().find((f) => f.real);
  console.log('landed preview', JSON.stringify(lastCF && lastCF.coverFrame), 'real home', JSON.stringify(lastReal && lastReal.real));
  const cov = trace.filter((f) => f.cover !== '-'); console.log('press->cover gone', Math.round(cov[cov.length - 1].t - t0), 'ms; cover visible from', Math.round((trace.find((f) => f.cover.startsWith('visible')) || {t: t0}).t - t0));
  const longs = await p.evaluate((t) => window.__long.filter((x) => x[0] >= t), t0);
  const gone = cov[cov.length - 1]; const after = trace.filter((f) => f.t >= gone.t); console.log('at lift: grid', gone.grid, 'busy', gone.busy, '| busy cleared', Math.round(((after.find((f) => f.grid && f.busy === 0) || {t: NaN}).t) - t0));
  console.log('long tasks:', JSON.stringify(longs.map(([s, d]) => [Math.round(s - t0), d])));
  console.log('final', p.url(), 'cover left?', await p.evaluate(() => !!document.querySelector('.ob-handoff')), 'writes', JSON.stringify(writes), 'errors', JSON.stringify(errs.slice(0, 5)));
  await ctx.close(); await b.close();
})();
