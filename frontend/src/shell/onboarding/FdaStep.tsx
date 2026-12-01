// Full Disk Access (macOS), local track.
//
// This deliberately REVERSES FdaStrip's "not at launch" rule (FdaStrip.tsx):
// the strip waits for a refused read because an unprompted whole-disk ask is
// the wrong first impression on a page. Inside a setup wizard the user has
// opted into being asked — and the silent-deny failure the strip documents
// (a backend read under Documents while the app is not frontmost gets its
// prompt suppressed and a DENY cached) is exactly what a grant here prevents.
// Both coexist: the wizard is the front door, the strip is the floor.
//
// macOS has no API to request FDA. Opening the exact Settings pane is the
// whole affordance, and the Home clip beside it is the explanation (what file
// search looks like once the grant is in). The button is live only when the
// server offers it (`config.fda` present: packaged mac app, conclusive probe);
// on a dev server it is disabled and one muted line says why (a disabled
// button shows no tooltip).
//
// State comes from platform/lib/fda.ts, the same store the strip reads, so
// this step and the strip never disagree about whether the grant landed. The
// one state this step adds a face to is `pending_relaunch`: the user turned
// Fused Render on, a fresh child of the app can read, and only a relaunch
// stands between them and the grant — so offer the relaunch instead of a
// "waiting…" line that could never finish (macOS caches the running
// process's verdict).
import { useEffect, useState } from "react";

import { openFdaSettings, type Config } from "@platform/lib/api";
import { fdaCopy, relaunchHref, pokeFda, seedFda, useFda } from "@platform/lib/fda";
import { bundleName } from "@platform/lib/flavor";

import {
  Actions,
  ContinueButton,
  KEYS,
  PrimaryButton,
  pressPrimary,
  SteadyLabel,
  StepFrame,
  TextLink,
  Tick,
  useWizard,
  Waiting,
} from "./frame";
import { reportStage } from "./progress";

export function FdaStep({ config }: { config: Config }) {
  const { next } = useWizard();
  // The wizard already holds a config: seed so the first paint is right,
  // then the shared store takes over.
  useEffect(() => seedFda(config.fda), [config.fda]);
  const live = useFda();
  // Before the store's first answer, render off the config prop synchronously:
  // an effect-time seed alone would flash the disabled "dev server" button
  // for a frame on a packaged app.
  const fda = live === undefined ? (config.fda ?? null) : live;
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const offered = fda != null;
  const granted = fda?.granted === true;
  const pending = fda?.pending_relaunch === true;
  // THE STAGE (progress.ts): granted = complete; granted-but-relaunch-pending
  // = partial; otherwise pending — including a dev server, where nothing is
  // offered but this IS a Mac with the pane. The server overrules this from
  // its own probe on every read, so the two never disagree for long.
  useEffect(() => {
    if (live === undefined && config.fda === undefined) return; // first paint, no answer yet
    const status = granted ? "complete" : pending ? "partial" : "pending";
    reportStage("fda", status, { granted, pending_relaunch: pending, offered, opened_settings: opened });
  }, [granted, pending, offered, opened, live, config.fda]);

  const open = () => {
    setError(null);
    openFdaSettings().then(
      () => {
        setOpened(true);
        pokeFda();
      },
      (e) => setError(String(e?.message || e)),
    );
  };

  if (granted || pending) {
    return (
      <StepFrame
        title="Access granted"
        video="home"
        // Pending: Enter is the relaunch link, clicked as a pointer would.
        onEnter={pending ? () => void pressPrimary() : undefined}
        keys={pending ? [{ key: "⏎", label: "relaunch" }, KEYS.go[1]] : undefined}
      >
        <div className="flex items-center gap-3">
          <Tick />
          <span>Every folder, one grant</span>
        </div>
        {pending ? (
          // A plain link — `?reason=fda`, which is NOT the update restart
          // (that one goes through platform/lib/restart-store): the OS hands
          // the deep link to the running app, which quits and respawns. This
          // tab keeps polling and flips to the plain Continue on its own.
          <Actions>
            <PrimaryButton nativeButton={false} render={<a href={relaunchHref()} />}>
              Relaunch and continue
            </PrimaryButton>
          </Actions>
        ) : (
          <Actions>
            <ContinueButton />
          </Actions>
        )}
      </StepFrame>
    );
  }

  const openLabel = `${fdaCopy().open} ↗`;
  const reopenLabel = `${fdaCopy().reopen} ↗`;
  return (
    <StepFrame
      title={`Let ${bundleName()} read your files`}
      video="home"
      // Enter opens the pane, as the button does; nothing while it is off (a
      // dev server), where "Not now" is the way on.
      onEnter={offered ? open : null}
      keys={[...(offered ? [{ key: "⏎", label: "open settings" }] : []), KEYS.go[1]]}
    >
      {/* A dev server's grant would land on the terminal that launched it. */}
      {!offered && <p className="m-0 text-[var(--ob-muted)]">Available in the installed {bundleName()} app</p>}
      <Actions>
        {/* The word changes after the first press ("… again"); the width does
            not, so Not now stays where it was. */}
        <PrimaryButton onClick={open} disabled={!offered}>
          <SteadyLabel current={opened ? reopenLabel : openLabel} all={[openLabel, reopenLabel]} />
        </PrimaryButton>
        <TextLink onClick={next}>Not now</TextLink>
      </Actions>
      {/* Once the pane is open the wait is the user's, in another window: say
          so with the ring, and the store's poll flips this screen to "Access
          granted" when the switch lands. Under the Actions row, like the
          error, so neither moves the button just pressed. */}
      {opened && offered && <Waiting>Waiting for System Settings</Waiting>}
      {error && <p className="m-0 text-[var(--destructive)]">{error}</p>}
    </StepFrame>
  );
}
