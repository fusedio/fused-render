// MCP section: the global MCP servers, listed and acted on through the
// `claude mcp` CLI — this feature never reads or writes ~/.claude.json itself,
// the CLI owns that file.
//
// Authentication is a fire-and-forget hand-off: the CLI opens a browser and
// blocks well past any request timeout, so the module spawns it detached and the
// UI says so, then re-lists when the user confirms they're done.
import { useCallback, useEffect, useId, useState } from "react";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import * as cc from "../api";
import type { CliResult, McpKind, McpServer, McpStatus } from "../api";
import {
  Card,
  CardActions,
  CardSub,
  CardTitle,
  DisclosureButton,
  Empty,
  Icon,
  List,
  ListRow,
  ListSkeleton,
  Pill,
  SKELETON_ROWS,
  Head,
  RefreshButton,
  plural,
  guard,
  toastErr,
  toastOk,
  useConfirm,
  useModuleData,
} from "../bits";
import type { HeadedSectionProps, PillTone } from "../bits";

const STATUS: Record<McpStatus, { label: string; tone: PillTone }> = {
  connected: { label: "connected", tone: "on" },
  "needs-auth": { label: "needs auth", tone: "ro" },
  failed: { label: "failed", tone: "err" },
  pending: { label: "pending approval", tone: "neutral" },
  disabled: { label: "disabled", tone: "neutral" },
  unknown: { label: "unknown", tone: "neutral" },
};

// A claude.ai connector is authorised on claude.ai, not by `claude mcp login`
// (Claude Code's own startup notice says as much), so its row links there.
const CONNECTOR_SETTINGS = "https://claude.ai/settings/connectors";

const GROUPS: { kind: McpKind; heading: string }[] = [
  { kind: "user", heading: "Your servers" },
  { kind: "connector", heading: "claude.ai connectors" },
  { kind: "plugin", heading: "Plugin-provided (read-only)" },
];

// Where a server came from, spelled out for the expanded row — the group
// heading says it too, but a row you opened should stand on its own.
const KIND_LABEL: Record<McpKind, string> = {
  user: "you, at user scope",
  connector: "a claude.ai connector",
  plugin: "a plugin",
};

// The CLI's stderr is the useful detail for a failed add/logout/remove; the
// module's own `error` is the fallback.
function cliError(res: CliResult, fallback: string): string {
  return res.stderr || res.error || fallback;
}

