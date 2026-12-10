// A field's or setting's help, behind an ⓘ beside its label. Lives in
// platform (not shell/settings, where it started) so an app's own form — the
// Canvases deployment dialog — can use the same ⓘ the Preferences rows do.
// Styles: `.settings-help` / `.settings-help-pop` in styles/preferences.css.
import type { ReactNode } from "react";
import { Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";

/** The help says what a thing does only to the reader who asks (2026-11-20:
 *  a line of help under every row was too much at once). Opens on hover AND
 *  on click, tap or Enter — a hover-only ⓘ "looked disabled and said
 *  nothing" (Akshil, 2026-10-20) — and the icon brightens under the pointer
 *  so it reads as something to press. */
export function SettingHelp({ label, text }: { label: string; text: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={250}
        closeDelay={100}
        className="settings-help"
        aria-label={`About ${label}`}
      >
        <Info aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="settings-help-pop">
        {text}
      </PopoverContent>
    </Popover>
  );
}
