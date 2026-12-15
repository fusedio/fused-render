// A workbench's setup link handed to the wizard before its Sign in step is on
// screen (OnboardingWizard takes it at any step and moves there). The step is
// a lazy chunk, so the link waits here, outside it, for the step's first
// render to read (SignInStep opens its Add dialog on it). One link at most:
// a newer one replaces it.
let pending: string | null = null;

export function stashSetupLink(setup: string): void {
  pending = setup;
}

/** The link waiting, left in place: read in a state initializer, which a
 *  strict-mode render may run twice. `clearSetupLink` once mounted. */
export function peekSetupLink(): string | null {
  return pending;
}

export function clearSetupLink(): void {
  pending = null;
}
