// General: appearance, windows, the launcher's shortcut, updates.
import { useCallback, useEffect, useRef, useState } from "react";
import { holdLauncherShortcuts, launcherHolderId } from "@platform/lib/launcher-hold";
import {
  getConfig,
  getPrefs,
  postLauncherSuspend,
  putAutoDownloadUpdates,
  putChromiumWindowsEnabled,
  putHolidayDecorationsEnabled,
  putLauncherHotkey,
  putNativeWindowsEnabled,
  putSpotlightAppsEnabled,
  putSearchHotkey,
  onPrefsWrittenElsewhere,
  prefsSuperseded,
  getChromiumWindows,
  reopenChromiumWindows,
  type ChromiumEngineStatus,
  type ChromiumWindowsState,
} from "@platform/lib/api";
import {
  THEME_PRESETS,
  useThemePref,
  useThemePreset,
  usePresetMode,
  usePresetOptions,
  type Theme,
  type ThemePreset,
} from "@platform/lib/theme";
import { publishHolidayDecorations } from "@platform/lib/holiday-flag";
import { updateLabel, updateRelevant, useUpdateStatus } from "@platform/lib/update-status";
import { ToggleGroup, ToggleGroupItem } from "@platform/shadcn/ui/toggle-group";
import { Button } from "@platform/shadcn/ui/button";
import { Modal } from "@platform/ui/modal/Modal";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { isMac } from "@platform/lib/platform";
import { engineNote, useEngineStatus } from "@platform/lib/browser-engine";
import { displayName } from "@platform/lib/flavor";
import {
  DEFAULT_SEARCH_HOTKEY,
  publishSearchHotkey,
  searchChordLabel,
  searchKeyRefusal,
  specFromEvent,
} from "@platform/lib/search-key";
import { labelId, PrefToggleRow, SettingRow, type PrefControlProps, SettingSelect } from "./SettingRow";

// Appearance is the one control here that is NOT server-backed: it is
// per-browser-profile localStorage by decision (SPEC §30 AP-1 / D134), so a
// browser tab and the desktop window can hold different choices. Writes are
// synchronous, hence no busy/error.
const MODES = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

// Why Appearance is locked: a palette preset decides light or dark itself.
function paletteStatus(preset: ThemePreset, mode: Theme): string {
  if (preset === "omarchy") return "Follows your Omarchy theme.";
  const label = THEME_PRESETS.find((p) => p.id === preset)?.label ?? preset;
  return `${label} is a ${mode} theme.`;
}

export function AppearanceControl() {
  const [pref, setPref] = useThemePref();
  const [preset] = useThemePreset();
  // Under a palette preset (Omarchy, Nord, Gruvbox) the palette decides light
  // or dark. Until its mode is known (the Omarchy palette before its first
  // answer) the stored choice still applies, so the control stays usable.
  const paletteMode = usePresetMode();
  const followsPalette = paletteMode !== null;
  return (
    <SettingRow
      id="appearance"
      status={paletteMode ? paletteStatus(preset, paletteMode) : undefined}
      control={
        <ToggleGroup
          aria-labelledby={labelId("appearance")}
          disabled={followsPalette}
          value={[pref]}
          // A press on the selected item would empty the group; there is no
          // "no appearance", so that press is ignored.
          onValueChange={(v) => v[0] && setPref(v[0] as (typeof MODES)[number]["value"])}
          variant="outline"
          size="sm"
          spacing={0}
        >
          {MODES.map((m) => (
            <ToggleGroupItem key={m.value} value={m.value} className="px-3">
              {m.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      }
    />
  );
}

export function ThemeControl() {
  const [preset, setPreset] = useThemePreset();
  const presets = usePresetOptions();
  return (
    <SettingRow
      id="theme"
      control={
        <SettingSelect
          id="theme"
          value={preset}
          options={presets.map((p) => ({ key: p.id, label: p.label }))}
          onChange={(v) => setPreset(v as typeof preset)}
        />
      }
    />
  );
}

// The Santa hat and header snow (D1683). Default ON, so `!== false`;
// published so the rail and the band already on screen dress or undress at once.
export function HolidayDecorationsControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="holiday-decorations"
      checked={prefs.holiday_decorations?.enabled !== false}
      put={putHolidayDecorationsEnabled}
      after={(next) => {
        // A newer prefs write already heard here wins over this answer.
        if (!prefsSuperseded(next)) publishHolidayDecorations(next.holiday_decorations?.enabled !== false);
      }}
      onChange={onChange}
    />
  );
}

// Native windows (macOS mac_window.py; Linux's WebKitGTK window host): on by
// default, this is the only place it turns off, and it applies live. Only
// drawn where the running app can honour it (`native_windows.available`).
export function NativeWindowsControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="native-windows"
      checked={!!prefs.native_windows?.enabled}
      put={putNativeWindowsEnabled}
      onChange={onChange}
    />
  );
}

