// Thinking as a quiet row (Part 2b): the Brain icon and the FIRST LINE of the
// thought, so the row says what it was about; the whole trace opens beneath.
import { memo } from "react";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/shadcn/ui/collapsible";
import { cn } from "@platform/lib/utils";

import { ChevronRight } from "lucide-react";

import { thinkingRowLabel } from "../protocol/summaries";
import { useCardOpen } from "./cardPolicy";
import { MarkdownView } from "./MarkdownView";
import { RowIcon } from "./rowIcons";

export interface ThinkingViewProps {
  text: string;
  /** Collapse-policy key (cardPolicy.cardKey) — position-based, since a
   *  thinking segment carries no id. */
  cardKey: string;
  /** The muted clock, on the first row of a run of rows. */
  stamp?: string;
}

/** MEMOIZED beside `ToolChip`: a thinking block is prose through the markdown
 *  funnel, and a settled one never changes. */
export const ThinkingView = memo(function ThinkingView({ text, cardKey, stamp }: ThinkingViewProps) {
  const [open, toggle] = useCardOpen(cardKey);
  return (
    <Collapsible open={open} onOpenChange={toggle} className={cn("thinking", open && "is-open")}>
      <CollapsibleTrigger className="thinking-summary toolrow">
        <RowIcon kind="thinking" />
        <span className="row-label">{thinkingRowLabel(text, true)}</span>
        {stamp ? <span className="row-stamp">{stamp}</span> : null}
        <ChevronRight className="row-chev size-3" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent className="thinking-body">
        <MarkdownView text={text} />
      </CollapsibleContent>
    </Collapsible>
  );
});

export default ThinkingView;
