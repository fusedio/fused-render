// UI probes: things a screenshot cannot show. Works in any browser tool that
// can run JavaScript in the page (Playwright MCP browser_evaluate, Chrome
// DevTools MCP evaluate_script, agent-browser eval, Claude in Chrome, a
// Playwright addInitScript, or the devtools console).
//
//   1. Run this whole file in the page. Safe to run again: it only resets.
//   2. Do the action you are checking, then wait about a second.
//   3. Run `__uiProbe.report()` for flashes, layout shifts, focus moves and
//      errors since step 1, and `__uiProbe.covered()` for controls hidden
//      under something else and text that is cut off or spills out.
//
// Everything it returns is a candidate, not a verdict: a spinner that comes
// and goes is supposed to. Look at each one near your change and decide.
(() => {
  if (window.__uiProbe) {
    window.__uiProbe.reset();
    return "ui-probe: reset";
  }

  const MAX = 40; // entries kept per list
  const FLASH_MS = 400; // shorter than this on screen = a flash
  const INPUT_MS = 600; // focus moving this long after the last input = nobody asked
  let state;
  let lastInput = -1e9;
  // Flash bookkeeping (see the watcher below); reset() clears it too, so
  // nothing from before a reset can count against the next window.
  let addedAt = new WeakMap();
  const removedByName = new Map();
  const reset = () => {
    state = { shifts: [], shiftTotal: 0, flashes: [], focus: [], errors: [], since: performance.now() };
    lastInput = -1e9;
    addedAt = new WeakMap();
    removedByName.clear();
  };
  reset();
  const push = (list, entry) => {
    if (list.length < MAX) list.push(entry);
  };
  const t = (ms) => Math.round(ms - state.since);

  // A short readable name for an element: tag#id.class "text".
  const label = (el) => {
    if (!el || el.nodeType !== 1) return "";
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    if (cls) s += "." + cls;
    const name = el.getAttribute("aria-label") || el.getAttribute("title") || (el.textContent || "").trim();
    if (name) s += ' "' + name.replace(/\s+/g, " ").slice(0, 40) + '"';
    return s;
  };
  const hasSize = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };

  for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) {
    addEventListener(ev, () => { lastInput = performance.now(); }, true);
  }

  // Focus: every move, flagged when no input came just before it (caret stolen
  // by a background update, a menu closing itself, focus lost on re-render).
  addEventListener("focusin", (e) => {
    const now = performance.now();
    push(state.focus, { t: t(now), to: label(e.target), unprompted: now - lastInput > INPUT_MS });
  }, true);
  addEventListener("focusout", (e) => {
    // Focus dropping to <body> because the focused node was removed. The
    // window this was queued in owns the result: a reset() in between drops it.
    const owner = state;
    setTimeout(() => {
      if (owner !== state) return;
      const now = performance.now();
      if (document.activeElement === document.body && now - lastInput > INPUT_MS) {
        push(state.focus, { t: t(now), to: "body (focus lost)", from: label(e.target), unprompted: true });
      }
    }, 0);
  }, true);

  // Layout shifts. Chromium only: WebKit has no layout-shift entries, and its
  // observe() ignores an unknown type without throwing, so ask first.
  let shiftsSupported = typeof PerformanceObserver === "function"
    && (PerformanceObserver.supportedEntryTypes || []).includes("layout-shift");
  if (shiftsSupported) {
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.hadRecentInput || e.startTime < state.since) continue;
          // The total counts every shift; only the entry list is capped.
          state.shiftTotal += e.value;
          push(state.shifts, {
            t: t(e.startTime),
            value: +e.value.toFixed(4),
            moved: (e.sources || []).map((s) => label(s.node)).filter(Boolean).slice(0, 3),
          });
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch {
      shiftsSupported = false;
    }
  }

  // Flashes: an element that is on screen for less than FLASH_MS, or one that
  // is torn down and drawn again (same name) within FLASH_MS: a remount blink.
  // Each callback is judged on where nodes END UP: a node removed and put back
  // (a move or reorder) is neither a vanish nor a redraw, one added and
  // removed again inside the callback was never painted, and every removal
  // is booked before any addition so a replace inside one record still counts.
  new MutationObserver((records) => {
    const now = performance.now();
    const added = new Set();
    const removed = new Set();
    // The first thing that happened to a node in this callback says whether it
    // was on screen before: removed first = it was; added first = it is new.
    const first = new Map();
    for (const r of records) {
      for (const n of r.removedNodes) if (n.nodeType === 1) { removed.add(n); if (!first.has(n)) first.set(n, "removed"); }
      for (const n of r.addedNodes) if (n.nodeType === 1) { added.add(n); if (!first.has(n)) first.set(n, "added"); }
    }
    for (const n of removed) {
      // Still connected = moved. New in this callback and gone again = never painted.
      if (n.isConnected || first.get(n) === "added") continue;
      const a = addedAt.get(n);
      const name = a ? a.name : label(n);
      if (a && a.visible && now - a.at < FLASH_MS) {
        push(state.flashes, { t: t(now), kind: "appeared then vanished", el: name, ms: Math.round(now - a.at) });
      }
      if (name) removedByName.set(name, now);
    }
    for (const n of added) {
      if (!n.isConnected || first.get(n) === "removed") continue; // gone again, or moved
      const name = label(n);
      addedAt.set(n, { at: now, visible: hasSize(n), name });
      const gone = removedByName.get(name);
      if (name && gone !== undefined && now - gone < FLASH_MS) {
        push(state.flashes, { t: t(now), kind: "redrawn", el: name, ms: Math.round(now - gone) });
      }
    }
    if (removedByName.size > 2000) removedByName.clear();
  // `document` itself, not its root: an init script can run before <html>
  // exists, and parse-time nodes must count too.
  }).observe(document, { childList: true, subtree: true });

  // Errors the page threw or logged.
  addEventListener("error", (e) => push(state.errors, { t: t(performance.now()), error: String(e.message || e) }));
  addEventListener("unhandledrejection", (e) => push(state.errors, { t: t(performance.now()), error: "unhandled rejection: " + String(e.reason && e.reason.message || e.reason) }));
  const origError = console.error;
  console.error = function (...args) {
    push(state.errors, { t: t(performance.now()), error: args.map(String).join(" ").slice(0, 300) });
    return origError.apply(this, args);
  };

  const report = () => ({
    ms: t(performance.now()),
    layoutShift: shiftsSupported
      ? { total: +state.shiftTotal.toFixed(4), entries: state.shifts }
      : "not available in this engine (WebKit); compare screenshots instead",
    flashes: state.flashes,
    unpromptedFocus: state.focus.filter((f) => f.unprompted),
    focusTrail: state.focus.slice(-12),
    activeElement: label(document.activeElement),
    errors: state.errors,
  });

  // Controls you cannot click because something sits on top of them, text cut
  // off by its box, and a page that scrolls sideways. Checks what is on screen
  // now, in this document only: run it in each frame (sweep.mjs does).
  const covered = (root = document) => {
    const coveredControls = [];
    const sel = 'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="checkbox"], [tabindex]:not([tabindex="-1"])';
    for (const el of root.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.pointerEvents === "none" || +cs.opacity === 0) continue;
      const x = Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2));
      const y = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2));
      const hit = document.elementFromPoint(x, y);
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        push(coveredControls, { control: label(el), coveredBy: label(hit) });
      }
    }
    // Every box wider inside than out, then only the innermost of each
    // nested chain: one wide child makes all its ancestors overflow too, and
    // in document order they would fill the list before the real culprit.
    const found = [];
    for (const el of root.querySelectorAll("body *")) {
      if (!el.clientWidth || el.scrollWidth <= el.clientWidth + 1) continue;
      if (!(el.textContent || "").trim()) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= innerHeight) continue;
      const cs = getComputedStyle(el);
      // A horizontal scroll container is supposed to be wider inside.
      if (cs.overflowX === "auto" || cs.overflowX === "scroll") continue;
      // A vertical scroller's scrollbar narrows clientWidth by its gutter;
      // an excess no wider than that gutter is the scrollbar, not lost text.
      const gutter = el.offsetWidth - el.clientWidth
        - (parseFloat(cs.borderLeftWidth) || 0) - (parseFloat(cs.borderRightWidth) || 0);
      if (gutter > 0 && el.scrollWidth - el.clientWidth <= gutter + 1) continue;
      found.push({ el, cs });
    }
    const hasInner = new Set();
    for (const { el } of found) {
      for (let p = el.parentElement; p && !hasInner.has(p); p = p.parentElement) hasInner.add(p);
    }
    const cutOff = [];
    const spills = [];
    for (const { el, cs } of found) {
      if (hasInner.has(el)) continue;
      const entry = { el: label(el), box: el.clientWidth, content: el.scrollWidth };
      if (cs.overflowX === "visible") push(spills, entry);
      else push(cutOff, { ...entry, ellipsis: cs.textOverflow === "ellipsis" });
    }
    const page = document.documentElement;
    return {
      coveredControls,
      cutOffText: cutOff,
      spillsOutOfBox: spills,
      pageScrollsSideways: page.scrollWidth > page.clientWidth + 1
        ? { viewport: page.clientWidth, content: page.scrollWidth }
        : false,
    };
  };

  window.__uiProbe = { report, covered, reset, label };
  return "ui-probe: installed";
})();
