// The starter composer: shown ONCE over a canvas New canvas just made
// (`start=1`, CANVAS_START_PARAM), so the first thing on it can be a prompt.
// The name was given in the dialog; the prompt is optional — "Start empty"
// (or Esc) puts it away and the canvas stays as the workbench made it.
//
// It floats over the CANVAS AREA only (`rect`, the workbench's
// `fused-embed-canvas-rect`), never over the workbench's code pane; until the
// frame says where that is (still loading, or an older workbench), over the
// whole frame.
//
// The app composer's look and pickers (apps/builder/HomeHero: the
// `.home-composer` skin, ComposerPick, the same model/effort lists), but
// Claude only, like the fix: the clone's CLAUDE.md and skills are Claude's.
// Send POSTs /api/canvases/start, which spawns the session on the clone; the
// caller opens its chat in the window's panel.
//
// It shows while the server is still MAKING the canvas (newCanvas runs in
// the background): `ready` is false until the page's sync has the clone.
// A send before then is held ("Starts when the canvas is ready") and goes
// out the moment it is — the prompt never waits on the user twice.
import { useEffect, useRef, useState } from "react";
import { getClaudeDefaults, readClaudeDefaults } from "@platform/lib/claude-defaults";
import { useAutoGrow } from "@platform/lib/autoGrow";
import { fixOf, type FixId } from "@platform/lib/fixes";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { TextArea } from "@platform/ui/field/fields";
import { ComposerPick, effortChoices, modelChoices } from "@apps/claude/ui/ComposerPick";
import { resolveComposerDefaults, type ComposerPicks } from "@apps/claude/ui/composer-defaults-resolve";
import { startCanvasWithClaude, type WorkbenchEnv } from "./api";

const STARTERS: { label: string; prompt: string }[] = [
  { label: "Map a GeoParquet file", prompt: "Load a GeoParquet file from S3 and show it on a map." },
  { label: "Join two tables", prompt: "Join two tables on a shared key and chart the result." },
  { label: "Pull an API into a table", prompt: "Call a public JSON API and turn the response into a table." },
];

export interface CanvasRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function CanvasStarter({
  env,
  name,
  rect,
  ready,
  onStarted,
  onDismiss,
}: {
  env: WorkbenchEnv;
  name: string;
  /** The clone exists and its sync runs: /api/canvases/start can spawn. */
  ready: boolean;
  /** The canvas area in the frame's box; null = the whole frame. */
  rect: CanvasRect | null;
  /** The session is running on the clone (`dir`): open its chat. */
  onStarted: (runId: string, dir: string) => void;
  onDismiss: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState(() => resolveComposerDefaults(getClaudeDefaults(), "claude").model);
  const [effort, setEffort] = useState<ComposerPicks["effort"]>(
    () => resolveComposerDefaults(getClaudeDefaults(), "claude").effort,
  );
  const picked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorFix, setErrorFix] = useState<FixId | null>(null);
  const { ref: inputRef } = useAutoGrow(prompt);

  // Opens on the global pair, like the app composer; a pick here is this
  // canvas's own and stops the follow.
  useEffect(() => {
    let alive = true;
    void readClaudeDefaults().then((d) => {
      if (!alive || picked.current) return;
      const r = resolveComposerDefaults(d, "claude");
      setModel(r.model);
      setEffort(r.effort);
    });
    requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickModel = (next: string) => {
    picked.current = true;
    setModel(next);
    setEffort(resolveComposerDefaults(getClaudeDefaults(), "claude", next).effort);
  };
  const pickEffort = (next: ComposerPicks["effort"]) => {
    picked.current = true;
    setEffort(next);
  };

  // A send made before `ready`, waiting for it (see the header).
  const [held, setHeld] = useState(false);
  const canSend = prompt.trim().length > 0 && !busy;
  const send = async () => {
    if (!canSend) return;
    setBusy(true);
    setError(null);
    setErrorFix(null);
    if (!ready) {
      setHeld(true);
      return;
    }
    await start();
  };
  const start = async () => {
    try {
      const res = await startCanvasWithClaude(env, name, { prompt: prompt.trim(), model, effort });
      onStarted(res.run_id, res.dir);
    } catch (e) {
      setError((e as Error).message);
      setErrorFix(fixOf(e));
      setBusy(false);
    }
  };

  // The held send goes out once the clone is there (still `busy`).
  useEffect(() => {
    if (!ready || !held) return;
    setHeld(false);
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, held]);

  const efforts = effortChoices("claude", model);
  const hint = held
    ? "Starts when the canvas is ready…"
    : busy
      ? "Starting Claude…"
      : !ready
        ? "Creating canvas…"
        : "";
  return (
    <div
      className="canvas-starter"
      style={rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : undefined}
    >
      <div className="canvas-starter-card home-composer-wrap" role="dialog" aria-label={`Start ${name}`}>
        <div className={"home-composer" + (busy ? " is-busy" : "")}>
          <TextArea
            ref={inputRef}
            className="home-composer-input"
            placeholder={`What should ${name} do?`}
            aria-label="Starter prompt"
            value={prompt}
            rows={1}
            disabled={busy}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              } else if (e.key === "Escape" && (!busy || held)) {
                e.preventDefault();
                onDismiss();
              }
            }}
          />
          <div className="home-composer-bar">
            <div className="home-composer-picks">
              <ComposerPick
                glyph="model"
                label="Model"
                value={model}
                choices={modelChoices("claude")}
                disabled={busy}
                onPick={pickModel}
              />
              {efforts.length ? (
                <ComposerPick
                  glyph="effort"
                  label="Effort"
                  value={effort}
                  choices={efforts}
                  disabled={busy}
                  onPick={pickEffort}
                />
              ) : null}
              <span className="home-composer-hint">{hint}</span>
            </div>
            <button
              type="button"
              className="home-composer-send"
              aria-label="Build it"
              title="Build it"
              disabled={!canSend}
              onClick={() => void send()}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 19V5M5 12l7-7 7 7" />
              </svg>
            </button>
          </div>
        </div>
        <div className="home-composer-samples">
          <div className="home-composer-sample-strip">
            {STARTERS.map((s) => (
              <button
                key={s.label}
                type="button"
                className="home-composer-sample"
                title={s.prompt}
                disabled={busy}
                onClick={() => {
                  setPrompt(s.prompt);
                  inputRef.current?.focus();
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="canvas-starter-skip"
            disabled={busy && !held}
            onClick={onDismiss}
          >
            Start empty
          </button>
        </div>
        {error && <ErrorBanner fix={errorFix}>{error}</ErrorBanner>}
      </div>
    </div>
  );
}
