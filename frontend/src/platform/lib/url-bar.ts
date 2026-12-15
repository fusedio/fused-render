// THE ADDRESS BAR'S RULES, shared by every URL bar the app draws over a web page: the bots' live view
// (apps/bots/components/LiveView) and a native browser tab's chrome (apps/browser). Pure, so bun tests them.

/** The URL bar shows nothing for a blank page. */
export const showUrl = (u: string | null | undefined): string => (!u || u === "about:blank" ? "" : u);

/** #furl: only scheme-prefixed, dotted or localhost input is an address; bare words go to Google. */
export const isUrl = (u: string): boolean =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(u) || (!/\s/.test(u) && /^(localhost|[^\s/?#]+\.[^\s/?#]+)(:\d+)?([/?#]|$)/i.test(u));
export const furlTarget = (u: string): string => (isUrl(u) ? u : "https://www.google.com/search?q=" + encodeURIComponent(u));

/** What typing `u` and pressing Enter loads, as a full URL: `furlTarget`, with `https://` before an address typed
 *  without a scheme (`localhost` gets `http://`). Blank input is null. */
export function addressTarget(u: string): string | null {
  const t = u.trim();
  if (!t) return null;
  const target = furlTarget(t);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return target;
  return (/^localhost([:/?#]|$)/i.test(target) ? "http://" : "https://") + target;
}
