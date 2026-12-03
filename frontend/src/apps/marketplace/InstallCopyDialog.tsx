// "Install as a copy…" — the `.fused` install page's ⋯ action for a file whose
// app is already installed (or whose name is taken by another app): the file
// installs as a NEW app at `app/<slug(name)>`, beside the copy there, with its
// own app id and the typed name as its title (POST /api/appfile/install/copy).
//
// One field, like NewCanvasDialog: the title is its label, the folder it lands
// in is a tag in the footer, and the one rule worth a line — the copy is on
// its own from now on — sits under the field.

import { useRef, useState } from "react";
import { Modal } from "@platform/ui/modal/Modal";

/** `appfile._slug`, client side: the folder name the server will use. */
export function copySlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function ruleError(name: string): string | null {
  if (!name) return "Enter a name.";
  if (name.length > 80) return "Keep the name under 80 characters.";
  if (!copySlug(name)) return "Use at least one letter or digit.";
  return null;
}

export function InstallCopyDialog({
  appName,
  takenSlug,
  onInstall,
  onClose,
}: {
  appName: string;
  /** The installed copy's folder name: a draft that would land on it is
   *  refused before the server is asked. */
  takenSlug: string | null;
  /** Installs the copy; a rejection's message shows under the field and the
   *  dialog stays open for another name. */
  onInstall: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(() => `${appName} copy`);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const name = draft.trim();
  const slug = copySlug(name);
  const rule = ruleError(name) ?? (takenSlug && slug === takenSlug ? "That name is taken — pick another." : null);
  const shown = rule ?? submitError;
  const canSubmit = !busy && !rule;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setSubmitError(null);
    try {
      await onInstall(name);
      // Stay busy: the caller opens the new app.
    } catch (e) {
      setSubmitError((e as Error).message || "Install failed");
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Install as a copy"
      head={({ titleId }) => (
        <label id={titleId} className="mp-copy-title" htmlFor="mp-copy-name">
          Install as a copy
        </label>
      )}
      dialogClassName="mp-copy-dialog"
      busy={busy}
      onClose={onClose}
      width={400}
      initialFocus={inputRef}
      footer={
        <>
          <span className="mp-copy-dest" title={`Installs to app/${slug || "…"}`}>
            app/{slug || "…"}
          </span>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={!canSubmit} onClick={() => void submit()}>
            {busy ? "Installing…" : "Install"}
          </button>
        </>
      }
    >
      <input
        ref={inputRef}
        id="mp-copy-name"
        type="text"
        className="mp-copy-input"
        value={draft}
        disabled={busy}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={shown ? "true" : undefined}
        aria-describedby={shown ? "mp-copy-error" : "mp-copy-note"}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => {
          setDraft(e.target.value);
          setSubmitError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
      />
      {shown ? (
        <p id="mp-copy-error" className="mp-copy-error" role="alert">
          {shown}
        </p>
      ) : (
        <p id="mp-copy-note" className="mp-copy-note">
          A separate app. It won't get updates from this file.
        </p>
      )}
    </Modal>
  );
}
