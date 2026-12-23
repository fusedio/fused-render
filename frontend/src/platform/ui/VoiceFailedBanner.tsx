// A DICTATION WHOSE WORDS NEVER CAME, directly above the box it was meant for
// (D1825): one plain line, Retry on the same recording, Dismiss. The strip a
// red chat wears (StuckBanner), in every composer with a mic, because a message
// raised elsewhere can miss the reader: the Bots page's own banner is not drawn
// in a bot's floating card. The server's error is on the line's hint.
import type { VoiceFailure } from "@platform/lib/dictation";
import { StuckBanner, StuckNotLanded } from "./StuckBanner";

export interface VoiceFailedBannerProps {
  failed: VoiceFailure | null;
  /** Rejects when the retry failed too. */
  retry: () => Promise<void>;
  dismiss: () => void;
}

export function VoiceFailedBanner({ failed, retry, dismiss }: VoiceFailedBannerProps) {
  if (!failed) return null;
  return (
    <StuckBanner
      key={failed.path}
      line={failed.line}
      detail={failed.detail}
      stamp={failed.path}
      actions={[
        {
          label: "Retry",
          busyLabel: "Retrying…",
          title: "Turn the same recording into text again",
          run: () =>
            retry().catch(() => {
              throw new StuckNotLanded(failed.line);
            }),
        },
        {
          label: "Dismiss",
          busyLabel: "Dismiss",
          run: async () => dismiss(),
        },
      ]}
    />
  );
}
