// Injected into EVERY frame of the recording page (Playwright addInitScript
// reaches iframes, and in tabs mode every page is a tab in an iframe):
//   * a drawn cursor in the top frame (headless Chrome paints none); a frame
//     forwards its pointer up through the frameElement offsets;
//   * privacy scrubs: task titles / replies / project chips on /tasks and
//     Home's Tasks widget, the team bucket and its totals on the S3 page;
//   * the canvas embed's "Confirm map operation" prompt hidden (never answered).
// Re-run by a MutationObserver plus a 100 ms interval, so late renders get it.
const INIT = `(() => {
  const DEMO = ["Map crop yield by county", "Fix the date parser in ingest.py", "Add a dark theme to the dashboard", "Summarise last week's sales CSVs", "Join parcels with weather tiles", "Write tests for the export step", "Draft release notes", "Speed up the NDVI tile UDF", "Build an invoice generator app", "Rename columns to snake_case", "Chart rainfall against yield", "Review the sync change", "Clean duplicate rows in customers.csv", "Add a search box to the notes app", "Explain this canvas", "Plot delivery times by region", "Convert the notebook to an app", "Find slow queries in the report", "Add CSV export to the table", "Tidy the README"];
  const PROJ = ["yield-map", "sales-dash", "notes", "farm-data", "invoices", "reports"];
  const REPLY = ["Done. Open the app to see it.", "Tests pass.", "Two options, pick one.", "Pushed the change.", "Needs your review.", ""];
  const top = window.top === window;
  const boot = () => {
    if (top) {
      const c = document.createElement('div'); c.id = '__cur';
      c.style.cssText = 'position:fixed;left:0;top:0;width:22px;height:22px;z-index:2147483647;pointer-events:none;transform:translate(-100px,-100px);transition:scale .12s';
      c.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M5 3l14 8-6.2 1.6L9.5 19z" fill="#fff" stroke="#000" stroke-width="1.4" stroke-linejoin="round"/></svg>';
      document.documentElement.appendChild(c);
      window.__cur = (x, y) => { c.style.transform = 'translate(' + (x - 4) + 'px,' + (y - 2) + 'px)'; };
      window.__press = (d) => { c.style.scale = d ? '0.82' : '1'; };
    }
    // Forward this frame's pointer to the top document's cursor.
    const off = () => { let x = 0, y = 0, w = window; try { while (w !== w.top && w.frameElement) { const r = w.frameElement.getBoundingClientRect(); x += r.left; y += r.top; w = w.parent; } } catch {} return [x, y]; };
    const T = () => { try { return window.top; } catch { return null; } };
    addEventListener('mousemove', (e) => { const [x, y] = off(); T()?.__cur?.(e.clientX + x, e.clientY + y); }, true);
    addEventListener('mousedown', () => T()?.__press?.(true), true);
    addEventListener('mouseup', () => T()?.__press?.(false), true);
    const set = (e, t) => { if (e && e.textContent !== t) e.textContent = t; };
    const fix = () => {
      // The canvas embed's "Confirm map operation" prompt: hidden, never answered.
      document.querySelectorAll('[role=dialog]').forEach((d) => {
        if (!/Confirm map operation/.test(d.textContent || '')) return;
        let e = d; while (e && e !== document.body && getComputedStyle(e).position !== 'fixed') e = e.parentElement;
        (e && e !== document.body ? e : d).style.display = 'none';
      });
      // Tasks page rows.
      document.querySelectorAll('.tasks-row').forEach((r, i) => {
        if (r.closest('.hw-task-rows, .files-home')) return;
        set(r.querySelector('.tasks-title'), DEMO[i % DEMO.length]);
        set(r.querySelector('.tasks-title-reply'), REPLY[i % REPLY.length]);
        const ids = r.querySelector('.tasks-idslot'); const chip = ids && ids.previousElementSibling;
        if (chip) { let leaf = chip; while (leaf.firstElementChild) leaf = leaf.firstElementChild; set(leaf, PROJ[i % PROJ.length]); }
      });
      document.querySelectorAll('.tasks-fold-title').forEach((e) => { if (e.textContent) e.textContent = ''; });
      // Home's Tasks widget.
      document.querySelectorAll('.hw-task-rows .tasks-title, .hw-task-rows [class*=title]:not([class*=reply])').forEach((e, i) => { if (e.children.length === 0) set(e, DEMO[i % DEMO.length]); });
      document.querySelectorAll('.hw-task-rows [class*=reply]').forEach((e) => { if (e.textContent) e.textContent = ''; });
      // S3: the team bucket and the internal environment's name.
      if (location.pathname.startsWith('/explorer')) {
        document.querySelectorAll('tr, [role=row]').forEach((r) => { if (/fused-\\s*users/.test(r.textContent) && !/fused-\\s*asset/.test(r.textContent)) r.style.display = 'none'; });
        const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
        while ((n = w.nextNode())) {
          const v = n.nodeValue;
          let u = v.replace(/\\b2 buckets\\b/, '1 bucket').replace(/\\bon Unstable\\b/, 'on Fused');
          if (u === 'Unstable') u = 'Fused';
          if (/^99\\d,\\d{3}$/.test(u)) u = '697,516';
          if (u === '24 TB') u = '23 TB';
          if (u !== v) n.nodeValue = u;
        }
      }
    };
    new MutationObserver(fix).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    setInterval(fix, 100); fix();
  };
  if (document.body) boot(); else addEventListener('DOMContentLoaded', boot);
})()`;
module.exports = { INIT };
