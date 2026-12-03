// The app page header's expert control (docs/experts.md, app-owned experts): one quiet button beside Share that
// opens a menu of the expert(s) this app owns. A ready one opens its chat on the Bots page; one the user deleted
// here offers Restore while the app still carries its packed file; one still installing or not on this Mac says so
// (with the server's reason when it has one). "New expert for this app" and "Use an expert you have" are the app's
// owner's alone (`owner`: a reader's or trier's copy must not get its tracked entry page edited). "Pack expert"
// writes the packed file a publish would, offered to the owner while a ready expert's original lives on this Mac and
// this folder is its home (`source`): the only place pack writes. In the header, never on the Overview tab (owner rule), and a direct `> button` of
// `.app-page-actions` so it takes the header's 36px size and folds to its icon with Share and Open
// (app-page-fit.ts). Nothing is drawn or fetched while Experts is switched off; the user's own experts (for "Use an
// expert you have") are read each time the menu opens, never on the page's mount.
import { useCallback, useEffect, useRef, useState } from "react";
import { GraduationCap, Loader2 } from "lucide-react";
import { navigateUrl } from "@platform/lib/router";
import { notify } from "@platform/lib/notifications";
import { useExpertsEnabled } from "@platform/lib/experts-flag";
import {
  listExperts,
  ownedExperts,
  packToast,
  plainReason,
  plainSentence,
  type Expert,
  type OwnedExpert,
} from "@platform/lib/experts";
import { Button } from "@platform/shadcn/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@platform/shadcn/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@platform/shadcn/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@platform/shadcn/ui/field";
import { Input } from "@platform/shadcn/ui/input";
import { Textarea } from "@platform/shadcn/ui/textarea";
import { APP_PAGE_FIT_LABEL } from "./app-page-fit";

/** What a row that is not ready says in the menu (a `missing` one with an `error` says that instead). */
const NOT_READY: Record<string, string> = {
  pending: "installing…",
  missing: "not on this Mac",
  off: "Experts is switched off",
};

// The server's own refusal as said (a name taken, an expert another app owns), ended with one full stop.
const failed = (what: string, e: unknown) => {
  const why = String((e as Error)?.message ?? "").trim().replace(/[.\s]+$/, "");
  notify({ title: why ? `Could not ${what}: ${why}.` : `Could not ${what}.`, tone: "error" });
};

/** Why a restored row is not ready: its server reason, else a plain sentence for its state. */
function notBackSentence(row: OwnedExpert | undefined, fallbackName: string): string {
  const name = row?.name?.trim() || fallbackName;
  const why = plainSentence(row?.error);
  if (why) return `${name} could not be restored. ${why}.`;
  if (row?.state === "pending") return `${name} is still being installed. It shows here once it is ready.`;
  if (row?.state === "off") return `${name} waits until Experts is switched on.`;
  return `${name} could not be restored.`;
}

