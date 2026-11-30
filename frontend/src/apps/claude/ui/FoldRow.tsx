// THE ONE ROW an exchange's machinery hides behind: `Worked for 2m 10s ›`.
import { ChevronDown, ChevronRight } from "lucide-react";

export interface FoldRowProps {
  label: string;
  hint?: string | undefined;
  open: boolean;
  onToggle: () => void;
}

export function FoldRow({ label, hint, open, onToggle }: FoldRowProps) {
  return (
    <button
      type="button"
      className={"exchange-fold" + (open ? " is-open" : "")}
      aria-expanded={open}
      onClick={onToggle}
      {...(hint ? { "data-hint": hint } : {})}
    >
      <span className="exchange-fold-label">{label}</span>
      {open ? <ChevronDown className="size-3" aria-hidden="true" /> : <ChevronRight className="size-3" aria-hidden="true" />}
    </button>
  );
}

export default FoldRow;
