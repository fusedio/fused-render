// Preferences › Experimental flags › Browser profiles: the profiles browser tabs sign in
// with. Each profile line: its name (rename in place), the sites it is signed
// in to, its open tabs, encrypt at rest, which agents may use it, and delete.
// Access is default-deny: an agent drives a profile's tabs only when it is
// ticked here (the server enforces it; this is only the editor).
import { useCallback, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@platform/shadcn/ui/button";
import { Checkbox } from "@platform/shadcn/ui/checkbox";
import { Input } from "@platform/shadcn/ui/input";
import { Switch } from "@platform/shadcn/ui/switch";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { Modal } from "@platform/ui/modal/Modal";
import { useExperts } from "@platform/lib/experts";
import {
  createProfile,
  deleteProfile,
  FIRST_PROFILE_NAME,
  listProfiles,
  setProfileGrants,
  updateProfile,
  type BrowserProfile,
} from "@apps/browser/api";
import { anyTaskGranted, everyExpertGranted, expertGranted, grantsWith, tabsOpenLine } from "@apps/browser/browser-lib";
import { SettingRow, type PrefControlProps } from "./SettingRow";

export function BrowserProfilesControl(_: PrefControlProps) {
  const [profiles, setProfiles] = useState<BrowserProfile[] | null>(null);
  // Whether a tab can open here: the empty state's "your first browser tab makes one" is true only then.
  const [canOpen, setCanOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<BrowserProfile | null>(null);
  const experts = useExperts();

  const keep = useRef<HTMLButtonElement | null>(null);

  // `clear`: a read of its own clears the banner; the read after a write must not, or a refused write (a seal that
  // failed, a rename refused) flashes its error for one frame and is gone.
  const reload = useCallback(async (clear = true) => {
    try {
      const r = await listProfiles();
      setProfiles(r.profiles);
      setCanOpen(r.engine.usable);
      if (clear) setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // One write, then a fresh read: the server is the record (a rename can be
  // refused, a grant normalised), so the rows never show a guess.
  const write = async (job: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await job();
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      await reload(false);
      setBusy(false);
    }
  };

  const add = () => {
    const taken = new Set((profiles ?? []).map((p) => p.name));
    let name = (profiles ?? []).length === 0 ? FIRST_PROFILE_NAME : "New profile";
    for (let n = 2; taken.has(name); n++) name = `New profile ${n}`;
    void write(() => createProfile(name));
  };

  const remove = async (p: BrowserProfile) => {
    await write(() => deleteProfile(p.id));
    setConfirm(null);
  };

  return (
    <SettingRow
      id="browser-profiles"
      control={
        <Button variant="outline" size="sm" disabled={busy} onClick={add}>
          <Plus aria-hidden="true" />
          New profile
        </Button>
      }
    >
      <div className="settings-subrow">
        <span className="settings-subrow-main">Agents get no access to a profile unless you allow them below.</span>
      </div>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {profiles === null && !error && (
        <div className="settings-subrow">
          <span className="settings-subrow-main">Loading…</span>
        </div>
      )}
      {profiles?.length === 0 && (
        <div className="settings-subrow">
          <span className="settings-subrow-main">{canOpen ? "No profiles yet. Your first browser tab makes one." : "No profiles yet."}</span>
        </div>
      )}
      {profiles?.map((p) => (
        <ProfileLine
          key={p.id}
          profile={p}
          experts={experts}
          busy={busy}
          onRename={(name) => void write(() => updateProfile(p.id, { name }))}
          onEncrypt={(encrypt) => void write(() => updateProfile(p.id, { encrypt }))}
          onGrants={(grants) => void write(() => setProfileGrants(p.id, grants))}
          onDelete={() => setConfirm(p)}
        />
      ))}
      {confirm && (
        <Modal
          title={`Delete ${confirm.name}?`}
          busy={busy}
          onClose={() => setConfirm(null)}
          width={400}
          // The safe answer first: Enter on a just-opened delete dialog must not delete.
          initialFocus={keep}
          footer={
            <>
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void remove(confirm)}>
                Delete profile
              </button>
              <button ref={keep} type="button" className="btn btn-primary" disabled={busy} onClick={() => setConfirm(null)}>
                Keep it
              </button>
            </>
          }
        >
          <p>Its cookies, sign-ins and history are removed from this computer. This cannot be undone.</p>
        </Modal>
      )}
    </SettingRow>
  );
}

function ProfileLine({
  profile: p,
  experts,
  busy,
  onRename,
  onEncrypt,
  onGrants,
  onDelete,
}: {
  profile: BrowserProfile;
  experts: readonly { id: string; name: string }[];
  busy: boolean;
  onRename: (name: string) => void;
  onEncrypt: (on: boolean) => void;
  onGrants: (grants: BrowserProfile["grants"]) => void;
  onDelete: () => void;
}) {
  const [name, setName] = useState(p.name);
  useEffect(() => setName(p.name), [p.name]);
  const commit = () => {
    const next = name.trim();
    if (!next) setName(p.name);
    else if (next !== p.name) onRename(next);
  };
  const sites = p.sites ?? [];
  const encryptId = `browser-profile-encrypt-${p.id}`;
  const anyTaskId = `browser-profile-anytask-${p.id}`;
  const everyExpertId = `browser-profile-everyexpert-${p.id}`;
  const everyExpert = everyExpertGranted(p.grants);

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3" data-browser-profile={p.id}>
      <div className="settings-subrow">
        <span className="settings-subrow-main flex items-center gap-2">
          <Input
            aria-label="Profile name"
            className="h-7 max-w-56"
            value={name}
            disabled={busy}
            onChange={(e) => setName(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") {
                setName(p.name);
                (e.target as HTMLInputElement).blur();
              }
            }}
          />
          <span>{tabsOpenLine(p.open_count)}</span>
        </span>
        <span title={p.open_count > 0 ? "Close its tabs first" : undefined} className="inline-flex">
          <Button variant="ghost" size="sm" disabled={busy || p.open_count > 0} onClick={onDelete}>
            Delete
          </Button>
        </span>
      </div>
      <div className="settings-subrow">
        <span className="settings-subrow-main">
          {sites.length > 0 ? (
            <>
              Signed in to <b>{sites.join(", ")}</b>
            </>
          ) : (
            "Not signed in to any sites yet"
          )}
        </span>
      </div>
      <div className="settings-subrow">
        <label className="settings-subrow-main" htmlFor={encryptId}>
          <b>Encrypt at rest</b> — locked on disk once its last tab closes; opening a tab unlocks it.
        </label>
        <Switch
          id={encryptId}
          className="settings-switch"
          checked={p.encrypt}
          disabled={busy}
          onCheckedChange={(c) => onEncrypt(!!c)}
        />
      </div>
      <div className="settings-subrow">
        <label className="settings-subrow-main" htmlFor={anyTaskId}>
          <b>Any task</b> may use this profile
        </label>
        <Switch
          id={anyTaskId}
          className="settings-switch"
          checked={anyTaskGranted(p.grants)}
          disabled={busy}
          onCheckedChange={(c) => onGrants(grantsWith(p.grants, { anyTask: !!c }))}
        />
      </div>
      {everyExpert ? (
        // EVERY EXPERT (`{kind:"expert",id:"*"}`, set through the API): one switch, the truth. Per-expert ticks would all
        // read on and none could be turned off while it stands.
        <div className="settings-subrow">
          <label className="settings-subrow-main" htmlFor={everyExpertId}>
            <b>Every expert</b> may use this profile
          </label>
          <Switch
            id={everyExpertId}
            className="settings-switch"
            checked
            disabled={busy}
            onCheckedChange={(c) => onGrants(grantsWith(p.grants, { anyExpert: !!c }))}
          />
        </div>
      ) : (
        <div className="settings-subrow">
          <span className="settings-subrow-main">
            {experts.length === 0 ? (
              "No experts to allow yet."
            ) : (
              <span className="flex flex-wrap gap-x-4 gap-y-1.5" role="group" aria-label="Experts allowed to use this profile">
                <span>Experts allowed:</span>
                {experts.map((x) => (
                  <label key={x.id} className="inline-flex items-center gap-1.5">
                    <Checkbox
                      checked={expertGranted(p.grants, x.id)}
                      disabled={busy}
                      onCheckedChange={(c) => onGrants(grantsWith(p.grants, { expert: x.id, on: !!c }))}
                    />
                    {x.name}
                  </label>
                ))}
              </span>
            )}
          </span>
        </div>
      )}
    </div>
  );
}
