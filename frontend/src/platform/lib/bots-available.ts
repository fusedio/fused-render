// DOES THIS SERVER OFFER BOTS (and, the same way, the launcher panel), for a
// reader with no `config` prop — the Claude rail mounts from apps and the
// shell alike, and only the shell's top (App, GlobalSidebar) holds the config.
// One `/api/config` read per page, shared; until it answers the answer is NO,
// so a server without Bots never draws the rail's Bots door or polls
// `/api/bots/pulse` for a frame, and a server with no launcher panel never
// draws its Search door.
//
// A read that stalls or fails is not the answer: it is bounded (READ_MS) and
// retried (RETRY_MS) for as long as a reader is mounted, and every mounted
// reader hears the first answer that lands.
import { useEffect, useState } from "react";
import { botsAvailable, getConfig, launcherAvailable, type Config } from "./api";
import { forgetPinnedBots, setBotsMissing } from "./botsPulse";
import { isLanHost } from "./host";

const READ_MS = 10_000;
const RETRY_MS = 15_000;

/** THE LAST ANSWER, REMEMBERED ACROSS A RELOAD (owner, 2026-11-09: "things
 *  flash … everything should show up instantly"): until the read answered,
 *  the rail drew no Bots or Search door and then popped them in. The two
 *  flags' last answer is kept in localStorage and read as the starting
 *  point; the read corrects it. Only the two booleans are kept. */
const MEMO_KEY = "fused-render:config-doors";
type Doors = Pick<Config, "bots_available" | "launcher_available">;
function memoRead(): Doors | null {
  try {
    const v = JSON.parse(localStorage.getItem(MEMO_KEY) ?? "null") as unknown;
    return v && typeof v === "object" ? (v as Doors) : null;
  } catch {
    return null;
  }
}
function memoWrite(c: Config): void {
  try {
    localStorage.setItem(
      MEMO_KEY,
      JSON.stringify({ bots_available: c.bots_available, launcher_available: c.launcher_available }),
    );
  } catch {
    /* no storage: nothing remembered */
  }
}
let remembered = memoRead();

let known: Config | null = null;
/** What the server said, apart from any test pin laid over it (`known` is the
 *  two together). */
let server: Config | null = null;
let reading: Promise<Config | null> | null = null;
const listeners = new Set<(c: Config) => void>();
let retry: ReturnType<typeof setTimeout> | null = null;

function settle(c: Config): void {
  memoWrite(c);
  // No Bots here: the remembered pinned faces go with the answer.
  if (!botsAvailable(c)) forgetPinnedBots();
  server = c;
  known = { ...c, ...pins };
  // …and the pulse asks for no bots there: its rows are the experts alone.
  setBotsMissing(!botsAvailable(known));
  for (const l of [...listeners]) l(c);
}

function read(): void {
  if (known !== null || reading) return;
  const ctl = new AbortController();
  const deadline = setTimeout(() => ctl.abort(), READ_MS);
  reading = getConfig({ signal: ctl.signal })
    .catch(() => null)
    .finally(() => clearTimeout(deadline));
  void reading.then((c) => {
    reading = null;
    if (c !== null) {
      settle(c);
      return;
    }
    // No answer: try again while somebody is still asking.
    if (listeners.size > 0 && !retry) {
      retry = setTimeout(() => {
        retry = null;
        if (listeners.size > 0) read();
      }, RETRY_MS);
    }
  });
}

/** One yes/no off the shared config read. `enabled` false: no read at all
 *  (the flag that would draw the door is off) — the answer is NO until it
 *  turns on. */
function useConfigFlag(pick: (c: Config) => boolean, enabled: boolean): boolean {
  const [on, setOn] = useState<boolean>(() =>
    known ? pick(known) : remembered && Object.keys(pins).length === 0 ? pick(remembered as Config) : false,
  );
  useEffect(() => {
    if (!enabled) return;
    if (known !== null) {
      setOn(pick(known));
      return;
    }
    const hear = (c: Config) => setOn(pick(c));
    listeners.add(hear);
    read();
    return () => {
      listeners.delete(hear);
    };
  }, [enabled, pick]);
  return enabled && on;
}

