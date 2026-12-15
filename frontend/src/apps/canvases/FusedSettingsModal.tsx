// The whole ~/.fused/settings.toml in a modal (Preferences' "Edit file",
// beside the named deployments).
//
// The file is the editor's only state. Opening asks the server for its text
// (creating it empty when there is none, so the path shown is a real file);
// Save hands the text back and the server parses it before writing — a paste
// that is not TOML comes back as the parser's own sentence under the editor
// and the file on disk stays as it was. There is no CodeMirror in this
// bundle (the workbench's editor lives in its iframe), so the editor is a
// monospace textarea; config files are pasted, not authored, here.
import { useEffect, useRef, useState } from "react";
import { Modal } from "@platform/ui/modal/Modal";
import { openFusedSettings, saveFusedSettings } from "./api";

const PLACEHOLDER = `# A Fused deployment, e.g.
[envs.acme]
base_url = "https://acme.fused.io/server/v1"`;

export function FusedSettingsModal({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  /** The file was written and parses. */
  onSaved: () => void;
}) {
  const [path, setPath] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const [focusSignal, setFocusSignal] = useState(0);

  useEffect(() => {
    let cancelled = false;
    openFusedSettings()
      .then((r) => {
        if (cancelled) return;
        setPath(r.path);
        setText(r.text);
        setLoaded(r.text);
        // The textarea exists only once the read lands; take focus then.
        setFocusSignal((n) => n + 1);
      })
      .catch((e: Error) => {
        if (!cancelled) setErr(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async () => {
    if (busy || loaded === null) return;
    setBusy(true);
    setErr("");
    try {
      await saveFusedSettings(text);
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  const dirty = loaded !== null && text !== loaded;

  return (
    <Modal
      title="Fused settings file"
      onClose={onClose}
      busy={busy}
      dirty={dirty}
      width={560}
      initialFocus={editorRef}
      focusSignal={focusSignal}
      dialogClassName="canvases-settings-modal"
      footer={
        <>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || loaded === null}
            onClick={() => void save()}
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <p className="canvases-settings-lead">
        The Fused CLI&rsquo;s own settings file. Each <code>[envs.&lt;key&gt;]</code> table is a
        deployment.
      </p>
      <p className="canvases-settings-path">
        <code>{path ?? "~/.fused/settings.toml"}</code>
      </p>
      <textarea
        ref={editorRef}
        className="field-control canvases-settings-editor"
        value={text}
        placeholder={PLACEHOLDER}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap="off"
        disabled={busy || loaded === null}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            void save();
          }
        }}
        aria-label="settings.toml"
      />
      {err && (
        <p className="canvases-settings-error" role="alert">
          {err}
        </p>
      )}
    </Modal>
  );
}