export default function McpSection({ filter = "", title, blurb }: HeadedSectionProps) {
  const load = useCallback(() => cc.mcp.list(), []);
  const { data: cached, error, reload: reloadCached } = useModuleData(load);
  // The server answers from its cache at once (`stale`) because the real
  // `claude mcp list` takes ~10 s; the live answer replaces it when it lands.
  const [fresh, setFresh] = useState<typeof cached>(null);
  const data = fresh ?? cached;
  const checking = !!(cached?.ok && cached.stale && !fresh);
  const reload = useCallback(() => {
    setFresh(null);
    reloadCached();
  }, [reloadCached]);
  useEffect(() => {
    if (!cached?.ok || !cached.stale) return;
    let alive = true;
    cc.mcp.list({ fresh: true }).then(
      (res) => {
        // A failed live check keeps the cached list rather than replacing it
        // with an error; the status simply stops reading as "checking".
        if (alive) setFresh(res.ok ? res : { ...cached, stale: false });
      },
      () => {
        if (alive) setFresh({ ...cached, stale: false });
      },
    );
    return () => {
      alive = false;
    };
  }, [cached]);
  const { node: modal, ask } = useConfirm();
  const [name, setName] = useState("");
  const [json, setJson] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const formId = useId();

  const add = async () => {
    const n = name.trim();
    const spec = json.trim();
    if (!n || !spec) {
      toastErr("name and JSON definition required");
      return;
    }
    setBusy(true);
    try {
      const res = editing ? await cc.mcp.edit(n, spec) : await cc.mcp.add(n, spec);
      if (!res.ok) {
        toastErr(cliError(res, editing ? "Edit failed" : "Add failed"), res);
        return;
      }
      toastOk(`${editing ? "Updated" : "Added"} ${n}`);
      setName("");
      setJson("");
      setAdding(false);
      setEditing(null);
      reload();
    } catch (e) {
      toastErr((e as Error).message, e);
    } finally {
      setBusy(false);
    }
  };

  const edit = async (server: McpServer) => {
    const res = await guard(cc.mcp.spec(server.name));
    if (!res) return;
    if (!res.ok) {
      toastErr(res.error || "Could not read the server definition", res);
      return;
    }
    setName(server.name);
    setJson(JSON.stringify(res.spec, null, 2));
    setEditing(server.name);
    setAdding(true);
  };

  const login = async (server: McpServer) => {
    const res = await guard(cc.mcp.login(server.name));
    if (!res) return;
    if (!res.ok) {
      toastErr(res.error || "Could not launch login", res);
      return;
    }
    await ask<boolean>({
      title: `Authenticating "${server.name}"`,
      note: "A browser window should open to complete OAuth. Once you've approved access, click Done to update the status.",
      buttons: [{ label: "Done — Refresh", value: true, primary: true }],
    });
    reload();
  };

  const logout = async (server: McpServer) => {
    const res = await guard(cc.mcp.logout(server.name));
    if (!res) return;
    if (!res.ok) {
      toastErr(cliError(res, "Logout failed"), res);
      return;
    }
    toastOk(`Logged out ${server.name}`);
    reload();
  };

  const remove = async (server: McpServer) => {
    const ok = await ask<boolean>({
      title: `Remove MCP server "${server.name}"?`,
      note: "Removed through the claude CLI, at user scope.",
      buttons: [
        { label: "Cancel", value: false },
        { label: "Remove", value: true, primary: true, danger: true },
      ],
    });
    if (!ok) return;
    const res = await guard(cc.mcp.remove(server.name));
    if (!res) return;
    if (!res.ok) {
      toastErr(cliError(res, "Remove failed"), res);
      return;
    }
    toastOk(`Removed ${server.name}`);
    reload();
  };

  const needle = filter.trim().toLowerCase();
  const servers = (data?.servers ?? []).filter(
    (s) => !needle || `${s.name} ${s.endpoint ?? ""}`.toLowerCase().includes(needle),
  );
  const connected = servers.filter((s) => s.connected).length;

  return (
    <>
      {modal}
      <Head
        title={title}
        blurb={
          data?.ok
            ? `${plural(servers.length, "server")} · ${connected} connected${checking ? " · Checking status…" : ""}`
            : blurb
        }
        aside={
          <>
            <DisclosureButton
              open={adding}
              controls={formId}
              label="Add server"
              onToggle={() => {
                setAdding((v) => !v);
                setEditing(null);
                setName("");
                setJson("");
              }}
            />
            <RefreshButton onClick={reload} />
          </>
        }
      />
      {adding && (
        <div id={formId}>
          <Card>
            <CardTitle>{editing ? `Edit ${editing}` : "Add a server"}</CardTitle>
            <CardSub>
              Registers a user-scoped MCP server via{" "}
              <span className="cc-mono">claude mcp add-json</span>.
            </CardSub>
            <CardActions>
          <input
            className="field-control"
            aria-label="Server name"
            placeholder="name"
            value={name}
            disabled={busy || !!editing}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            className="field-control cc-grow"
            aria-label="Server definition (JSON)"
            placeholder='{"type":"stdio","command":"my-mcp","args":[]}'
            value={json}
            disabled={busy}
            onChange={(e) => setJson(e.target.value)}
          />
          <button type="button" className="btn btn-primary" disabled={busy} onClick={add}>
            {editing ? "Save" : "Add"}
          </button>
            </CardActions>
          </Card>
        </div>
      )}
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {/* The module's own refusal (the CLI missing, or a non-zero list) is a
          200 with {ok:false} — it is the section's whole content when it
          happens, so it reads as an empty state rather than a banner. */}
      {data && !data.ok && <Empty>{data.error || "Could not list MCP servers."}</Empty>}
      {!data && !error && <ListSkeleton rows={SKELETON_ROWS} label="Loading MCP servers" />}
      {data?.ok && servers.length === 0 && (
        <Empty
          action={
            <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
              <Icon name="plus" />
              Add a server
            </button>
          }
        >
          No MCP servers configured. Add one to connect Claude to an external tool.
        </Empty>
      )}
      {data?.ok &&
        GROUPS.map(({ kind, heading }) => {
          const list = servers.filter((s) => s.kind === kind);
          if (!list.length) return null;
          return (
            <div className="cc-group" key={kind}>
              <h3 className="cc-group-title">{heading}</h3>
              <List>
                {list.map((s) => {
                  const st = STATUS[s.status] ?? STATUS.unknown;
                  // `canAuth` says the transport COULD hold a session, not that
                  // there is anything to do: a connected stdio-less server with
                  // no auth state offers neither button, and the row must then
                  // have no action bar at all rather than an empty one.
                  const isConnector = s.kind === "connector";
                  const showLogin = s.canAuth && s.needsAuth && !isConnector;
                  const showConnectorLogin = s.needsAuth && isConnector;
                  const showLogout = s.canAuth && s.connected;
                  return (
                    <ListRow
                      key={s.name}
                      name={s.name}
                      pills={
                        <span style={checking ? { opacity: 0.55 } : undefined}>
                          <Pill tone={st.tone}>{st.label}</Pill>
                        </span>
                      }
                      secondary={s.endpoint}
                      secondaryTitle={s.endpoint}
                      secondaryMono
                      // The endpoint is the long part and the row cuts it, so the
                      // panel restates it whole — plus the transport and kind,
                      // which used to be pills competing with the status for the
                      // one thing on this tab you actually read.
                      details={
                        <dl className="cc-lrow-dl">
                          <dt className="cc-lrow-dt">Endpoint</dt>
                          <dd className="cc-lrow-dd cc-mono">{s.endpoint || "—"}</dd>
                          <dt className="cc-lrow-dt">Transport</dt>
                          <dd className="cc-lrow-dd">{s.transport}</dd>
                          <dt className="cc-lrow-dt">Status</dt>
                          <dd className="cc-lrow-dd">{st.label}</dd>
                          {/* Why, in the CLI's own words. This is the whole
                              reason a failed row is worth expanding: the pill can
                              only say "failed", and what the user needs is
                              "Authorization header is badly formatted". */}
                          {s.statusDetail && (
                            <>
                              <dt className="cc-lrow-dt">Detail</dt>
                              <dd className="cc-lrow-dd">{s.statusDetail}</dd>
                            </>
                          )}
                          <dt className="cc-lrow-dt">Registered by</dt>
                          <dd className="cc-lrow-dd">{KIND_LABEL[s.kind]}</dd>
                        </dl>
                      }
                      actions={
                        <>
                          {showLogin && (
                            <button type="button" className="btn" onClick={() => login(s)}>
                              Authenticate
                            </button>
                          )}
                          {showConnectorLogin && (
                            <a
                              className="btn"
                              href={CONNECTOR_SETTINGS}
                              target="_blank"
                              rel="noreferrer"
                              style={{ textDecoration: "none" }}
                            >
                              Sign in on claude.ai
                            </a>
                          )}
                          {showLogout && (
                            <button type="button" className="btn" onClick={() => logout(s)}>
                              Log out
                            </button>
                          )}
                          {s.removable && (
                            <button type="button" className="btn" onClick={() => edit(s)}>
                              Edit
                            </button>
                          )}
                          {s.removable && (
                            <button
                              type="button"
                              className="btn btn-danger"
                              onClick={() => remove(s)}
                            >
                              Remove
                            </button>
                          )}
                        </>
                      }
                    />
                  );
                })}
              </List>
            </div>
          );
        })}
    </>
  );
}
