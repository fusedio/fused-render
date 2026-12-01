// First app, the local track's last step. The Home composer as-is (it names,
// scaffolds, starts the default agent's run and navigates). That path is the
// wizard's "complete": this is the only step whose action writes anything, so
// an abandoned wizard leaves no junk. (Until 2026-10-29 the step also offered
// the showcase's local-AI apps, cloned at startup; the Community page is where
// a new user gets apps now.)
//
// `onComplete` writes the flag ONLY — it does not close the wizard. The
// wizard completes and closes on the route change the composer causes, so a
// composer `task_error` (folder made, the agent didn't start) stays readable
// in place.
//
// Solo frame, and the composer is the only control on it: it is the product.
// It owns Enter (send), so the wizard's Enter is off here. Escape is the
// wizard's finish-without-an-app; the composer's own Escape (its name prompt)
// calls preventDefault, which the wizard's listener respects.
import { HeroComposer } from "@apps/builder/HomeHero";
import { agentLabel, useAgentBackends } from "@platform/lib/agent-backends";
import { useAgentSetup } from "@platform/lib/claude-setup";
import type { ClaudeHealth } from "@platform/lib/api";

import { StepFrame, TextLink, useWizard } from "./frame";

export function FirstAppStep({
  onComplete,
}: {
  /** The wizard's Claude Code snapshot. UNUSED since the composer builds with
   *  the DEFAULT agent, whichever it is: this step reads that agent's own
   *  health below. Kept so the wizard's call site still type-checks. */
  health?: ClaudeHealth | null;
  /** The composer created a folder — real progress, flag it. */
  onComplete: () => void;
}) {
  const { finish } = useWizard();
  const catalog = useAgentBackends();

  return (
    <StepFrame
      title="Build your first app"
      keys={[
        { key: "⏎", label: "build" },
        { key: "esc", label: "finish without an app" },
      ]}
      onEnter={null}
      onEscape={() => {
        // The composer's model/agent pickers are popovers holding a
        // role="menu"; their Escape closes THEM. Still in the DOM while this
        // keydown is dispatched, so their presence is the test.
        if (document.querySelector('[role="menu"], [role="listbox"]')) return;
        finish("complete");
      }}
    >
      {/* Only once the catalog has answered: before that `default` is the
          static Claude row, and a Codex user would see a Claude warning flash.
          Keyed on the agent so its health machine starts fresh when the
          default changes (the hook seeds from the agent it was mounted for). */}
      {catalog.loaded && <AgentWarning key={catalog.default} backend={catalog.default} />}
      <div className="onboarding-composer w-full">
        <HeroComposer onCreated={onComplete} autoFocus />
      </div>
    </StepFrame>
  );
}

/** One line when the default agent cannot run yet: the folder would be made
 *  and the build would not start. Nothing while its health is unknown — a
 *  failed or pending probe is not a finding (the strip's rule). */
function AgentWarning({ backend }: { backend: string }) {
  const { goTo } = useWizard();
  const { health, loaded } = useAgentSetup(backend, false);
  if (!loaded || !health) return null;
  const ready = health.found && !health.broken && health.signed_in !== false;
  if (ready) return null;
  return (
    <p className="m-0 text-[var(--ob-muted)]" role="status">
      {agentLabel(backend)} isn&rsquo;t connected yet, so the build won&rsquo;t start.{" "}
      <TextLink onClick={() => goTo("agent")} className="inline">
        Set it up
      </TextLink>
    </p>
  );
}