// Spotlight launchers (spotlight_apps.py): one bundle per ~/Fused/app app in
// ~/Applications/Fused Apps. Experimental, off by default (opt-in); off
// removes them. Only drawn in the packaged release Mac app
// (`spotlight_apps.available`).
export function SpotlightAppsControl({ prefs, onChange }: PrefControlProps) {
  return (
    <PrefToggleRow
      id="spotlight-apps"
      checked={!!prefs.spotlight_apps?.enabled}
      put={putSpotlightAppsEnabled}
      onChange={onChange}
    />
  );
}

// Chromium (CEF) engine for app windows: on by default, the app ships the
// engine (D1415), lives under Experimental flags. Only drawn where the running
// app can honour it (`chromium_windows.available`); where the build carries
// no engine (Intel) the switch is off and disabled.
function chromiumStatusLine(engine: ChromiumEngineStatus | undefined, enabled: boolean): string | null {
  if (!engine) return null;
  switch (engine.state) {
    case "missing":
      return "This build ships no Chromium engine; windows use WebKit.";
    case "ready": {
      // Off with the engine present: the next window is WebKit (the window
      // layer's rule), so the line must not promise Chromium.
      const next = enabled ? `Chromium${engine.cef_version ? ` ${engine.cef_version.split("+")[0]}` : ""}` : "WebKit";
      return `${next}. New windows use it; open windows keep their engine.`;
    }
    default:
      return null;
  }
}

export function ChromiumWindowsControl({ prefs, onChange }: PrefControlProps) {
  const cw = prefs.chromium_windows;
  // While the engine is fetched in the background (D1762) its status is
  // polled here; the row reads the newest of the two.
  const engineFetch = useEngineStatus(!!cw?.engine?.download);
  const engine = engineFetch.engine ?? cw?.engine;
  const state = engine?.state;
  const enabled = !!cw?.enabled;

  const latest = useRef({ prefs, onChange });
  useEffect(() => {
    latest.current = { prefs, onChange };
  });
  const merge = useCallback((next: ChromiumWindowsState) => {
    const { prefs: p, onChange: publish } = latest.current;
    publish({ ...p, chromium_windows: next });
  }, []);
  // The fetched engine arrived: the whole slice again, so the open windows
  // on WebKit count as stale and the row offers Reopen windows.
  const arrived = engineFetch.engine?.state === "ready" && cw?.engine?.state !== "ready";
  useEffect(() => {
    if (arrived) getChromiumWindows().then(merge).catch(() => undefined);
  }, [arrived, merge]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The windows that are open keep their engine; the page itself is one of
  // them, so its own request may die with it — a rejection is not an error.
  const stale = cw?.stale_windows ?? 0;
  // The moment windows become stale (the toggle flipped) a dialog says so,
  // once per transition; closed, the line under the row keeps the offer.
  const [ask, setAsk] = useState(false);
  const hadStale = useRef(stale > 0);
  useEffect(() => {
    if (stale > 0 && !hadStale.current) setAsk(true);
    hadStale.current = stale > 0;
  }, [stale]);
  const reopen = async () => {
    if (busy) return;
    setBusy(true);
    try {
      merge(await reopenChromiumWindows());
    } catch (e) {
      // A response with a status is the server refusing (409: no window host);
      // no status is the window closing under the request, the reopen itself.
      if (typeof (e as { status?: unknown }).status === "number") setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const staleLine =
    (stale === 1 ? "1 open window still uses" : `${stale} open windows still use`) +
    " the previous engine. Reopen them for the change to take effect.";
  // Getting the engine (D1762): its own words, and Try again where it helps.
  // Once it is here the stale-windows line takes over (no restart line).
  const note = state === "ready" ? null : engineNote(engine, displayName());
  const line = note ? [note.title, note.line].filter(Boolean).join(" ") : chromiumStatusLine(engine, enabled);
  const usable = state === "ready";

  return (
    <PrefToggleRow
      id="chromium-windows"
      // The preference defaults on; where no engine can load, a checked-but-
      // disabled switch would promise what the status line denies.
      checked={enabled && usable}
      put={putChromiumWindowsEnabled}
      disabled={!usable}
      status={line ?? undefined}
      onChange={onChange}
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {note?.action === "retry" && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <Button variant="outline" size="xs" onClick={engineFetch.retry}>
            Try again
          </Button>
        </div>
      )}
      {stale > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{staleLine}</span>
          <Button variant="outline" size="xs" disabled={busy} onClick={() => void reopen()}>
            Reopen windows
          </Button>
        </div>
      )}
      {ask && (
        <Modal
          title="Reopen windows to apply the engine change"
          busy={busy}
          onClose={() => setAsk(false)}
          width={420}
          footer={
            <>
              <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setAsk(false)}>
                Later
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => {
                  setAsk(false);
                  void reopen();
                }}
              >
                Reopen windows
              </button>
            </>
          }
        >
          <p>{staleLine}</p>
          <p>Reopening closes every window and opens one Home window on the new engine.</p>
        </Modal>
      )}
    </PrefToggleRow>
  );
}

