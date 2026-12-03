// A TAB'S URL SAYS WHAT IT SHOWS (SPEC §56 WS-25; D1551): the explorer view's
// `_mode` and `view` in a workspace tab frame, kept to what the page shows.
// Pure and DOM-free: Preview applies it, and the host's workspace-lib reads
// the same `view` rule when it switches another tab's mode.
//
// Off the flag nothing here runs: Preview asks only in a tab frame
// (`IS_WS_FRAME`), and `modeSwitchQuery` with `inFrame` false is main's own
// switch, param for param.

/** The param some templates keep their own view state in: Reader and
 *  Annotate the sibling view they frame, Structure its tab, Log Studio its
 *  lines / patterns view. */
export const VIEW_PARAM = "view";

/** Every template that reads or writes `view` (`fused.params` get / set, or
 *  log_studio's `setParams({ view })`) — by its mode name, its folder under
 *  fused_render/templates. frame-mode-url.test scans the templates so this
 *  list cannot drift. */
export const VIEW_PARAM_MODES: readonly string[] = ["reader", "annotate", "structure", "log_studio"];

/** The mode that renders the file ITSELF (PT-12): an app's own page. */
export const RENDER_MODE = "_render";

const readsView = (mode: string) => VIEW_PARAM_MODES.includes(mode);

/** Does a `view` stay in a SETTLED tab's URL with `mode` shown? Under a mode
 *  that reads one, yes. On an app's page (`appPage`: it renders itself,
 *  `_render`) always, whatever mode is shown: its query is the app's own
 *  `fused.params` state, and an app's `view=calendar` is no template's to
 *  drop — the app would snap back to its default view on every click
 *  (D1574). */
export function keepsView(mode: string, appPage: boolean): boolean {
  return appPage || readsView(mode);
}

/** Does a mode switch from `left` to `next`, on a page whose default mode is
 *  `defaultMode`, keep the `view`? Off an app's page: only into a mode that
 *  reads one — it was the mode left's state (D1551). On an app's page `view`
 *  has two owners, the app's own `fused.params` and the templates that read
 *  one (Reader, Annotate are offered on every `.html`), so it stays while the
 *  switch stays on one side (app ⇄ Code ⇄ Git keep the app's view) and goes
 *  when it crosses: the app's `view=calendar` is no Reader view, and Reader's
 *  `view=_render` is no app's (D1574). */
export function viewSurvivesSwitch(left: string, next: string, defaultMode: string): boolean {
  const appPage = defaultMode === RENDER_MODE || left === RENDER_MODE || next === RENDER_MODE;
  if (!appPage) return readsView(next);
  return readsView(left) === readsView(next);
}

/** The query (no leading `?`) a mode switch to `next` writes — `_mode` set,
 *  or deleted for the default (clean URLs). In a tab frame a `view` goes too
 *  when it was the mode left's state (`viewSurvivesSwitch`). */
export function modeSwitchQuery(search: string, next: string, defaultMode: string, inFrame: boolean): string {
  const params = new URLSearchParams(search);
  const left = params.get("_mode") || defaultMode;
  if (next === defaultMode) params.delete("_mode");
  else params.set("_mode", next);
  if (inFrame && !viewSurvivesSwitch(left, next, defaultMode)) params.delete(VIEW_PARAM);
  return params.toString();
}

/** A query segment's name, read decoded (as URLSearchParams reads it). */
function segName(seg: string): string {
  const eq = seg.indexOf("=");
  const raw = eq === -1 ? seg : seg.slice(0, eq);
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

function segValue(seg: string): string {
  const eq = seg.indexOf("=");
  const raw = eq === -1 ? "" : seg.slice(eq + 1);
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

/**
 * THE QUERY A SETTLED VIEW IN A TAB FRAME CARRIES: `search` with a `_mode`
 * the page does not offer dropped (an unknown mode, or Git once its gate said
 * no — `known` is every mode the page offers, `active` the one it shows) and
 * a `view` dropped when the mode shown reads none (a pasted link, a mode
 * switched some other way; never on an app's page — one that offers `_render`,
 * `keepsView`). Null when it already agrees — always outside a
 * tab frame (`inTab` false: main keeps an unknown `_mode`), and always while
 * a gate is still being asked (`settled` false): a pending verdict may yet
 * offer the mode. Edited segment by segment, so every other param is kept
 * byte for byte.
 */
export function settledModeQuery(
  search: string,
  o: { inTab: boolean; settled: boolean; known: readonly string[]; active: string; defaultMode: string },
): string | null {
  if (!o.inTab || !o.settled) return null;
  const segs = search.replace(/^\?/, "").split("&").filter((s) => s.length > 0);
  const keep = segs.filter((s) => {
    const name = segName(s);
    if (name === "_mode") return o.known.includes(segValue(s));
    if (name === VIEW_PARAM) return keepsView(o.active, o.defaultMode === RENDER_MODE || o.known.includes(RENDER_MODE));
    return true;
  });
  return keep.length === segs.length ? null : keep.join("&");
}

/** BEFORE A MODE SWITCH REMOUNTS THE FRAME: the shown frame's editor buffer
 *  is flushed (`flush`, the code template's `__fusedFlushEdits`, when there is
 *  one). False — the switch is refused — when the flush says it could not
 *  make the buffer safe, throws, or has not answered in `ms` (a hung write
 *  must not wedge the switcher; the save itself is never cut). */
export async function flushedBeforeSwitch(flush: unknown, ms = 10000): Promise<boolean> {
  if (typeof flush !== "function") return true;
  try {
    const res = await Promise.race([
      (flush as () => unknown)(),
      new Promise((r) => setTimeout(() => r({ ok: false }), ms)),
    ]);
    return !(res && (res as { ok: boolean }).ok === false);
  } catch {
    return false;
  }
}