export function AppExpertsControl({ dir, name, owner }: { dir: string; name: string; owner: boolean }) {
  const on = useExpertsEnabled();
  const [rows, setRows] = useState<OwnedExpert[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  // The user's own experts, read on each menu open (owner only): null until the first answers.
  const [mine, setMine] = useState<Expert[] | null>(null);
  // Latest wins: every read takes a ticket, and only the newest one's answer lands (a slow older read never paints
  // over a newer one). Bumped on unmount; the app page keys this control by `dir`, so another app is another mount
  // and an action still in flight for the old one cannot paint the new one's menu.
  const listSeq = useRef(0);
  const mineSeq = useRef(0);

  const load = useCallback(() => {
    const seq = ++listSeq.current;
    ownedExperts.list(dir).then(
      (r) => {
        if (seq !== listSeq.current) return;
        setRows(r);
        setListFailed(false);
      },
      () => {
        if (seq !== listSeq.current) return;
        setListFailed(true);
      },
    );
  }, [dir]);
  useEffect(() => {
    setRows(null);
    setListFailed(false);
    setMine(null);
    if (on) load();
    return () => {
      listSeq.current++;
      mineSeq.current++;
    };
  }, [on, load]);

  const loadMine = useCallback(() => {
    const seq = ++mineSeq.current;
    listExperts().then(
      (r) => seq === mineSeq.current && setMine(r),
      () => seq === mineSeq.current && setMine((m) => m ?? []),
    );
  }, []);

  if (!on) return null;

  const ready = (rows ?? []).filter((r) => r.state === "ready" && r.expert);
  // The server refuses any other folder too; it is never offered there.
  const canPack = owner && ready.some((r) => r.source);
  const label =
    rows && rows.length === 1 && ready.length === 1
      ? ready[0].expert!.name
      : rows && rows.length > 1
        ? "Experts"
        : "Expert";
  // An expert another app owns is that app's to lend, not this one's (the server refuses it too).
  const linkable = owner ? (mine ?? []).filter((e) => !e.app && !ready.some((r) => r.expert!.id === e.id)) : [];

  // Answers whether it went, so the New expert dialog stays open on a refusal (a name taken).
  const act = async (what: string, call: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    try {
      await call();
      return true;
    } catch (e) {
      failed(what, e);
      return false;
    } finally {
      setBusy(false);
      load();
    }
  };
  const pack = () =>
    act("pack the expert", async () => {
      notify({ title: packToast(await ownedExperts.pack(dir), name), tone: "info" });
    });
  const restore = (r: OwnedExpert) =>
    act("restore the expert", async () => {
      const res = await ownedExperts.restore(dir, r.declared);
      // The POST's own rows say how the install went; a server without them is read once more.
      const after = Array.isArray(res?.experts) ? res.experts : await ownedExperts.list(dir);
      const row = after.find((x) => x && x.declared === r.declared);
      if (row?.state !== "ready") {
        notify({
          title: notBackSentence(row, r.name?.trim() || "This app's expert"),
          tone: row?.state === "pending" ? "info" : "error",
        });
      }
    });

  const heading =
    rows === null
      ? listFailed
        ? "Could not read this app's experts."
        : "Loading…"
      : rows.length === 0
        ? "This app has no expert yet."
        : rows.length === 1
          ? "This app's expert"
          : "This app's experts";

  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          if (!open) return;
          load();
          if (owner) loadMine();
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              size="sm"
              variant="outline"
              className="app-page-experts"
              title={!ready.length && owner ? `Give ${name} an expert of its own` : `${name}'s expert`}
              aria-label={label}
            />
          }
        >
          <span className={APP_PAGE_FIT_LABEL}>{label}</span>
          {busy ? (
            <Loader2 data-icon="inline-end" className="animate-spin" />
          ) : (
            <GraduationCap data-icon="inline-end" />
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={6} className="w-auto min-w-56 max-w-80">
          {/* A label is a group's part in Base UI: outside a Group it throws. */}
          <DropdownMenuGroup>
            <DropdownMenuLabel>{heading}</DropdownMenuLabel>
            {(rows ?? []).map((r) => {
              const who = r.name?.trim() || "Its expert";
              if (r.state === "ready" && r.expert) {
                return (
                  <DropdownMenuItem
                    key={r.declared}
                    onClick={() => void navigateUrl("/bots/" + encodeURIComponent(r.expert!.id))}
                  >
                    <GraduationCap />
                    {r.expert.name}
                  </DropdownMenuItem>
                );
              }
              if (r.state === "removed" && r.packed) {
                return (
                  <DropdownMenuItem
                    key={r.declared}
                    disabled={busy}
                    title="You deleted this app's expert on this Mac. Restore installs it again from the app."
                    onClick={() => void restore(r)}
                  >
                    {r.name?.trim() ? `Restore ${r.name.trim()}` : "Restore its expert"}
                  </DropdownMenuItem>
                );
              }
              const why =
                r.state === "removed"
                  ? "deleted here, and the app no longer carries it"
                  : (r.state === "missing" && plainReason(r.error)) || NOT_READY[r.state] || NOT_READY.missing;
              return (
                <DropdownMenuItem key={r.declared} disabled className="whitespace-normal">
                  {`${who}: ${why}`}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuGroup>
          {owner && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={busy} onClick={() => setCreating(true)}>
                New expert for this app…
              </DropdownMenuItem>
              {linkable.length > 0 && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger disabled={busy}>Use an expert you have</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="w-auto min-w-48">
                    {linkable.map((e) => (
                      <DropdownMenuItem
                        key={e.id}
                        onClick={() => void act("add the expert", () => ownedExperts.link(dir, e.id))}
                      >
                        {e.name}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
            </>
          )}
          {canPack && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={busy}
                title="Writes the expert into the app as one packed file, the way a publish does. Its memory stays here."
                onClick={() => void pack()}
              >
                Pack expert
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {creating && (
        <NewAppExpertDialog
          app={name}
          onClose={() => setCreating(false)}
          onCreate={(n, about) => act("make the expert", () => ownedExperts.create(dir, n, about))}
        />
      )}
    </>
  );
}

/** "New expert for this app": the two things an expert starts from. Its face, agent and model are set later in its
 *  Settings on the Bots page; the server makes it on the default agent. */
function NewAppExpertDialog({
  app,
  onClose,
  onCreate,
}: {
  app: string;
  onClose: () => void;
  onCreate: (name: string, about: string) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [about, setAbout] = useState("");
  const [sending, setSending] = useState(false);
  const ok = !!name.trim() && !!about.trim() && !sending;
  const create = async () => {
    if (!ok) return;
    setSending(true);
    if (await onCreate(name.trim(), about.trim())) onClose();
    else setSending(false);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !sending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New expert for {app}</DialogTitle>
          <DialogDescription>
            It belongs to this app: publishing the app packs it in, and whoever installs the app gets it too.
          </DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="app-expert-name">Name</FieldLabel>
            <Input id="app-expert-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field>
            <FieldLabel htmlFor="app-expert-about">What it knows</FieldLabel>
            <Textarea
              id="app-expert-about"
              rows={3}
              placeholder={`e.g. How ${app} works and how to get the most out of it.`}
              value={about}
              onChange={(e) => setAbout(e.target.value)}
            />
          </Field>
        </FieldGroup>
        <DialogFooter>
          <Button variant="outline" disabled={sending} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!ok} onClick={() => void create()}>
            {sending ? "Making it…" : "Create expert"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
