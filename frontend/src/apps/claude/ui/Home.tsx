// The landing view: the headline, the big composer card and the three lists
// (T:4215-4331, inventory 05 §B). `#chat.home` hides the topbar, the transcript,
// the chat composer, Back and the footnote; this is what stands in their place.
import { useMemo } from "react";
import "../styles/home.css";
import type { Task } from "@platform/lib/api";
import type { HomeSplit } from "@shell/claude-rail/claude-rail-lib";
import { HomeCard, type HomeCardProps } from "./HomeCard";
import { Lists } from "./Lists";
import type { QuickAction } from "./quick-actions";
import { useLandingReads } from "./useLandingReads";

export interface HomeProps extends HomeCardProps {
  /** The chats about this target, as TASKS — see `Lists`' own prop. */
  recent: Task[] | null;
  /** The panel home's two sections (D1682; ClaudeChat `split`) and the rows
   *  they are cut from — this target's and the second pane's. */
  split?: HomeSplit | null;
  splitRows?: Task[] | null;
  /** A recent row on THIS target becomes the current session in place. */
  onOpenSession(sessionId: string): void;
  /** …and a DRAFT row of either kind fills THIS card's composer with its words
   *  and goes nowhere at all (`Lists`' own prop carries the rule). */
  onFillDraft?(task: Task): void;
  /** Rows dim and go inert while a comment mode holds the reader (PR3). */
  listsDisabled?: boolean;
  /** T:19078 `snapInvalidate` — bumped by the chat every time a run ends, so a
   *  turn that edited the file leaves a stale checkpoint chain behind it rather
   *  than a cached one (`useSnapshots`'s third argument). */
  snapInvalidation?: unknown;
  /** The key of the Upcoming draft the composer holds — that row is not drawn
   *  in the list under it (Akshil, 2026-09-17: "never create a list item for a
   *  draft I already have in the composer"). */
  heldKey?: string | null;
  /** One-tap prompts above the lists (on a web tab, D1745): each starts a
   *  chat here with its prompt, as a send from the card would. */
  quickActions?: readonly QuickAction[];
}

export function Home({
  recent,
  split = null,
  splitRows = null,
  onOpenSession,
  onFillDraft,
  listsDisabled,
  snapInvalidation,
  heldKey,
  quickActions,
  ...cardProps
}: HomeProps) {
  // The list draws the split's rows when there is one (D1682), less the held
  // draft either way.
  const listed = split ? splitRows : recent;
  const shown = useMemo(
    () => (listed && heldKey ? listed.filter((t) => t.key !== heldKey) : listed),
    [listed, heldKey],
  );
  // BOTH READS LIVE HERE, not threaded down from the chat: they are the landing
  // view's own facts, T makes them on every path ONTO this view (`loadArtifacts`
  // / `mountSnapshots` are called from boot AND from Back), and a mount of this
  // component is exactly that path. Nothing in the transcript wants either
  // answer, so nothing above needs to hold them.
  //
  // ONE ORDERING OWNER over the two of them (P4-14): T runs the three landing
  // reads in a stated sequence and native had fired them as independent effects
  // on one commit. `useLandingReads` is that sequence — see its module note.
  const { artifacts, snaps } = useLandingReads(
    cardProps.file,
    recent,
    snapInvalidation,
  );

  return (
    <div className="c-home">
      {/* NO CONTROL ROW OF ITS OWN (P2-1). The landing used to draw one here
          just to hold the ⋮; T has a single `#anntools` strip above BOTH views
          carrying the preview seats and the menu together (T:3934-4010), and
          `#chat.home #topbar` hides only the identity line on this view — so the
          row is `ClaudeChat`'s and this column starts at the card. The 40px the
          strip occupies is still above us, which is what puts this column where
          :1777 puts it. */}
      {/* The scroller does not swallow the strip above it: that row is chrome
          and must not slide away under the lists. */}
      <div className="c-home-scroll">
        {/* One 32px of air at the bottom of the column, one margin per block
            inside it (T:3245-3252). */}
        <div className="c-home-inner">
          <HomeCard {...cardProps} heldKey={heldKey ?? null} />
          {quickActions && quickActions.length > 0 && (
            // The lists' own heading and frame, its rows the frame's own row
            // buttons: no new look.
            <div className="c-lists">
              <div className="c-list-panel">
                <div className="c-head">
                  <span>Quick actions</span>
                </div>
                <div className="tasks-list-frame">
                  {quickActions.map((a) => (
                    <button
                      key={a.label}
                      type="button"
                      className="tasks-group-more"
                      disabled={listsDisabled || cardProps.blocked}
                      onClick={() =>
                        cardProps.onSend(a.prompt, {
                          model: cardProps.controls.model,
                          effort: cardProps.controls.effort,
                          permission: cardProps.controls.permission,
                        })
                      }
                    >
                      {a.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
          <Lists
            file={cardProps.file}
            recent={shown}
            split={split}
            artifacts={artifacts}
            snaps={snaps}
            onOpen={onOpenSession}
            {...(onFillDraft ? { onFillDraft } : {})}
            onNavigate={cardProps.onNavigate}
            disabled={listsDisabled}
          />
        </div>
      </div>
    </div>
  );
}
