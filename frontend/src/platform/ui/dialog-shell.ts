// The one shadcn dialog shell the bots' dialogs wear (owner, 2026-10-09: "all are same size as the settings modal, use
// same shadcn style language and organisation principles"), lifted here from apps/bots/dialogs/shell.ts so the shell's
// own dialogs (the browser profiles', D1741) wear it too without importing an app. The surface per theme is
// `.bots-dialog` in styles/dialogs.css; the ring, the type and every control are stock shadcn. DIALOG_SIZE is the
// Settings box, 880 wide and min(760px, 90vh) tall, FIXED: a list filling or a search emptying never resizes the
// dialog. The page dialogs take it; the pop-overs (a confirm, a short form) are content-height on the same skin
// (`POPOVER_SIZE`). A dialog that needs a third size is a review flag.
export const DIALOG_CLASS = "bots-dialog gap-0 overflow-hidden p-0";
export const DIALOG_SIZE = "flex h-[min(760px,90vh)] flex-col sm:max-w-[880px]";
/** The content-height size of the confirm (apps/bots Confirm) and the short forms. */
export const POPOVER_SIZE = "flex flex-col sm:max-w-[420px]";
export const HEADER_CLASS = "shrink-0 gap-1 px-6 pt-5 pb-4";
export const FOOTER_CLASS = "mx-0 mb-0 shrink-0 rounded-b-xl border-t border-foreground/10 bg-foreground/[0.03] px-6 py-4";
/** A list card inside a dialog (the Browsers cards, a playbook, a routine, a browser profile). */
export const CARD_CLASS = "flex flex-col gap-3 rounded-xl border border-foreground/10 bg-foreground/[0.02] p-4";
