// Page-side probes of the live view, as strings: what is under a point of the page, what is selected, a value written back.
// Pure, so the browser tabs' stream (shell/workspace/browser/ChromeStream.tsx, D1812) runs the very same ones.
// `window.__fusedSel` remembers the element the overlay stands for; SET_VALUE writes through it.
const BOX = "(r => [r.left, r.top, r.width, r.height])(el.getBoundingClientRect())";
const PICKERS = ["date", "time", "datetime-local", "month", "week", "color"];
export const HIT_PROBE = (where: string) => `(() => { const el = ${where}; if (!el) return null;
  if (el.tagName === "SELECT" && !el.multiple && !(el.size > 1) && !el.disabled) { window.__fusedSel = el;
    return { kind: "select", opts: [...el.options].map((o) => ({ t: o.text, v: o.value, s: o.selected, d: o.disabled })), r: ${BOX} }; }
  if (el.tagName === "INPUT" && ${JSON.stringify(PICKERS)}.includes(el.type) && !el.disabled && !el.readOnly) { window.__fusedSel = el;
    return { kind: "picker", type: el.type, value: el.value, r: ${BOX} }; }
  return null; })()`;
export const LIST_PROBE = `(() => { const el = document.activeElement; if (!el || el.tagName !== "INPUT" || !el.list) return null; const v = el.value.toLowerCase();
  const opts = [...el.list.options].map((o) => ({ t: o.label || o.value, v: o.value, s: false, d: false }))
    .filter((o) => !v || o.v.toLowerCase().includes(v) || o.t.toLowerCase().includes(v)).slice(0, 12);
  if (!opts.length) return null; window.__fusedSel = el; return { opts, r: ${BOX} }; })()`;
export const CTX_PROBE = (p: { x: number; y: number }) => `(() => { const el = document.elementFromPoint(${p.x}, ${p.y}); const a = el && el.closest("a[href]"); const act = document.activeElement;
  return { href: a ? a.href : null, sel: String(getSelection() || ""), edit: !!act && (act.isContentEditable || act.tagName === "INPUT" || act.tagName === "TEXTAREA") }; })()`;
/** Selected text in the page: an input/textarea's selection, else the document selection. */
export const SEL_TEXT_PROBE = `(() => { const a = document.activeElement; if (a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT") && a.selectionStart != null && a.selectionEnd > a.selectionStart) return a.value.slice(a.selectionStart, a.selectionEnd); return String(getSelection() || ""); })()`;
// The value goes in through the prototype's setter: on a React-controlled input a plain `el.value = v` is swallowed by
// React's value tracker and the page reverts it.
export const SET_VALUE = (v: string, focus: boolean) => `(() => { const el = window.__fusedSel; if (!el) return;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, ${JSON.stringify(v)});
  el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); ${focus ? "el.focus();" : ""} })()`;
