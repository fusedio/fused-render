import fs from "node:fs";
import { execFileSync } from "node:child_process";

const pidfile = new URL("../../.dev-pids/dev.sh.pid", import.meta.url);
if (!process.env.FUSED_RENDER_DEV && fs.existsSync(pidfile)) {
  const pid = Number(fs.readFileSync(pidfile, "utf8").split("\n")[0]);
  let command = "";
  try {
    command = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8" });
  } catch {}
  if (command.includes("dev.sh")) {
    console.error(
      `scripts/dev.sh (pid ${pid}) is watching this checkout and owns fused_render/static/shell-dist/; ` +
        "a second build wipes it under the running server. Type-check with `npx tsc --noEmit`, " +
        "or stop it first with `scripts/dev.sh --cleanup`.",
    );
    process.exit(1);
  }
}