export function useBotsAvailable(enabled = true): boolean {
  return useConfigFlag(botsAvailable, enabled);
}

/** THE SERVER SAID IT RUNS NO BOTS: the Bots page still opens there,
 *  for the experts alone (they are task sessions, not bots — docs/
 *  experts.md), and leaves out everything that reads `/api/bots*`. The
 *  inverse of `useBotsAvailable` but NOT its negation: until the read answers
 *  this is false too, so a server with Bots never hides a door for a frame. */
const botsMissing = (c: Config): boolean => !botsAvailable(c);
export function useBotsMissing(enabled = true): boolean {
  return useConfigFlag(botsMissing, enabled);
}

/** `useBotsMissing` for code outside React (the Bots page's poll, its builds
 *  feed): one config read, then the answer. A read that failed or stalled
 *  (READ_MS) is "bots are there", what the page assumed before this existed —
 *  never a wait for the retry. Never true on the phone, which always talks to
 *  a Mac's bots, so nothing is read there. */
export async function readBotsMissing(): Promise<boolean> {
  if (isLanHost()) return false;
  if (known === null) {
    read();
    // `read` registered its own settle on this promise first, so `known` is
    // in place by the time this await resumes.
    await reading;
  }
  return known !== null && botsMissing(known);
}

/** THE SERVER SAID THIS OS-BOUND FEATURE DOES NOT EXIST ON ITS PLATFORM
 *  (`/api/config` `capabilities`, fused_render/capabilities.py): `imessage`
 *  off macOS, `bot_profile_encryption` where there is no key store. Like
 *  `useBotsMissing`, false until the read answers and for a server too old to
 *  send the table, so a feature that IS there never hides for a frame. */
const missingPicks = new Map<string, (c: Config) => boolean>();
function missingPick(name: string): (c: Config) => boolean {
  let pick = missingPicks.get(name);
  if (!pick) {
    pick = (c: Config) => c.capabilities?.[name] === false;
    missingPicks.set(name, pick);
  }
  return pick;
}
export function useCapabilityMissing(name: string, enabled = true): boolean {
  return useConfigFlag(missingPick(name), enabled);
}

/** Does this process have the launcher panel to show (`/api/config`
 *  `launcher_available`; the rail's Search door)? */
export function useLauncherAvailable(enabled = true): boolean {
  return useConfigFlag(launcherAvailable, enabled);
}

function forget(): void {
  reading = null;
  if (retry) clearTimeout(retry);
  retry = null;
  listeners.clear();
}

/** Tests: pin one flag's answer over whatever the read says (`pins`), leaving
 *  the other's alone; `null` lets that flag go — and once neither is pinned
 *  the read's config is forgotten too, so the next mount reads again. */
let pins: Partial<Config> = {};
function pinForTests(key: "bots_available" | "launcher_available", v: boolean | null): void {
  if (v === null) delete pins[key];
  else pins[key] = v;
  // The pins over the server's own answer, never over an earlier pin: a flag
  // let go reads the server's value again (CodeRabbit on #2201).
  known = Object.keys(pins).length > 0 ? ({ ...(server ?? {}), ...pins } as Config) : server;
  // The pulse's "no bots" word follows `known` exactly as `settle` sets it,
  // so a pin (or letting one go) never leaves an earlier suite's answer there.
  setBotsMissing(known !== null && !botsAvailable(known));
  // Every pin let go: the remembered answer goes too, so the next suite does
  // not start from an earlier one's doors.
  if (Object.keys(pins).length === 0) {
    remembered = null;
    try {
      localStorage.removeItem(MEMO_KEY);
    } catch {
      /* no storage */
    }
  }
  forget();
}

/** Tests: forget the server's answer as well as every pin, so a suite that
 *  let a real read land (a stubbed fetch) leaves the next one unread. */
export function resetConfigReadForTests(): void {
  server = null;
  pins = {};
  pinForTests("bots_available", null);
}

export function setBotsAvailableForTests(v: boolean | null): void {
  pinForTests("bots_available", v);
}

export function setLauncherAvailableForTests(v: boolean | null): void {
  pinForTests("launcher_available", v);
}
