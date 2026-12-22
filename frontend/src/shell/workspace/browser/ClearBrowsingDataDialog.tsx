// CLEAR BROWSING DATA, FOR ONE PROFILE (D1743, SPEC §58 BT-17; Chrome's dialog,
// cut to what the engine can do): the profile's browsing history by time
// range, and — a separate plain action, all time only — "Sign out everywhere
// and clear site data", which closes the profile's tabs and then has the
// server drop its engine store (the engine has no call to clear cookies by
// date). The profile itself, its folder and its chats stay.
//
// The bots' dialog shell (platform/ui/dialog-shell.ts), as the profile
// dialogs wear it; stock shadcn controls, no CSS of its own.
import { useId, useState } from "react";
import { clearBrowserHistory, resetBrowserProfileStore } from "@platform/lib/api";
import { defaultProfileId, profileErrorText, type BrowserProfile } from "@platform/lib/browser-profiles";
import { cn } from "@platform/lib/utils";
import { Button } from "@platform/shadcn/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@platform/shadcn/ui/dialog";
import { Label } from "@platform/shadcn/ui/label";
import { RadioGroup, RadioGroupItem } from "@platform/shadcn/ui/radio-group";
import { DIALOG_CLASS, FOOTER_CLASS, HEADER_CLASS, POPOVER_SIZE } from "@platform/ui/dialog-shell";
import { closeProfileTabs, profileTabCount } from "./profile-actions";
import { plural } from "./profile-lib";
import { CLEAR_RANGES, sinceOf, type ClearRange } from "./history-lib";

export type ClearOutcome = { kind: "history"; removed: number } | { kind: "signout"; store: "removed" | "pending" };

export function ClearBrowsingDataDialog({ profile, onClose }: { profile: BrowserProfile; onClose: (done?: ClearOutcome) => void }) {
  const [range, setRange] = useState<ClearRange>("hour");
  const [busy, setBusy] = useState<null | "history" | "signout">(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const labelId = useId();
  const tabs = profileTabCount(profile.id, defaultProfileId());

  const clearHistory = async () => {
    if (busy) return;
    setBusy("history");
    setError(null);
    try {
      const r = await clearBrowserHistory(profile.id, sinceOf(range, Date.now() / 1000));
      onClose({ kind: "history", removed: r.removed });
    } catch (err) {
      setError(profileErrorText(err, "Couldn't clear the history."));
      setBusy(null);
    }
  };

  const signOut = async () => {
    if (busy) return;
    setBusy("signout");
    setError(null);
    // The tabs go first: the engine lets go of the store only once no view
    // of the profile is left (the server waits a moment for them to close).
    closeProfileTabs(profile.id, defaultProfileId());
    try {
      const r = await resetBrowserProfileStore(profile.id);
      onClose({ kind: "signout", store: r.store });
    } catch (err) {
      setError(profileErrorText(err, "Couldn't clear the sign-ins."));
      setBusy(null);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent showCloseButton={false} className={cn(DIALOG_CLASS, POPOVER_SIZE, "max-h-[90vh]")} aria-label="Clear browsing data">
        <DialogHeader className={HEADER_CLASS}>
          <DialogTitle>Clear browsing data</DialogTitle>
          <DialogDescription>Only in {profile.name}. Its folder and its chats stay.</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-5 overflow-y-auto px-6 pb-5">
          <section className="flex flex-col gap-3" aria-labelledby={labelId}>
            <span id={labelId} className="text-sm font-medium text-foreground">
              Browsing history
            </span>
            <RadioGroup value={range} onValueChange={(v) => setRange(v as ClearRange)} aria-labelledby={labelId} className="gap-2.5">
              {CLEAR_RANGES.map((r) => (
                <Label key={r.id} className="flex cursor-pointer items-center gap-2.5 text-[13px] font-normal">
                  <RadioGroupItem value={r.id} />
                  {r.label}
                </Label>
              ))}
            </RadioGroup>
            <div>
              <Button onClick={() => void clearHistory()} disabled={!!busy}>
                Clear history
              </Button>
            </div>
          </section>
          <section className="flex flex-col gap-2 border-t border-foreground/10 pt-4" aria-label="Sign-ins and site data">
            <span className="text-sm font-medium text-foreground">Sign-ins and site data</span>
            <p className="m-0 text-[13px] text-muted-foreground">
              Signs you out of every site in {profile.name} and clears their site data and any voices remembered from calls, for all time.
              {tabs > 0 ? ` Closes ${plural(tabs, "tab")} of ${profile.name} first.` : ""}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {confirming ? (
                <>
                  <Button variant="destructive" onClick={() => void signOut()} disabled={!!busy}>
                    Sign out and clear
                  </Button>
                  <Button variant="outline" onClick={() => setConfirming(false)} disabled={!!busy}>
                    Keep sign-ins
                  </Button>
                </>
              ) : (
                <Button variant="outline" onClick={() => setConfirming(true)} disabled={!!busy}>
                  Sign out everywhere and clear site data
                </Button>
              )}
            </div>
          </section>
          {error && (
            <p role="alert" className="m-0 text-[13px] text-destructive">
              {error}
            </p>
          )}
        </div>
        <DialogFooter className={FOOTER_CLASS}>
          <Button variant="outline" onClick={() => onClose()} disabled={!!busy}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
