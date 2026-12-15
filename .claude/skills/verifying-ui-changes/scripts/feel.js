// feel.js: what a screenshot can't show about hover, open and switch: close/reopen flicker, jumps, slow frames.
// Use it for any change to a hover card, popover, window, menu or view switch. Pair it with probes.js.
//   1. Run this file in the page with your browser tool's run-JS call (re-run after every page load).
//   2. __feel.start('.claude-rail-peek-card, [role=dialog]')  // what to watch: the windows/popovers you changed
//   3. __feel.sweep('.claude-rail-chat', {dwell: 600})       // hover across items like a user; returns at once
//      dwell must outlast the open delay (rail: 500 ms from cold), or no card opens and nothing is tested.
//      Check the first card really opened (screenshot) before trusting a PASS.
//   4. Wait (items x dwell + 500 ms) outside the page, then do the real step you changed (click, switch).
//   5. __feel.report()  // -> {verdict, flickers, jumps, slowFrames, notes}
// Most run-JS calls don't await promises: never await inside the call; wait in the shell instead.
// sweep() sends pointer/mouse events, which run JS hover handlers but cannot turn on CSS :hover.
// For hover that is CSS only, move the real mouse over each item with your browser tool instead of sweep().
// Rules it checks (rules.md, Continuity and motion): moving between items keeps the window open and swaps
// content (no close then reopen), nothing jumps while hovering, no frame over 100 ms.
(() => {
  if (window.__feel) return 'feel: already loaded';
  const S = { swept: null, sel: null, on: false, frames: [], gaps: [], jumps: [], slow: [], removed: [], added: [], mo: null, last: null };
  const vis = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity > 0.05;
  };
  const snap = () => [...document.querySelectorAll(S.sel)].filter(vis).map((el) => ({ el, r: el.getBoundingClientRect() }));
  let wasOpen = false, closedAt = 0, lastT = 0, prev = new Map(), dragging = false;
  addEventListener('pointerdown', () => (dragging = true), true);
  addEventListener('pointerup', () => (dragging = false), true);
  const tick = (t) => {
    if (!S.on) return;
    if (lastT && t - lastT > 100) S.slow.push(Math.round(t - lastT));
    lastT = t;
    const now = snap(), open = now.length > 0;
    if (wasOpen && !open) closedAt = t;
    if (!wasOpen && open && closedAt && t - closedAt < 400) S.gaps.push(Math.round(t - closedAt)); // closed then reopened fast = flicker
    wasOpen = open;
    const cur = new Map();
    for (const { el, r } of now) {
      cur.set(el, r);
      const p = prev.get(el);
      if (p && !dragging) {
        const d = Math.max(Math.abs(r.left - p.left), Math.abs(r.top - p.top));
        const dh = Math.abs(r.height - p.height), dw = Math.abs(r.width - p.width);
        if (d > 4) S.jumps.push({ px: Math.round(d), what: desc(el) });
        else if ((dh > 24 || dw > 24) && !el.matches('.is-resizing, .is-resizing *')) S.jumps.push({ resize: Math.round(Math.max(dh, dw)), what: desc(el) });
      }
    }
    prev = cur;
    requestAnimationFrame(tick);
  };
  const desc = (el) => (el.getAttribute('aria-label') || el.className?.toString?.() || el.tagName).slice(0, 50);
  const fire = (el, type, C) => el.dispatchEvent(new C(type, { bubbles: true, cancelable: true, composed: true, pointerType: 'mouse', clientX: el.getBoundingClientRect().x + 4, clientY: el.getBoundingClientRect().y + 4 }));
  window.__feel = {
    start(sel) {
      S.sel = sel; S.on = true; S.swept = null; S.gaps = []; S.jumps = []; S.slow = []; S.removed = []; S.added = [];
      wasOpen = snap().length > 0; closedAt = 0; lastT = 0; prev = new Map();
      S.mo?.disconnect();
      S.mo = new MutationObserver((ms) => {
        // A move (same node removed and put back) is not a remount: judge each node by where it ends up.
        const now = performance.now(), hit = (n) => n.nodeType === 1 && (n.matches?.(sel) || n.querySelector?.(sel));
        const gone = new Set(), came = new Set();
        for (const m of ms) {
          for (const n of m.removedNodes) if (hit(n)) gone.add(n);
          for (const n of m.addedNodes) if (hit(n)) came.add(n);
        }
        for (const n of gone) if (!n.isConnected && !came.has(n)) S.removed.push(now);
        for (const n of came) if (n.isConnected && !gone.has(n)) S.added.push(now);
      });
      S.mo.observe(document.body, { childList: true, subtree: true });
      requestAnimationFrame(tick);
      return `feel: watching ${sel} (open now: ${wasOpen})`;
    },
    async sweep(itemSel, { dwell = 600, leave = true } = {}) {
      const items = [...document.querySelectorAll(itemSel)].filter(vis);
      S.swept = items.length;
      if (!items.length) return `feel: swept 0 items: ${itemSel} matched nothing visible (report() will say INCOMPLETE)`;
      let prevEl = null;
      for (const el of items) {
        if (prevEl) { fire(prevEl, 'pointerout', PointerEvent); fire(prevEl, 'pointerleave', PointerEvent); fire(prevEl, 'mouseout', MouseEvent); fire(prevEl, 'mouseleave', MouseEvent); }
        for (const [t, C] of [['pointerover', PointerEvent], ['pointerenter', PointerEvent], ['mouseover', MouseEvent], ['mouseenter', MouseEvent], ['pointermove', PointerEvent], ['mousemove', MouseEvent]]) fire(el, t, C);
        prevEl = el;
        await new Promise((r) => setTimeout(r, dwell));
      }
      if (leave && prevEl) { fire(prevEl, 'pointerleave', PointerEvent); fire(prevEl, 'mouseleave', MouseEvent); }
      return `feel: swept ${items.length} items (JS hover events only, not CSS :hover)`;
    },
    report() {
      S.on = false; S.mo?.disconnect();
      // remount = removed then re-added within 400 ms (window torn down instead of reused)
      const remounts = S.removed.filter((t) => S.added.some((a) => a >= t && a - t < 400)).length;
      const flickers = S.gaps.length + remounts;
      // any frame over 100 ms fails, as the header says
      const verdict = S.swept === 0 ? 'INCOMPLETE' : flickers || S.jumps.length || S.slow.length ? 'FAIL' : 'PASS';
      return JSON.stringify({ verdict, flickers: { closeReopen: S.gaps, remounts }, jumps: S.jumps.slice(0, 8), slowFrames: S.slow.slice(0, 8),
        notes: 'remount = element destroyed+recreated (should swap content in place); jump = moved >4px or resized >24px with no drag' });
    },
  };
  return 'feel: loaded';
})();
