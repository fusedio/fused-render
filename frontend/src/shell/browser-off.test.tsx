// BROWSER OFF MEANS ABSENT, in the shell (D1803): with the switch off nothing
// of the browser and call family is drawn, linked or fetched.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { followBrowserSwitch, announceBrowserSwitch, browserAssistOn, browserFeatureOn, publishBrowserAssist, seedBrowserOn, useBrowserAssist } from "@platform/lib/browser-flag";
import { knownProfiles, profilesOn, profilesState, refreshProfiles, useBrowserProfilesWhile } from "@platform/lib/browser-profiles";
import { isSiteFile, isSiteName, maybeSiteDir, siteLabel } from "@platform/lib/web-chat";
import { parseMarkdownStage } from "@apps/claude/protocol/markdown";
import { siteFileMayRedirect } from "@shell/SiteFileGate";
import { cleanPins, isBrowserPageOff, parseHostUrl } from "@shell/workspace/workspace-lib";

const real = globalThis.fetch;
const asked: string[] = [];

beforeAll(() => {
  seedBrowserOn({ browser_tabs_enabled: false });
  globalThis.fetch = ((u: unknown) => {
    asked.push(String(u));
    return Promise.reject(new Error("no server"));
  }) as typeof fetch;
});
afterAll(() => {
  seedBrowserOn({ browser_tabs_enabled: true, browser_assist_enabled: true });
  globalThis.fetch = real;
});

test("unseeded and an old server's config read as off", () => {
  seedBrowserOn({});
  expect(browserFeatureOn()).toBe(false);
  seedBrowserOn(null);
  expect(browserFeatureOn()).toBe(false);
});

test("profiles: none, and the server is never asked", async () => {
  function Probe() {
    const s = useBrowserProfilesWhile(true);
    return <i>{s && profilesOn(s) ? "pills" : ""}</i>;
  }
  expect(renderToStaticMarkup(<Probe />)).toBe("<i></i>");
  await refreshProfiles();
  expect(profilesState().status).toBe("off");
  expect(knownProfiles()).toEqual([]);
  expect(asked.filter((u) => u.includes("/api/browser/"))).toEqual([]);
});

test("a site file is a plain file, with its whole name", () => {
  expect(isSiteName("github.com.fusedsite")).toBe(false);
  expect(isSiteFile("/ws/browser/Personal/github.com.fusedsite")).toBe(false);
  expect(siteLabel("github.com.fusedsite")).toBe("github.com.fusedsite");
  expect(siteFileMayRedirect("/ws/browser/Personal/github.com.fusedsite")).toBe(false);
  // …and a site's folder a plain folder (D1816).
  expect(maybeSiteDir("/ws/browser/Personal/github.com")).toBe(false);
  expect(siteFileMayRedirect("/ws/browser/Personal/github.com")).toBe(false);
});

test("web tabs and pins left from before are not in the strip", () => {
  const web = encodeURIComponent("/browser?url=https%3A%2F%2Fa.example");
  const p = parseHostUrl(`/tasks?_tabs=/home,${web},.,${encodeURIComponent("/browser-history?profile=bp_0123456789ab")}&_pinned=2`);
  expect(p.tabs).toEqual(["/home", "/tasks"]);
  expect(p.active).toBe(1);
  expect(p.pinned).toBe(1);
  expect(p.reordered).toBe(true);
  // The active one was a web tab: Home.
  const h = parseHostUrl("/browser?url=https%3A%2F%2Fa.example&_tabs=/home,/tasks,.");
  expect(h.tabs).toEqual(["/home", "/tasks"]);
  expect(h.active).toBe(0);
  expect(parseHostUrl("/browser?url=x").tabs).toEqual(["/home"]);
  expect(cleanPins(["/tasks", "/browser?url=https%3A%2F%2Fa.example", "/bots"])).toEqual(["/tasks", "/bots"]);
  expect(isBrowserPageOff("/browser")).toBe(true);
  expect(isBrowserPageOff("/tasks")).toBe(false);
});

test("an old chat's call line keeps its file links and has no dead control", () => {
  const html = parseMarkdownStage("Call on meet.google.com · [Transcript](/ws/a.md) · 3 questions answered · [Open](fused:call-breakouts/c1)");
  expect(html).toContain('data-path="/ws/a.md"');
  expect(html).not.toContain("data-call-breakouts");
  expect(html).not.toContain("fused:call-breakouts");
});

test("a window that booted on the other answer reloads with the switch", async () => {
  let reloads = 0;
  followBrowserSwitch(() => (reloads += 1));
  announceBrowserSwitch(false);
  announceBrowserSwitch(true);
  await new Promise((r) => setTimeout(r, 30));
  expect(reloads).toBe(1);
});

test("Assisted calls and suggested actions (D1815): off by default under Browser, moves live, and never without Browser", () => {
  const Probe = () => <i>{useBrowserAssist() ? "on" : ""}</i>;
  const line = "[Open](fused:call-breakouts/c1)";
  seedBrowserOn({ browser_tabs_enabled: true });
  expect(browserFeatureOn()).toBe(true);
  expect(renderToStaticMarkup(<Probe />)).toBe("<i></i>");
  expect(parseMarkdownStage(line)).not.toContain("data-call-breakouts");
  publishBrowserAssist(true);
  expect(renderToStaticMarkup(<Probe />)).toBe("<i>on</i>");
  expect(parseMarkdownStage(line)).toContain("data-call-breakouts");
  seedBrowserOn({ browser_tabs_enabled: false, browser_assist_enabled: true });
  expect(browserAssistOn()).toBe(false);
  seedBrowserOn({ browser_tabs_enabled: false });
});
