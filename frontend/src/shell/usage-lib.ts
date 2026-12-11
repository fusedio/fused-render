// THE CLAUDE PLAN'S USAGE, for the status bar's Usage chip (shell/UsageDock.tsx)
// — the wire shape of `GET /api/claude/usage` (fused_render/claude_usage.py)
// and the words the chip and its popup say about it, kept pure where they can
// be.
import { useCallback, useEffect, useRef, useState } from "react";
import { getJson } from "@platform/lib/api";
import { clockText } from "@apps/claude/protocol/quota";
import { usePolled } from "@shell/monitor/usePolled";

export interface UsageLimit {
  key: string;
  /** Claude Code's own `/usage` heading: "Current session", "Current week (all models)". */
  label: string;
  /** Percent USED, 0–100 (can pass 100 on a plan that allows overage). */
  percent: number;
  /** Epoch seconds the window reopens; null when the server did not say. */
  resets_at: number | null;
  severity: string;
}

export interface UsageSpend {
  used: number;
  limit: number | null;
  currency: string;
}

export interface UsageAccount {
  name: string | null;
  email: string | null;
  org: string | null;
}

export interface ClaudeUsage {
  state: "ok" | "signed_out" | "error";
  limits: UsageLimit[];
  spend: UsageSpend | null;
  fetched_at: number | null;
  now: number;
  /** Who is signed in, from Claude Code's own account record. */
  account?: UsageAccount | null;
  /** The newest read failed; these are the last good numbers. */
  stale?: boolean;
  error?: string | null;
}

export function getClaudeUsage(force = false): Promise<ClaudeUsage> {
  return getJson<ClaudeUsage>(`/api/claude/usage${force ? "?force=1" : ""}`);
}

/** From here the chip's dot turns amber. */
export const WARN_PCT = 80;
/** The window is spent. */
export const FULL_PCT = 100;

export type UsageLevel = "ok" | "warn" | "bad";

export function levelOf(pct: number): UsageLevel {
  // On the ROUNDED figure, the one the reader sees: "100%" is never amber.
  pct = Math.round(pct);
  if (pct >= FULL_PCT) return "bad";
  if (pct >= WARN_PCT) return "warn";
  return "ok";
}

/** The five-hour session window — the chip's progress line along its top. */
export function sessionLimit(limits: readonly UsageLimit[]): UsageLimit | null {
  return limits.find((l) => l.key === "session") ?? null;
}

/** From here a weekly window paints the chip's dot yellow; spent paints it red. */
export const LONG_WARN_PCT = 90;

/**
 * THE CHIP'S DOT speaks only for the LONG windows — the week, and each model's
 * week (Akshil: "a yellow dot or red dot if weekly or fable limit is above 90%
 * or we hit it"). The session needs no dot: its own line is on the chip.
 */
export function longWindowDot(limits: readonly UsageLimit[]): "none" | "warn" | "bad" {
  let worst = 0;
  for (const l of limits) if (l.key !== "session") worst = Math.max(worst, Math.round(l.percent));
  if (worst >= FULL_PCT) return "bad";
  if (worst >= LONG_WARN_PCT) return "warn";
  return "none";
}

/** "Resets 4:00pm" / "Resets Mon 2:00am" — "" when the server named no time,
 *  or named one already past (the numbers beside it are from before it). */
export function resetText(epochS: number | null, nowMs: number): string {
  return epochS && epochS * 1000 > nowMs ? `Resets ${clockText(epochS, nowMs)}` : "";
}

/** "84% used" — rounded, never "100.0%". */
export function usedText(pct: number): string {
  return `${Math.round(pct)}% used`;
}

/** "Updated just now" / "Updated 4m ago" / "Updated 2h ago". */
export function updatedText(fetchedAtS: number | null, nowMs: number): string {
  if (!fetchedAtS) return "";
  const secs = Math.max(0, nowMs / 1000 - fetchedAtS);
  if (secs < 60) return "Updated just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `Updated ${mins}m ago`;
  return `Updated ${Math.floor(mins / 60)}h ago`;
}

/** "$3.20 of $50.00" / "$3.20". */
export function spendText(s: UsageSpend): string {
  const fmt = (n: number) => {
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: s.currency,
        currencyDisplay: "narrowSymbol",
      }).format(n);
    } catch {
      return `${n.toFixed(2)} ${s.currency}`;
    }
  };
  return s.limit ? `${fmt(s.used)} of ${fmt(s.limit)}` : fmt(s.used);
}

/** How often the closed chip asks again. The server answers from its own
 *  five-minute hold in between, so the usage endpoint — which throttles hard —
 *  is asked at most once per hold however many pages are open. */
export const USAGE_POLL_MS = 10 * 60_000;

/**
 * The chip's reads, kept FEW on purpose (the endpoint throttles): on mount,
 * every `USAGE_POLL_MS` while the page is visible, and on opening the popup —
 * all answered from the server's hold when it is fresh. `refresh()` is the
 * popup's Refresh: past the hold, but never more than once a minute and never
 * through the endpoint's backoff; `busy` is true while it is out.
 */
export function useClaudeUsage(open: boolean) {
  const [data, setData] = useState<ClaudeUsage | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const load = useCallback(async (force = false) => {
    try {
      const d = await getClaudeUsage(force);
      if (live.current) setData(d);
    } catch {
      // The server itself was unreachable: keep whatever is showing.
    }
  }, []);
  usePolled(() => load(), USAGE_POLL_MS);
  useEffect(() => {
    if (open) void load();
  }, [open, load]);
  // `usePolled` skips its first tick in a hidden tab and does not catch up on
  // return, so a page opened in the background would show no chip for ten
  // minutes: read once on becoming visible while nothing is held yet.
  const hasData = data !== null;
  useEffect(() => {
    if (hasData) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [hasData, load]);
  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      await load(true);
    } finally {
      if (live.current) setBusy(false);
    }
  }, [load]);
  return { data, refresh, busy };
}

/** `Date.now()`, again every `ms` while `on` — the popup's "Updated 2m ago"
 *  and reset times must not freeze while it stays open. */
export function useNowWhile(on: boolean, ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [on, ms]);
  return now;
}
