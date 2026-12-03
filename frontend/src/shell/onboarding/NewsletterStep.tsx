// The Updates step — an email for the Fused newsletter (new apps, what we
// ship next). OPTIONAL and NOT A STAGE: it never enters the progress meter
// (progress.ts counts STAGE_IDS only) and Skip walks past it like any step.
// Split frame like the rest: the right half draws the email it signs you up
// for (NewsletterPreview), addressed to whatever is in the field.
//
// The server owns the send (shell/onboarding.py `_forward_newsletter`, where
// the provider URL plugs in) and the record (`newsletter` in the snapshot),
// so a reopened wizard says "subscribed" instead of asking twice. The field is
// prefilled with the global git `user.email` when there is one.
//
// Enter is Subscribe, wherever focus is: in the field it submits the FORM
// (the wizard's own Enter stands aside while focus is in a field), anywhere
// else the frame's `onEnter` sends the same. Focus starts in the field.
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { getNewsletter, subscribeNewsletter } from "@platform/lib/api";
import { cn } from "@platform/lib/utils";

import { Actions, ContinueButton, KEYS, PrimaryButton, SteadyLabel, StepFrame, TextLink, Tick, useWizard } from "./frame";
import { NewsletterPreview } from "./NewsletterPreview";
import { setProgress, useOnboardingState } from "./progress";

// Same loose shape the server checks (onboarding.py _EMAIL_RE).
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const SUBSCRIBE = "Subscribe";
const SENDING = "Subscribing…";

export function NewsletterStep() {
  const { next } = useWizard();
  const subscribed = useOnboardingState()?.newsletter ?? null;
  const done = subscribed?.subscribed_at != null;

  const [email, setEmail] = useState("");
  const [touched, setTouched] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Prefill once, and only into an untouched, empty field.
  useEffect(() => {
    let live = true;
    getNewsletter().then(
      (n) => {
        if (!live) return;
        setEmail((cur) => cur || n.email || n.suggested || "");
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  const valid = EMAIL_RE.test(email.trim());
  const invalid = touched && email !== "" && !valid;

  const send = () => {
    setTouched(true);
    if (!valid || sending) return;
    setSending(true);
    setError(null);
    subscribeNewsletter(email.trim())
      .then((s) => setProgress(s))
      .catch((err: Error) => setError(err.message || "Couldn't subscribe. Try again."))
      .finally(() => setSending(false));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send();
  };

  // The right half's email, to the subscribed address or the one being typed
  // (only once it looks like one). Memoized: StepFrame publishes it on change.
  const to = done ? (subscribed?.email ?? "") : valid ? email.trim() : "";
  const panel = useMemo(() => <NewsletterPreview to={to} />, [to]);

  if (done) {
    return (
      <StepFrame title="Hear when new apps ship" panel={panel}>
        <div className="flex min-w-0 items-center gap-3">
          <Tick />
          <span className="truncate">Subscribed as {subscribed?.email}</span>
        </div>
        <Actions>
          <ContinueButton />
        </Actions>
      </StepFrame>
    );
  }

  return (
    <StepFrame
      title="Hear when new apps ship"
      panel={panel}
      // Subscribe's own rule: nothing while it is disabled.
      onEnter={valid && !sending ? send : null}
      keys={[
        ...(valid && !sending ? [{ key: "⏎", label: "subscribe" }] : []),
        KEYS.go[1],
      ]}
    >
      <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
        {/* The mockup's `.field`: a hairline well on a slightly lifted black.
            A plain <input> rather than the shadcn Input, whose light-theme
            chrome would fight the wizard's own palette. */}
        <input
          type="email"
          inputMode="email"
          autoComplete="email"
          placeholder="you@example.com"
          aria-label="Email address"
          data-ob-autofocus
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setError(null);
          }}
          onBlur={() => setTouched(true)}
          aria-invalid={invalid || !!error || undefined}
          disabled={sending}
          className={cn(
            "h-12 w-full rounded-xl border-0 bg-[var(--ob-panel)] px-4 text-[15px] text-[var(--ob-fg)] shadow-[inset_0_0_0_1px_var(--ob-line)] outline-none [font-family:inherit] placeholder:text-[var(--ob-faint)] focus-visible:shadow-[inset_0_0_0_1px_var(--ob-muted)] disabled:opacity-60",
            (invalid || error) && "shadow-[inset_0_0_0_1px_var(--destructive)]",
          )}
        />
        <Actions>
          {/* As wide as its longest word, so Skip stays put while it sends. */}
          <PrimaryButton type="submit" disabled={!valid || sending}>
            <SteadyLabel current={sending ? SENDING : SUBSCRIBE} all={[SUBSCRIBE, SENDING]} />
          </PrimaryButton>
          <TextLink onClick={next}>Skip</TextLink>
        </Actions>
        {/* Under the Actions row: it comes and goes as the address is typed
            (and on a failed send), and must not move Subscribe while it does. */}
        {(error || invalid) && (
          <p className="m-0 text-[var(--destructive)]" role="alert">
            {error ?? "That doesn't look like an email address."}
          </p>
        )}
      </form>
    </StepFrame>
  );
}