// The macOS launcher (launcher_panel.py). The hotkey is RECORDED, not typed:
// click the keycap, press the combination, and `KeyboardEvent.code` becomes
// the spec — what maps to a Carbon keycode whatever the keyboard layout. The
// bind happens on the app's main thread a tick after the PUT, so the
// response's `bound` is the previous state; the row re-reads shortly after.
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"]);
const REBIND_REREAD_MS = 400;

function useRebindReread(onChange: PrefControlProps["onChange"]) {
  return useCallback(() => {
    window.setTimeout(() => {
      getPrefs().then(onChange).catch(() => undefined);
    }, REBIND_REREAD_MS);
  }, [onChange]);
}

export function LauncherHotkeyControl({ prefs, onChange }: PrefControlProps) {
  const launcher = prefs.launcher!;
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const reread = useRebindReread(onChange);

  useEffect(() => {
    if (!recording) return;
    // The live bindings are Carbon's, not the page's: with them up, the
    // combination being recorded would open the panel instead of arriving
    // here. Suspended for the recording, restored however it ends.
    postLauncherSuspend(true).catch(() => undefined);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecording(false);
        setHint(null);
        return;
      }
      if (MODIFIER_KEYS.has(e.key)) return; // wait for the key itself
      const mods: string[] = [];
      if (e.ctrlKey) mods.push("ctrl");
      if (e.altKey) mods.push("alt");
      if (e.shiftKey) mods.push("shift");
      if (e.metaKey) mods.push("cmd");
      if (!mods.length) {
        setHint("Add ⌥ ⌘ ⌃ or ⇧…");
        return;
      }
      setRecording(false);
      setHint(null);
      setPending(true);
      setError(null);
      putLauncherHotkey(mods.concat([e.code]).join("+"))
        .then((next) => {
          onChange(next);
          reread();
        })
        .catch((err) => setError((err as Error).message))
        .finally(() => setPending(false));
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      postLauncherSuspend(false).catch(() => undefined);
    };
  }, [recording, onChange, reread]);

  const unbound = launcher.bound === false;
  return (
    <SettingRow
      id="launcher-hotkey"
      status={
        unbound ? (
          <span className="settings-warn">
            Could not bind {launcher.display} — another app may own it. Pick a different shortcut.
          </span>
        ) : undefined
      }
      control={
        <Button
          variant="outline"
          className={recording ? "settings-keycap settings-keycap-rec" : "settings-keycap"}
          aria-labelledby={labelId("launcher-hotkey")}
          disabled={pending}
          onClick={() => {
            setRecording(true);
            setHint("Press keys…");
          }}
        >
          {recording ? (hint ?? "Press keys…") : launcher.display || launcher.hotkey}
        </Button>
      }
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </SettingRow>
  );
}

