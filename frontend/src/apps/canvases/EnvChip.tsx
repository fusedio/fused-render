// An environment's chip: its 1–2 letters, on the deployment's own colour
// (`hsl(<hue> 55% 38%)`, the hue the server keeps stable per key) or, for
// Fused's own environments and the legacy custom, the plain outlined look.
// The same canvas name in two deployments must never look like one canvas,
// so wherever a canvas's environment is shown, this is what shows it.
import { useEffect, useSyncExternalStore } from "react";
import { cn } from "@platform/lib/utils";
import {
  FIXED_WORKBENCH_ENVS,
  envInfo,
  lastKnownEnvs,
  primeWorkbenchEnvs,
  subscribeWorkbenchEnvs,
  type CanvasesStatus,
  type EnvStatus,
  type WorkbenchEnv,
} from "./api";

/** The last known `status.envs` (null before any read), re-rendering when a
 *  status read changes it. Reads the status once when nothing has: a page
 *  that names a deployment with no status of its own still gets its label. */
export function useWorkbenchEnvs(prime = true): Record<string, EnvStatus> | null {
  const envs = useSyncExternalStore(subscribeWorkbenchEnvs, lastKnownEnvs);
  useEffect(() => {
    if (!envs && prime) primeWorkbenchEnvs();
  }, [envs, prime]);
  return envs;
}

/** The chip's inline colour: a deployment's hue, else nothing (the CSS
 *  class's own outline). */
export const envChipStyle = (hue: number | null) =>
  hue === null ? undefined : { background: `hsl(${hue} 55% 38%)`, borderColor: "transparent", color: "#fff" };

export function EnvChip({
  env,
  status,
  className,
  title,
}: {
  env: WorkbenchEnv;
  /** The status in hand, if any; else the last one read anywhere. */
  status?: Pick<CanvasesStatus, "envs"> | null;
  className?: string;
  title?: string;
}) {
  // Subscribed so the chip follows a status read made elsewhere; read once
  // only with no status in hand and a named key to name.
  useWorkbenchEnvs(!status && !FIXED_WORKBENCH_ENVS.includes(env));
  const info = envInfo(env, status);
  return (
    <span
      className={cn("env-chip", info.hue !== null && "env-chip-deployment", className)}
      style={envChipStyle(info.hue)}
      title={title ?? info.label}
      aria-hidden={title ? undefined : true}
    >
      {info.chip}
    </span>
  );
}

/** A named deployment's chip in a corner of a canvas's icon (the sidebar's
 *  Recent rail): the same canvas name in two deployments must not be two
 *  identical icons. Nothing for Fused's own environments or the legacy
 *  custom — their canvases look as they always have. */
export function EnvCornerChip({ env }: { env: WorkbenchEnv }) {
  // Only a named key needs the status read; a fixed one never shows a chip.
  useWorkbenchEnvs(!FIXED_WORKBENCH_ENVS.includes(env));
  const info = envInfo(env);
  if (info.hue === null) return null;
  return (
    <span className="env-chip env-chip-corner" style={envChipStyle(info.hue)} aria-hidden="true">
      {info.chip}
    </span>
  );
}
