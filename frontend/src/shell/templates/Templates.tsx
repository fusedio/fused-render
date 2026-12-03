// Templates management view (TEMPLATE_MGMT_SPEC §3) — the `/view/_templates`
// sentinel route, entered from the sidebar footer. Two sections on one page:
//   A. Bindings table — one row per registry key (extension → ordered
//      templates). Edit via the Row editor modal (pattern builder + template
//      list), disable, or reset a user override to core.
//   B. Inventory panel — every resolved template folder grouped by source
//      (core = locked/read-only, user = editable), with export / reveal / open
//      and a multi-step import wizard.
//
// Template file CONTENTS are not edited here — that is the file explorer's job
// (§4 non-goal). This view manages bindings + the template pool only.
import { useEffect, useRef, useState } from "react";
import { getTemplateInventory, getTemplateRegistry, repairTemplateRegistry } from "@platform/lib/api";
import type { RegistryEntry, RegistryResult, TemplateInventory } from "@platform/lib/api";
import { BindingsTable } from "@shell/templates/BindingsTable";
import { ImportWizard } from "@shell/templates/ImportWizard";
import { InventoryPanel } from "@shell/templates/InventoryPanel";
import { NewTemplateModal } from "@shell/templates/NewTemplateModal";
import { RowEditorModal } from "@shell/templates/RowEditorModal";
import { notify } from "@platform/lib/notifications";
import { replaceSearch } from "@platform/lib/router";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { SkeletonLines } from "@platform/ui/Skeleton";

type PageTab = "bindings" | "library";

// A registry file that will not parse. Every editor on this page refuses to
// rewrite a corrupt user registry (it would drop every other binding) and
// names the `registry` fix, whose button lands HERE — so this page must say
// what is wrong and offer the repair, or that button leads nowhere. Same
// words and repair as the explorer's RegistryFixNotice (Preview.tsx), which
// shows it beside one file's preview; this is the page-wide copy.
function RegistryErrorNotice({
  userError,
  coreError,
  onRepaired,
}: {
  userError: string | null;
  coreError: string | null;
  onRepaired: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const repair = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const r = await repairTemplateRegistry();
      notify({
        title: r.repaired
          ? `Template Registry repaired — the unreadable file was kept as ${r.backupPath ?? "a backup"}.`
          : "Nothing to repair — the registry file already reads fine.",
        tone: "info",
      });
      await onRepaired();
    } catch (e) {
      setActionError((e as Error).message || String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="metadata-card registry-fix-notice" role="alert">
      {userError && (
        <>
          <p>
            Your Template Registry file couldn't be read: <code>{userError}</code>
          </p>
          <p className="registry-fix-hint">
            Any custom preview bindings in it are being ignored until this is fixed. Repair keeps
            the unreadable file as a backup beside it and starts a fresh one.
          </p>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void repair()}>
            Repair Template Registry
          </button>
        </>
      )}
      {coreError && (
        // No button: the packaged registry is not ours to rewrite; the app's
        // startup check heals it (as in RegistryFixNotice).
        <p>
          Fused Render's built-in Template Registry couldn't be read: <code>{coreError}</code>.
          Restarting the app usually fixes this.
        </p>
      )}
      {actionError && <p className="registry-fix-error">{actionError}</p>}
    </div>
  );
}

export default function Templates() {
  const [inventory, setInventory] = useState<TemplateInventory | null>(null);
  const [registry, setRegistry] = useState<RegistryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ mode: "create" | "edit"; entry: RegistryEntry | null } | null>(
    null,
  );
  const [importing, setImporting] = useState(false);
  const [creatingNew, setCreatingNew] = useState(false);
  const loadSeq = useRef(0);

  // The active tab is held in state and mirrored to `?tab=library` with an
  // in-place URL write, so a click neither remounts the page nor refetches its
  // tables, and a link or reload still opens the tab it names. Bindings is the
  // default (clean URL).
  const [tab, setTabState] = useState<PageTab>(() =>
    new URLSearchParams(location.search).get("tab") === "library" ? "library" : "bindings",
  );
  const setTab = (next: PageTab) => {
    setTabState(next);
    const params = new URLSearchParams(location.search);
    if (next === "bindings") params.delete("tab");
    else params.set("tab", next);
    const search = params.toString();
    replaceSearch(location.pathname + (search ? "?" + search : ""));
  };

  const load = async () => {
    const seq = ++loadSeq.current;
    try {
      const [inv, reg] = await Promise.all([getTemplateInventory(), getTemplateRegistry()]);
      if (seq !== loadSeq.current) return;
      setInventory(inv);
      setRegistry(reg);
      setError(null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      // Fail closed: a mutation (put/reset/disable/import) already applied
      // server-side before this refetch ran, so keeping the prior tables would
      // present pre-mutation state as current. Drop them and surface the error.
      setInventory(null);
      setRegistry(null);
      setError((e as Error).message);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="templates-page">
      <div className="templates-header">
        <h1>Templates</h1>
        <p className="templates-subtitle">
          Manage which templates render each file type, browse the template pool, and import or
          export user templates.
        </p>
      </div>
      <div className="templates-tabs">
        <button
          type="button"
          className={"templates-tab" + (tab === "bindings" ? " active" : "")}
          onClick={() => setTab("bindings")}
        >
          File bindings
        </button>
        <button
          type="button"
          className={"templates-tab" + (tab === "library" ? " active" : "")}
          onClick={() => setTab("library")}
        >
          Library
        </button>
      </div>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {registry && (registry.user_error || registry.core_error) && (
        <RegistryErrorNotice
          userError={registry.user_error ?? null}
          coreError={registry.core_error ?? null}
          onRepaired={load}
        />
      )}
      {!error && (!inventory || !registry) && <SkeletonLines rows={5} label="Loading templates" />}
      {inventory && registry && tab === "bindings" && (
        <BindingsTable
          registry={registry}
          onEdit={(entry) => setEditor({ mode: "edit", entry })}
          onAdd={() => setEditor({ mode: "create", entry: null })}
        />
      )}
      {inventory && registry && tab === "library" && (
        <InventoryPanel
          inventory={inventory}
          onImport={() => setImporting(true)}
          onNewTemplate={() => setCreatingNew(true)}
          onChanged={load}
        />
      )}

      {editor && inventory && registry && (
        <RowEditorModal
          mode={editor.mode}
          entry={editor.entry}
          inventory={inventory}
          registry={registry}
          onClose={() => setEditor(null)}
          onSaved={load}
        />
      )}
      {importing && (
        <ImportWizard onClose={() => setImporting(false)} onImported={load} />
      )}
      {creatingNew && (
        <NewTemplateModal
          // Literal-extension keys already in the registry (simple + compound;
          // wildcard/directory shapes aren't plain extensions), offered as
          // one-click suggestions. registry can be null here (e.g. a prior
          // load failed) — an empty suggestion list is fine, free typing still
          // works.
          knownExtensions={
            registry
              ? Array.from(
                  new Set(
                    registry.entries
                      .filter((e) => e.keyKind === "simple" || e.keyKind === "compound")
                      .map((e) => e.key),
                  ),
                ).sort()
              : []
          }
          onClose={() => setCreatingNew(false)}
          // Mounted at this level (not inside InventoryPanel, D-precedent:
          // ImportWizard above) so a failed onCreated refresh — which fail-
          // closes inventory/registry to null and would otherwise unmount
          // InventoryPanel — can't take the modal down with it. The success
          // screen and "Open in Claude" CTA stay visible regardless.
          onCreated={load}
        />
      )}
    </div>
  );
}
