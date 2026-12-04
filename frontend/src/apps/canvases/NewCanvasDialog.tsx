// The "New canvas" dialog — the catalog's one way to create a canvas (D1497).
//
// It replaced an inline form that swapped the head's "+ New canvas" button for
// an unlabeled name box beside the equally unlabeled search box: two identical
// fields side by side, and people typed the name into search. The dialog gives
// the name one labeled field.
//
// KEPT TO THE FIELD (owner, 2026-12-02: "too much text"). The title IS the
// field's label, there is no rules line (the field already turns spaces into
// underscores and drops what a name cannot hold, so the rules only ever show
// as an error), and where the canvas goes is a tag in the footer — the env by
// name, the clone folder as its tooltip — instead of a sentence.
//
// The dialog owns the draft and its two error sources; the caller owns what
// "create" means (create → clone → start sync → navigate), so this file never
// learns the sync handshake. Name rules are canvas-name.ts, shared with
// RenameCanvasDialog.
//
// UPLOAD MODE (`upload`): the catalog's "Upload zip" opens the same dialog on
// a picked canvas zip — the name suggested from the file, the file named under
// the field, Upload for Create. The caller's onCreate imports instead.

import { FileArchive } from "lucide-react";
import { useRef, useState } from "react";
import { Modal } from "@platform/ui/modal/Modal";
import { FixButton } from "@platform/ui/FixButton";
import { fixOf, type FixId } from "@platform/lib/fixes";
import {
  generateCanvasName,
  sanitizeCanvasName,
  validateCanvasName,
} from "./canvas-name";

/** The name an uploaded zip suggests: its file name, sanitized, bumped
 *  `_2`, `_3`… past taken names; the workbench's suggestion when the file
 *  name holds nothing usable. */
export function uploadCanvasName(fileName: string, existing: readonly string[]): string {
  const base = sanitizeCanvasName(fileName.replace(/\.zip$/i, "")).slice(0, 120);
  if (!base) return generateCanvasName(existing);
  const taken = (n: string) => validateCanvasName(n, existing) !== null;
  let candidate = base;
  for (let i = 2; taken(candidate) && i < 1000; i++) candidate = `${base}_${i}`;
  return candidate;
}

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function NewCanvasDialog({
  envLabel,
  canvasesDir,
  existingNames,
  upload,
  onCreate,
  onClose,
}: {
  /** The environment the canvas is created in, as the catalog names it. */
  envLabel: string;
  /** Where clones of this env land (`<dir>/<name>`), home-contracted; the
   *  env tag's tooltip. Null when the status did not say: no tooltip. */
  canvasesDir: string | null;
  /** The LIVE listing's names, or null while it reloads. Judged on every
   *  render, so a canvas that appears while the dialog is open (a poll,
   *  another session) is caught before Create, not by the server. */
  existingNames: readonly string[] | null;
  /** The canvas zip being uploaded: upload mode (see the header). */
  upload?: File;
  /** Creates, clones and opens `name`. Resolves once the page is moving to
   *  the new canvas; a rejection's message is shown under the field and the
   *  dialog stays open so the same name can be retried. */
  onCreate: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  // The workbench's suggestion, once per open: Enter keeps it, typing
  // replaces it (the field selects on focus).
  const [draft, setDraft] = useState(() =>
    upload
      ? uploadCanvasName(upload.name, existingNames ?? [])
      : generateCanvasName(existingNames ?? []),
  );
  const title = upload ? "Upload canvas" : "New canvas";
  const [busy, setBusy] = useState(false);
  // Kept apart from the rule error because only the rule error disables
  // Create: a failed create call leaves it on for a retry.
  const [submitError, setSubmitError] = useState<string | null>(null);
  // The fix the create's refusal named (`fused-login` on a lapsed sign-in),
  // shown only while the submit error itself is.
  const [submitFix, setSubmitFix] = useState<FixId | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const name = draft.trim();
  const ruleError =
    existingNames === null ? "Loading canvases…" : validateCanvasName(name, existingNames);
  const shown = ruleError ?? submitError;
  const canSubmit = !busy && !ruleError;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setSubmitError(null);
    try {
      await onCreate(name);
      // Stay busy on success: the caller is navigating away, and re-enabling
      // the buttons for the frame before unmount would invite a second press.
    } catch (e) {
      setSubmitError((e as Error).message);
      setSubmitFix(fixOf(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={title}
      // The title is the field's label: one line names both the dialog
      // (`aria-labelledby` → titleId) and the input. No ✕ — Esc, the backdrop
      // and Cancel close it.
      head={({ titleId }) =>
        upload ? (
          // Upload mode: the title names the dialog, the file chip says what
          // is uploaded, and the field is the name it gets (aria-label).
          <h2 id={titleId} className="canvas-new-title">
            {title}
          </h2>
        ) : (
          <label id={titleId} className="canvas-new-title" htmlFor="canvas-new-name">
            {title}
          </label>
        )
      }
      dialogClassName="canvas-new-dialog"
      busy={busy}
      onClose={onClose}
      width={400}
      initialFocus={inputRef}
      footer={
        <>
          <span
            className="canvas-new-env"
            title={canvasesDir ? `${canvasesDir}/${name || "…"}` : undefined}
          >
            {envLabel}
          </span>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            {upload ? (busy ? "Uploading…" : "Upload") : busy ? "Creating…" : "Create"}
          </button>
        </>
      }
    >
      {upload && (
        <div className="canvas-new-file" title={upload.name}>
          <FileArchive className="canvas-new-file-icon" aria-hidden />
          <span className="canvas-new-file-name">{upload.name}</span>
          <span className="canvas-new-file-size">{fileSize(upload.size)}</span>
        </div>
      )}
      <input
        ref={inputRef}
        aria-label={upload ? "Canvas name" : undefined}
        id="canvas-new-name"
        type="text"
        className="canvas-new-input"
        value={draft}
        disabled={busy}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={shown ? "true" : undefined}
        aria-describedby={shown ? "canvas-new-error" : undefined}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => {
          setDraft(sanitizeCanvasName(e.target.value));
          setSubmitError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
      />
      {shown && (
        <p id="canvas-new-error" className="canvas-rename-error" role="alert">
          {shown}
        </p>
      )}
      {!ruleError && submitError && <FixButton fix={submitFix} />}
    </Modal>
  );
}
