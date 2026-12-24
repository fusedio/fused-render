// THE BROWSER PROFILES' DIALOGS (D1741, SPEC BT-15): Add / Edit profile (name,
// colour, a live letter avatar), Manage profiles (a card per profile, as the
// bots' Browsers dialog draws one per browser), the Delete confirm and Copy
// sign-ins (D1744: a card's "Copy sign-ins from" row, the bots' own Row and
// select, as their "Start from a Chrome profile").
//
// THE BOTS' SHELL: the same shadcn Dialog, the one dialog shell
// (platform/ui/dialog-shell.ts, lifted from apps/bots), its card class and
// stock controls — no CSS of their own beyond the avatar and the swatches.
//
// OPENED FROM ANY DOCUMENT (`openProfileDialog`): a browser tab's page (its
// circle menu), the window's own (the + menu), Settings. Each document gets
// one root of its own on first use, so no host has to mount anything. Drawn
// in a browser tab's frame, a dialog is portaled onto that frame's <body>,
// where the occlusion scan finds it: its scrim dims the web view and the
// dialog is a hole (browser/occluders.ts).
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FolderOpen, PencilIcon, Plus, Trash2 } from "lucide-react";
import { cn } from "@platform/lib/utils";
import { BROWSER_PROFILE_COLOURS, getSigninSources } from "@platform/lib/api";
import {
  addProfile,
  copySignins,
  defaultProfileId,
  editProfile,
  makeDefaultProfile,
  preferredProfileId,
  profileById,
  profileErrorText,
  profileList,
  profilesState,
  removeProfile,
  useBrowserProfiles,
  type BrowserProfile,
  type SigninSource,
} from "@platform/lib/browser-profiles";
import { Badge } from "@platform/shadcn/ui/badge";
import { Button } from "@platform/shadcn/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@platform/shadcn/ui/dialog";
import { Input } from "@platform/shadcn/ui/input";
import { NativeSelect, NativeSelectOption } from "@platform/shadcn/ui/native-select";
import { Row, Rows } from "@apps/bots/dialogs/SettingsRow";
import { CARD_CLASS, DIALOG_CLASS, DIALOG_SIZE, FOOTER_CLASS, HEADER_CLASS, POPOVER_SIZE } from "@platform/ui/dialog-shell";
import { ProfileAvatar, profileHue } from "./ProfileAvatar";
import { closeProfileTabs, openProfileFolder, profileHost, profileTabCount } from "./profile-actions";
import { copiedText, copyConfirmText, deleteText, nameProblem, plural, PROFILE_NAME_MAX, withCopiedSites } from "./profile-lib";

/** How many "Signed in to" badges a card shows before "+N". */
const SITES_SHOWN = 6;

export type ProfileDialogReq =
  | { kind: "add"; onSaved?: (p: BrowserProfile) => void }
  | { kind: "edit"; id: string; onSaved?: (p: BrowserProfile) => void }
  | { kind: "manage" }
  | { kind: "delete"; id: string; onDeleted?: () => void };


// ---- Add / Edit --------------------------------------------------------------

function ColourSwatches({ value, onChange, labelId, disabled }: { value: string; onChange: (c: string) => void; labelId: string; disabled?: boolean }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const at = Math.max(0, BROWSER_PROFILE_COLOURS.indexOf(value as (typeof BROWSER_PROFILE_COLOURS)[number]));
  // A radio group's keys: the arrows move the pick (and the focus) along.
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const n = BROWSER_PROFILE_COLOURS.length;
    const next = (at + step + n) % n;
    onChange(BROWSER_PROFILE_COLOURS[next]);
    refs.current[next]?.focus();
  };
  return (
    <div role="radiogroup" aria-labelledby={labelId} aria-disabled={disabled || undefined} className="browser-profile-swatches" onKeyDown={onKey}>
      {BROWSER_PROFILE_COLOURS.map((c, i) => (
        <button
          key={c}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={c === value}
          aria-label={c}
          title={c}
          disabled={disabled}
          tabIndex={i === at ? 0 : -1}
          className="browser-profile-swatch"
          style={{ background: profileHue(c) }}
          onClick={() => !disabled && onChange(c)}
        />
      ))}
    </div>
  );
}

