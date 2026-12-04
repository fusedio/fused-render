// The button beside an error whose cause the app can fix (platform/lib/fixes).
// Renders nothing for an error that names no fix, or a fix this platform does
// not offer — so a call site passes whatever it has and never branches.
import { ArrowRight } from "lucide-react";
import { Button } from "@platform/shadcn/ui/button";
import { fixOf, fixTarget, type FixId } from "@platform/lib/fixes";

export function FixButton({
  fix,
  error,
  size = "xs",
  variant = "outline",
  className,
}: {
  /** The fix id, when the caller already has it. */
  fix?: FixId | null;
  /** …or the error / job / response body that may name one. */
  error?: unknown;
  size?: "xs" | "sm" | "default";
  variant?: "outline" | "default" | "secondary" | "ghost";
  className?: string;
}) {
  const target = fixTarget(fix ?? fixOf(error));
  if (!target) return null;
  return (
    <Button
      type="button"
      size={size}
      variant={variant}
      className={className}
      title={target.title}
      onClick={(e) => {
        // It often sits inside a row that is itself a link or a click
        // target (a Community row, a chip): the fix's screen, not the row's.
        e.preventDefault();
        e.stopPropagation();
        target.open();
      }}
    >
      {target.label}
      <ArrowRight data-icon="inline-end" />
    </Button>
  );
}

export default FixButton;
