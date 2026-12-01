// THE ONE ROW an exchange's machinery hides behind: `Worked for 2m 10s ›`.
import { ChevronDown, ChevronRight } from "lucide-react";

export interface FoldRowProps {
  label: string;
  hint?: string | undefined;
  open: boolean;
  onToggle: () => void;
  /** Claude's mark, drawn first on the row (a sibling of the button: the mark can
   *  itself be a button, and buttons do not nest). */
  lead?: React.ReactNode;
}

export function FoldRow({ label, hint, open, onToggle, lead }: FoldRowProps) {
  return (
    <div className={"exchange-fold" + (open ? " is-open" : "")}>
      {lead ?? null}
      <button
        type="button"
        className="exchange-fold-btn"
        aria-expanded={open}
        onClick={onToggle}
        {...(hint ? { "data-hint": hint } : {})}
      >
        <span className="exchange-fold-label">{label}</span>
        {open ? <ChevronDown className="size-3" aria-hidden="true" /> : <ChevronRight className="size-3" aria-hidden="true" />}
      </button>
    </div>
  );
}

export default FoldRow;