// THE IN-APP SEARCH'S KEY (SPEC §57), modelled on the launcher's recorder
// above. The recorder listens on the WINDOW in the capture phase — ahead of
// every document-level shortcut, the search's and ⌘T's included — so the chord
// being pressed is recorded rather than acted on. In the Mac app the
// launcher's system-wide shortcut (⌥Space) would never reach the page:
// it is suspended for the recording, as the launcher's recorder does, under
// a hold of its own (launcher.py `suspend_hold`: it neither releases a
// search's hold nor is released by one), re-asserted inside its expiry.
export function SearchHotkeyControl({ prefs, onChange }: PrefControlProps) {
  const spec = prefs.search?.hotkey || DEFAULT_SEARCH_HOTKEY;
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const launcherOn = !!prefs.launcher?.available;
  // This window hears other windows' prefs writes (the revision `prefsSuperseded` compares against). The channel
  // only: the page already holds the prefs it was given, so no second read is made for it. A write that changed
  // the search key (another window's, or the one that superseded this window's own PUT) moves this row to it: the
  // payload is that PUT's whole reply, but only its `search` is taken, onto the prefs the page holds — this row
  // follows the stored chord, nothing else on the page is touched.
  const prefsNow = useRef(prefs);
  prefsNow.current = prefs;
  useEffect(
    () =>
      onPrefsWrittenElsewhere((p) => {
        const next = p.search?.hotkey;
        if (!next || next === (prefsNow.current.search?.hotkey || DEFAULT_SEARCH_HOTKEY)) return;
        onChange({ ...prefsNow.current, search: { hotkey: next } });
      }),
    [onChange],
  );

  useEffect(() => {
    if (!recording || !launcherOn) return;
    // Taken, re-asserted and given back one request at a time, in order (platform/lib/launcher-hold).
    return holdLauncherShortcuts(launcherHolderId("recorder"));
  }, [recording, launcherOn]);

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Escape") {
        setRecording(false);
        setHint(null);
        return;
      }
      if (MODIFIER_KEYS.has(e.key)) return; // wait for the key itself
      const next = specFromEvent(e);
      if (!next) {
        // The same refusals the server makes on save, said here rather than after it.
        setHint(searchKeyRefusal(e) === "key" ? "Pick another key…" : isMac ? "Add ⌘ ⌃ or ⌥…" : "Add Ctrl or Alt…");
        return;
      }
      setRecording(false);
      setHint(null);
      setPending(true);
      setError(null);
      putSearchHotkey(next)
        .then((p) => {
          // Answered after another window's newer write was heard: that one stands.
          if (prefsSuperseded(p)) return;
          publishSearchHotkey(p.search?.hotkey);
          onChange(p);
        })
        .catch((err) => setError((err as Error).message))
        .finally(() => setPending(false));
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, onChange]);

  return (
    <SettingRow
      id="search-hotkey"
      control={
        <Button
          variant="outline"
          className={recording ? "settings-keycap settings-keycap-rec" : "settings-keycap"}
          aria-labelledby={labelId("search-hotkey")}
          disabled={pending}
          onClick={() => {
            setRecording(true);
            setHint("Press keys…");
          }}
        >
          {recording ? (hint ?? "Press keys…") : searchChordLabel(spec)}
        </Button>
      }
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </SettingRow>
  );
}

// Updates: only the background-download switch. "Check now" lives on the
// status bar's Updates chip (shell/UpdatesDock.tsx), which runs the same
// useManualUpdateCheck — a second button here
// was the same question asked in two places. A found or installing update is
// UpdateNotifier's to announce; this row only says so in its status line.
export function AutoUpdateControl({ prefs, onChange }: PrefControlProps) {
  const status = useUpdateStatus();
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void getConfig().then((c) => {
      if (!cancelled) setVersion(c.version);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // `status === null` is both "no updater on this build" and "the first
  // /api/config poll has not answered yet". The version fetch above doubles
  // as the "have we heard back at all" signal, so the not-managed line never
  // flashes on a packaged build while that first poll is in flight.
  const heard = status !== null || version !== null;
  const hasUpdater = status !== null;
  const running = version ? `Running v${version}.` : "";
  const line = !heard
    ? null
    : !hasUpdater
      ? `${running} Updates aren't managed from inside the app on this build.`.trim()
      : updateRelevant(status)
        ? `${running} ${updateLabel(status)}`.trim()
        : `${running} Check for a new version from the Updates chip in the status bar.`.trim();
  if (heard && !hasUpdater) return <SettingRow id="auto-update" status={line} />;
  return (
    <PrefToggleRow
      id="auto-update"
      // Default OFF: absence (an older server) reads as off.
      checked={prefs.update?.auto_download === true}
      put={putAutoDownloadUpdates}
      disabled={!hasUpdater}
      status={line}
      onChange={onChange}
    />
  );
}