/** Add (no `profile`) or Edit one: its name, its colour, the avatar they make. */
export function ProfileFormDialog({ profile, onClose }: { profile?: BrowserProfile; onClose: (saved?: BrowserProfile) => void }) {
  const store = useBrowserProfiles();
  const others = profileList(store).filter((p) => p.id !== profile?.id);
  const [name, setName] = useState(profile?.name ?? "");
  // A new profile takes the first colour no other wears yet.
  const [colour, setColour] = useState<string>(
    () => profile?.colour ?? BROWSER_PROFILE_COLOURS.find((c) => !others.some((o) => o.colour === c)) ?? BROWSER_PROFILE_COLOURS[0],
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nameId = useId();
  const colourId = useId();
  const errorId = useId();
  const importId = useId();
  // Import sign-ins while creating (new profiles only): an optional source.
  const adding = !profile;
  const [sources, setSources] = useState<SigninSource[] | null>(null);
  const [srcKey, setSrcKey] = useState("");
  const source = sources?.find((s) => `${s.kind}:${s.id}` === srcKey) ?? null;
  // The profile has been made (Add mode) but the import failed; a retry runs
  // only the import. Name and colour are then locked — they are already saved,
  // so a later edit must not be silently dropped — and the name is not
  // re-validated against the profile we just made.
  const created = useRef<BrowserProfile | null>(null);
  const [made, setMade] = useState(false);
  useEffect(() => {
    if (!adding) return;
    let live = true;
    getSigninSources().then(
      (r) => live && setSources(Array.isArray(r?.sources) ? r.sources : []),
      () => live && setSources([]),
    );
    return () => {
      live = false;
    };
  }, [adding]);

  const save = async () => {
    if (busy) return;
    const v = name.trim().slice(0, PROFILE_NAME_MAX);
    // Skip name validation on a retry: the profile is already made, its name is
    // locked, and `others` would otherwise flag it as a duplicate of itself.
    if (!made) {
      const problem = nameProblem(v, others);
      if (problem) {
        setError(problem);
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      // Made once: a retry after an import error re-runs only the import.
      const saved =
        created.current ??
        (profile
          ? await editProfile(profile.id, { ...(v !== profile.name ? { name: v } : {}), ...(colour !== profile.colour ? { colour } : {}) })
          : await addProfile(v, colour));
      if (adding && !created.current) {
        created.current = saved;
        setMade(true); // lock name/colour: they are saved now
      }
      if (adding && source) await copySignins(saved.id, source);
      onClose(saved);
    } catch (err) {
      setError(profileErrorText(err, created.current ? "Profile made, but importing sign-ins failed." : profile ? "Couldn't save the profile." : "Couldn't add the profile."));
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent showCloseButton={false} className={cn(DIALOG_CLASS, POPOVER_SIZE)}>
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <DialogHeader className={HEADER_CLASS}>
            <DialogTitle>{profile ? "Edit profile" : "Add profile"}</DialogTitle>
            <DialogDescription>A profile keeps its own sign-ins and its own folder of sites.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4 px-6 pb-5">
            <div className="flex items-center gap-3">
              <ProfileAvatar name={name || "?"} colour={colour} size={40} />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <label htmlFor={nameId} className="text-sm font-medium">
                  Name
                </label>
                <Input
                  id={nameId}
                  value={name}
                  maxLength={PROFILE_NAME_MAX}
                  placeholder="Work"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy || made}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  onChange={(e) => {
                    setName(e.target.value);
                    setError(null);
                  }}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <span id={colourId} className="text-sm font-medium">
                Colour
              </span>
              <ColourSwatches value={colour} onChange={setColour} labelId={colourId} disabled={busy || made} />
            </div>
            {adding && (
              <div className="flex flex-col gap-1.5">
                <label htmlFor={importId} className="text-sm font-medium">
                  Import sign-ins <span className="font-normal text-muted-foreground">(optional)</span>
                </label>
                <NativeSelect
                  id={importId}
                  className="w-full"
                  value={srcKey}
                  disabled={busy || !sources?.length}
                  onChange={(e) => setSrcKey(e.target.value)}
                >
                  <NativeSelectOption value="">{sources === null ? "Loading…" : sources.length ? "Don't import — start fresh" : "No Chrome profiles or bot browsers found"}</NativeSelectOption>
                  {(sources ?? []).map((s) => (
                    <NativeSelectOption key={`${s.kind}:${s.id}`} value={`${s.kind}:${s.id}`}>
                      {s.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {source && <p className="m-0 text-[13px] text-muted-foreground">Copies the sign-ins of {source.label} into this profile. Accounts tied to one device may sign out again later.</p>}
              </div>
            )}
            {/* The line keeps its space: an error showing moves nothing. */}
            <p id={errorId} role="alert" className="m-0 -mt-2 min-h-[18px] text-[13px] leading-[18px] text-destructive">
              {error}
            </p>
          </div>
          <DialogFooter className={FOOTER_CLASS}>
            <Button type="button" variant="outline" onClick={() => onClose()} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? (made || source ? "Importing…" : "Creating…") : made ? "Retry import" : profile ? "Save" : source ? "Create & import" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---- Delete ------------------------------------------------------------------

export function DeleteProfileDialog({ profile, onClose }: { profile: BrowserProfile; onClose: (deleted: boolean) => void }) {
  const store = useBrowserProfiles();
  const last = profileList(store).length <= 1;
  const [tabs] = useState(() => profileTabCount(profile.id, defaultProfileId()));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Cancel takes the keyboard as the confirm opens (the bots' Confirm does
  // the same): Enter never deletes by accident.
  const cancelId = useId();

  const run = async () => {
    if (busy || last) return;
    // Which tabs are this profile's is read BEFORE it goes: a tab naming no
    // profile is the default's, and the default may be the one deleted.
    const def = defaultProfileId();
    setBusy(true);
    setError(null);
    // ITS TABS CLOSE FIRST (as the sign-out's do): the engine lets go of the
    // store only once no view of the profile is left. The window's host
    // closes them and then deletes, so a request from this document — which
    // may be one of those tabs — is not lost with it.
    const host = profileHost()?.browser;
    try {
      if (host?.deleteProfile) {
        await host.deleteProfile(profile.id, def);
      } else {
        closeProfileTabs(profile.id, def);
        await removeProfile(profile.id);
      }
    } catch (err) {
      setError(profileErrorText(err, "Couldn't delete the profile."));
      setBusy(false);
      return;
    }
    onClose(true);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose(false)}>
      <DialogContent
        showCloseButton={false}
        role="alertdialog"
        className={cn(DIALOG_CLASS, POPOVER_SIZE)}
        initialFocus={() => document.getElementById(cancelId)}
      >
        <DialogHeader className={HEADER_CLASS}>
          <DialogTitle>Delete &ldquo;{profile.name}&rdquo;?</DialogTitle>
          <DialogDescription className="text-foreground/90">
            {last ? "The last profile can't be deleted. Add another one first." : deleteText(profile, tabs)}
          </DialogDescription>
          {error && (
            <p role="alert" className="m-0 pt-2 text-[13px] text-destructive">
              {error}
            </p>
          )}
        </DialogHeader>
        <DialogFooter className={FOOTER_CLASS}>
          <Button id={cancelId} variant="outline" onClick={() => onClose(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => void run()} disabled={busy || last}>
            Delete
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---- Copy sign-ins (D1744, SPEC BT-18) ------------------------------------------

/** The confirm, which runs the copy itself (a headless Chrome starts and
 *  stops: seconds), busy meanwhile, the server's sentence on a refusal. */
function CopySigninsDialog({
  profile,
  source,
  onClose,
}: {
  profile: BrowserProfile;
  source: SigninSource;
  onClose: (done?: { copied: number; sites: string[] }) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cancelId = useId();

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onClose(await copySignins(profile.id, source));
    } catch (err) {
      setError(profileErrorText(err, "Couldn't copy the sign-ins."));
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        showCloseButton={false}
        role="alertdialog"
        className={cn(DIALOG_CLASS, POPOVER_SIZE)}
        initialFocus={() => document.getElementById(cancelId)}
        aria-busy={busy || undefined}
      >
        <DialogHeader className={HEADER_CLASS}>
          <DialogTitle>Copy sign-ins?</DialogTitle>
          <DialogDescription className="text-foreground/90">{copyConfirmText(source.label, profile.name)}</DialogDescription>
          {error && (
            <p role="alert" className="m-0 pt-2 text-[13px] text-destructive">
              {error}
            </p>
          )}
        </DialogHeader>
        <DialogFooter className={FOOTER_CLASS}>
          <Button id={cancelId} variant="outline" onClick={() => onClose()} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void run()} disabled={busy}>
            {busy ? "Copying…" : "Copy"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---- Manage --------------------------------------------------------------------

function ProfileCard({
  p,
  last,
  isDefault,
  sources,
  copied,
  onEdit,
  onDelete,
  onCopy,
}: {
  p: BrowserProfile;
  last: boolean;
  /** The one new tabs open in (D1830). */
  isDefault: boolean;
  /** Where sign-ins can be copied from; null while they are read. */
  sources: SigninSource[] | null;
  /** The last copy into this profile, while the dialog is up. */
  copied?: { copied: number; sites: string[] };
  onEdit: () => void;
  onDelete: () => void;
  onCopy: (source: SigninSource) => void;
}) {
  // A copy's sites show at once: the server reads them off the store on
  // disk, which the engine writes a little later.
  const signedIn = withCopiedSites(p.sites, copied?.sites);
  const sites = signedIn.slice(0, SITES_SHOWN);
  // `sites` = the signed-in labels; `site_count` = site files (another count).
  const more = Math.max(0, signedIn.length - sites.length);
  const selectId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const makeDefault = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await makeDefaultProfile(p.id);
    } catch (err) {
      setError(profileErrorText(err, "Couldn't change the default profile."));
    }
    setBusy(false);
  };
  const counts = [plural(p.site_count, "site"), ...(typeof p.chat_count === "number" ? [plural(p.chat_count, "chat")] : [])].join(" · ");
  return (
    <section className={CARD_CLASS} data-profile={p.id} aria-label={p.name}>
      <div className="flex min-w-0 items-center gap-3">
        <ProfileAvatar name={p.name} colour={p.colour} size={32} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[15px] font-medium text-foreground">{p.name}</span>
          <span className="text-[13px] text-muted-foreground">{p.missing ? "Folder not found" : counts}</span>
        </div>
        {/* Nothing to choose between with one profile. */}
        {!last &&
          (isDefault ? (
            <Badge variant="secondary" title="New tabs open in this profile">
              Default
            </Badge>
          ) : (
            <Button variant="outline" size="sm" onClick={() => void makeDefault()} aria-busy={busy || undefined} title="New tabs open in this profile" aria-label={`Make ${p.name} the default`}>
              Make default
            </Button>
          ))}
      </div>
      {error && (
        <p role="alert" className="m-0 text-[13px] text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] text-muted-foreground">Signed in to</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {sites.length ? (
            <>
              {sites.map((s) => (
                <Badge key={s} variant="secondary">
                  {s}
                </Badge>
              ))}
              {more > 0 && <span className="text-[13px] text-muted-foreground">+{more}</span>}
            </>
          ) : (
            <span className="text-[13px] text-muted-foreground">Nowhere yet</span>
          )}
        </div>
      </div>
      <Rows>
        <Row
          stack
          title="Copy sign-ins from"
          text="Adds the sign-ins of one of your Chrome profiles or a bot's browser. Accounts tied to one device may sign out again later."
          htmlFor={selectId}
        >
          <NativeSelect
            className="w-full"
            id={selectId}
            value=""
            disabled={p.missing || !sources?.length}
            onChange={(e) => {
              const src = sources?.find((s) => `${s.kind}:${s.id}` === e.target.value);
              if (src) onCopy(src);
            }}
          >
            <NativeSelectOption value="">{sources === null ? "Loading…" : sources.length ? "Pick where from…" : "No Chrome profiles or bot browsers found"}</NativeSelectOption>
            {(sources ?? []).map((s) => (
              <NativeSelectOption key={`${s.kind}:${s.id}`} value={`${s.kind}:${s.id}`}>
                {s.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {copied && (
            <p role="status" className="m-0 text-[13px] text-muted-foreground">
              {copiedText(copied.copied, p.name)}
            </p>
          )}
        </Row>
      </Rows>
      <div className="mt-auto flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={onEdit} aria-label={`Edit ${p.name}`}>
          <PencilIcon aria-hidden="true" />
          Edit
        </Button>
        <Button variant="outline" size="sm" onClick={() => openProfileFolder(p.path)} disabled={p.missing} aria-label={`Open the folder of ${p.name}`}>
          <FolderOpen aria-hidden="true" />
          Open folder
        </Button>
        <Button
          className="ml-auto"
          variant="destructive"
          size="sm"
          onClick={onDelete}
          disabled={last}
          title={last ? "The last profile can't be deleted" : undefined}
          aria-label={`Delete ${p.name}`}
        >
          <Trash2 aria-hidden="true" />
          Delete
        </Button>
      </div>
    </section>
  );
}

export function ManageProfilesDialog({ onClose }: { onClose: () => void }) {
  const store = useBrowserProfiles();
  const list = profileList(store);
  // One dialog over this one at a time: Add, Edit, Delete or Copy sign-ins.
  const [over, setOver] = useState<
    { kind: "add" } | { kind: "edit" | "delete"; id: string } | { kind: "copy"; id: string; source: SigninSource } | null
  >(null);
  const target = over && over.kind !== "add" ? profileById(over.id, store) : null;
  const [sources, setSources] = useState<SigninSource[] | null>(null);
  const [copied, setCopied] = useState<Record<string, { copied: number; sites: string[] }>>({});
  useEffect(() => {
    let live = true;
    getSigninSources().then(
      (r) => live && setSources(Array.isArray(r?.sources) ? r.sources : []),
      () => live && setSources([]),
    );
    return () => {
      live = false;
    };
  }, []);

  return (
    <Dialog open onOpenChange={(open) => !open && !over && onClose()}>
      <DialogContent showCloseButton={false} className={cn(DIALOG_CLASS, DIALOG_SIZE)}>
        <DialogHeader className={HEADER_CLASS}>
          <DialogTitle>Manage profiles</DialogTitle>
          <DialogDescription>Each profile keeps its own sign-ins. Its folder holds a file for every site you visit in it.</DialogDescription>
        </DialogHeader>
        <div className="browser-profile-cards min-h-0 flex-1 overflow-y-auto px-6 pb-5">
          {store.status === "loading" || store.status === "idle" ? (
            <p className="m-0 text-sm text-muted-foreground">Loading…</p>
          ) : (
            <>
              {list.map((p) => (
                <ProfileCard
                  key={p.id}
                  p={p}
                  last={list.length <= 1}
                  isDefault={p.id === preferredProfileId(store)}
                  sources={sources}
                  copied={copied[p.id]}
                  onEdit={() => setOver({ kind: "edit", id: p.id })}
                  onDelete={() => setOver({ kind: "delete", id: p.id })}
                  onCopy={(source) => setOver({ kind: "copy", id: p.id, source })}
                />
              ))}
              <button
                type="button"
                className={cn(CARD_CLASS, "min-h-32 cursor-pointer items-center justify-center border-dashed text-sm text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground")}
                onClick={() => setOver({ kind: "add" })}
              >
                <Plus aria-hidden="true" />
                Add profile
              </button>
            </>
          )}
        </div>
        <DialogFooter className={FOOTER_CLASS}>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
        {over?.kind === "add" && <ProfileFormDialog onClose={() => setOver(null)} />}
        {over?.kind === "edit" && target && <ProfileFormDialog profile={target} onClose={() => setOver(null)} />}
        {over?.kind === "delete" && target && <DeleteProfileDialog profile={target} onClose={() => setOver(null)} />}
        {over?.kind === "copy" && target && (
          <CopySigninsDialog
            profile={target}
            source={over.source}
            onClose={(done) => {
              if (done) setCopied((c) => ({ ...c, [target.id]: done }));
              setOver(null);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

// ---- the opener ---------------------------------------------------------------

let root: Root | null = null;
let rootDoc: Document | null = null;
let seq = 0;

function DialogSlot({ req, onDone }: { req: ProfileDialogReq; onDone: () => void }) {
  const store = useBrowserProfiles();
  if (req.kind === "manage") return <ManageProfilesDialog onClose={onDone} />;
  if (req.kind === "add")
    return (
      <ProfileFormDialog
        onClose={(saved) => {
          onDone();
          if (saved) req.onSaved?.(saved);
        }}
      />
    );
  const p = profileById(req.id, store);
  // Gone meanwhile (another window deleted it): nothing to show.
  if (!p) {
    if (store.status === "ready" || store.status === "off") queueMicrotask(onDone);
    return null;
  }
  if (req.kind === "edit")
    return (
      <ProfileFormDialog
        profile={p}
        onClose={(saved) => {
          onDone();
          if (saved) req.onSaved?.(saved);
        }}
      />
    );
  return (
    <DeleteProfileDialog
      profile={p}
      onClose={(deleted) => {
        onDone();
        if (deleted) req.onDeleted?.();
      }}
    />
  );
}

/** Open one of the profile dialogs in THIS document (a new request replaces
 *  one still up). */
export function openProfileDialog(req: ProfileDialogReq): void {
  if (typeof document === "undefined" || !document.body) return;
  void profilesState();
  if (!root || rootDoc !== document) {
    const el = document.createElement("div");
    el.setAttribute("data-browser-profile-dialogs", "");
    // No box of its own: the dialogs portal onto <body> by themselves.
    el.style.display = "contents";
    document.body.appendChild(el);
    root = createRoot(el);
    rootDoc = document;
  }
  const key = ++seq;
  const done = () => {
    if (key === seq) root?.render(null);
  };
  root.render(<DialogSlot key={key} req={req} onDone={done} />);
}
