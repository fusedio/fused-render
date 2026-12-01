// The Agent step, on both tracks: which coding agent this app works with.
// Claude Code is no longer hard-wired; the step will pick (or install and
// sign in) one of six agents and write it as the default.
//
// STUB: the frame and a way forward only. The real step (three opening
// states, each agent's own install and sign-in, `reportStage("agent", …)`) is
// written on top of this file.
import { ContinueButton, StepFrame } from "./frame";

export function AgentStep() {
  return (
    <StepFrame title="Choose your agent" video="tasks">
      <ContinueButton />
    </StepFrame>
  );
}
