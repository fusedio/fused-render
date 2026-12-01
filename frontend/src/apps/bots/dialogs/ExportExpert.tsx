// Export expert… (the expert's ≡ menu): writes the expert as one `.fusedexpert` package into Downloads
// (experts/package.py, docs/experts.md §17). The bot's export dialog (ExportBot.tsx) without the parts an expert does
// not have (apps, model, approval): who and the file name, what always goes (what it knows, its subject, its skills),
// Memory (private, so default OFF), a caution when something looks like a secret (export is never blocked on it), and
// the footer total. After a write the footer is the result row: where it went, Open in explorer, Done.
import { useEffect, useRef, useState } from "react";
import { TriangleAlertIcon } from "lucide-react";
import { navigate } from "@platform/lib/router";
import { cn } from "@platform/lib/utils";
import { Button } from "@platform/shadcn/ui/button";
import { Checkbox } from "@platform/shadcn/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@platform/shadcn/ui/dialog";
import { Input } from "@platform/shadcn/ui/input";
import { Face } from "../components/Face";
import { expertApi, type Bot, type ExpertPackagePlan } from "../lib/api";
import { errMsg } from "../state/store";
import { CARD_CLASS, DIALOG_CLASS, DIALOG_SIZE, FOOTER_CLASS, HEADER_CLASS } from "./shell";

const EXT = ".fusedexpert";
const AGENT: Record<string, string> = { claude: "Claude", copilot: "Copilot", cursor: "Cursor" };

const size = (n: number): string => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${Math.round(n / 1024)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);
/** The file name as the server will write it (experts/package.py `_file_name`); empty = the plan's default. */
const normName = (raw: string, dflt: string): string => {
  let n = raw.replace(/[^A-Za-z0-9._ -]/g, "").replace(/\.{2,}/g, ".").trim().replace(/^\.+/, "");
  if (!n) return dflt;
  if (!n.toLowerCase().endsWith(EXT)) n += EXT;
  return n;
};
const tail = (p: string, n = 64): string => (p.length > n ? "…" + p.slice(p.length - n + 1) : p);

export function ExportExpertDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const [plan, setPlan] = useState<ExpertPackagePlan | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [fileName, setFileName] = useState("");
  const [memory, setMemory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    expertApi.packagePlan(bot.id).then((p) => {
      if (!live.current) return;
      setPlan(p);
      setFileName(p.file_name);
    }, (e) => { if (live.current) setLoadErr(errMsg(e)); });
    return () => { live.current = false; };
  }, [bot.id]);

  const textProblem = plan?.text_problem ? `${plan.text_problem}. Trim skills before exporting.`
    : memory && plan?.memory_text_problem ? `${plan.memory_text_problem}. Leave memory out or trim it before exporting.`
    : "";
  const total = plan ? plan.text_bytes + (memory ? plan.memory_bytes : 0) : 0;
  const savedName = plan ? normName(fileName, plan.file_name) : fileName;
  const locked = busy || !!result;

  // Every entry point (the button, Enter in the file name field) goes through these gates.
  const doExport = async () => {
    if (!plan || busy || result || textProblem) return;
    setBusy(true); setErr("");
    try {
      const r = await expertApi.packageWrite(bot.id, { memory, ...(savedName !== plan.file_name ? { file_name: savedName } : {}) });
      if (live.current) setResult(r.path);
    } catch (e) {
      if (live.current) setErr(errMsg(e));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  // fused-render's own listing of the folder the file landed in, with the file selected (as ExportBot does).
  const openInExplorer = () => {
    if (!result) return;
    const cut = Math.max(result.lastIndexOf("/"), result.lastIndexOf("\\"));  // experts run on Windows too
    onClose();
    navigate(cut > 0 ? result.slice(0, cut) : result, { isDir: true, sel: cut > 0 ? result.slice(cut + 1) : null });
  };

  const subjectLine = plan?.subject.split("\n").find((l) => l.trim())?.trim() || "";
  const skillNames = (plan?.skills || []).map((s) => s.name).join(", ");
  const scope = (plan?.secrets_scope || []).join(", ");

  return (
    <Dialog open modal={false} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent showCloseButton={false} className={cn(DIALOG_CLASS, DIALOG_SIZE)}>
        <DialogHeader className={HEADER_CLASS}>
          <div className="flex min-w-0 items-center gap-3">
            <span className="size-10 shrink-0 [&>svg]:block [&>svg]:size-full"><Face b={bot} /></span>
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <DialogTitle>Export {plan?.name || bot.name}</DialogTitle>
              <DialogDescription>One file with what this expert is told and its skills, to send to someone or keep.</DialogDescription>
            </div>
          </div>
          {plan ? (
            <div className="mt-3 flex flex-col gap-1">
              <div className="flex items-center gap-2.5">
                <label htmlFor="exxfile" className="shrink-0 text-[13px] text-muted-foreground">File name</label>
                {/* Path separators and ".." never reach the server: stripped as typed. */}
                <Input id="exxfile" value={fileName} disabled={locked} onChange={(e) => setFileName(e.target.value.replace(/[\\/]/g, "").replace(/\.{2,}/g, "."))}
                  onKeyDown={(e) => { if (e.key === "Enter") void doExport(); }} className="h-8" spellCheck={false} />
              </div>
              {savedName !== fileName ? <p className="m-0 pl-[4.6rem] text-xs text-muted-foreground">Saved as {savedName}</p> : null}
            </div>
          ) : null}
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6 pb-5">
          {loadErr ? <p className="m-0 text-sm text-destructive">{loadErr}</p>
            : !plan ? <p className="m-0 text-sm text-muted-foreground">Loading…</p>
            : (
              <>
                <section className={CARD_CLASS} aria-labelledby="exxalways">
                  <h3 id="exxalways" className="m-0 text-sm font-medium">Always included</h3>
                  <dl className="m-0 grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px]">
                    <dt className="text-muted-foreground">What it knows</dt>
                    <dd className="m-0 min-w-0"><span className="block truncate" title={plan.about}>{plan.about}</span></dd>
                    <dt className="text-muted-foreground">Subject</dt>
                    <dd className="m-0 min-w-0">
                      {subjectLine ? <><span className="block truncate" title={plan.subject}>{subjectLine}</span>
                        <span className="text-muted-foreground">{plan.subject.length.toLocaleString()} characters</span></>
                        : <span className="text-muted-foreground">None</span>}
                    </dd>
                    <dt className="text-muted-foreground">Skills</dt>
                    <dd className="m-0 min-w-0">
                      {plan.skills.length ? <span className="block truncate" title={skillNames}>{plan.skills.length} · {skillNames}</span>
                        : <span className="text-muted-foreground">None</span>}
                      {plan.skills_skipped.length ? (
                        <span className="block truncate text-xs text-muted-foreground" title={plan.skills_skipped.map((k) => `${k.name}: ${k.problem}`).join("\n")}>
                          Not included: {plan.skills_skipped.map((k) => `${k.name} (${k.problem})`).join(", ")}
                        </span>
                      ) : null}
                    </dd>
                    <dt className="text-muted-foreground">Agent</dt>
                    <dd className="m-0">{AGENT[plan.backend] || plan.backend}</dd>
                  </dl>
                  <p className="m-0 text-xs text-muted-foreground">
                    Its folder, chats, inbox notes and the history of its changes stay on this computer.
                  </p>
                </section>

                <section className={CARD_CLASS} aria-labelledby="exxmem">
                  <h3 id="exxmem" className="m-0 text-sm font-medium">Memory</h3>
                  <label className={cn("flex items-center gap-2.5 text-sm", plan.memory_bytes ? "cursor-pointer" : "opacity-60")}>
                    <Checkbox checked={memory} disabled={!plan.memory_bytes || locked} onCheckedChange={(c) => setMemory(!!c)} />
                    <span>Include what it remembers</span>
                    <span className="ml-auto text-xs text-muted-foreground tabular-nums">{plan.memory_bytes ? size(plan.memory_bytes) : "Empty"}</span>
                  </label>
                  <p className="m-0 text-xs text-muted-foreground">Memory is private: what it learned from your tasks and chats. Leave it off unless the file stays with you.</p>
                </section>

                {textProblem ? <p className="m-0 text-sm text-destructive">{textProblem}</p> : null}
                {plan.secrets.length ? (
                  <section className="flex flex-col gap-1.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-4 text-[13px]" aria-labelledby="exxsecrets">
                    <h3 id="exxsecrets" className="m-0 flex items-center gap-2 text-sm font-medium"><TriangleAlertIcon className="size-4 text-amber-500" />This may contain a secret</h3>
                    <ul className="m-0 flex list-none flex-col gap-1 p-0">
                      {plan.secrets.map((s, i) => (
                        <li key={i} className="flex min-w-0 gap-2">
                          <span className="shrink-0 text-muted-foreground">{s.where}</span>
                          <code className="min-w-0 truncate">{s.snippet}</code>
                        </li>
                      ))}
                    </ul>
                    <p className="m-0 text-xs text-muted-foreground">Anyone with the file can read it. Remove it first if this is not meant to travel.</p>
                    <p className="m-0 text-xs text-muted-foreground">Scanned: {scope}.</p>
                  </section>
                ) : (
                  <p className="m-0 px-1 text-xs text-muted-foreground">Scanned for secrets: {scope}.</p>
                )}
              </>
            )}
        </div>

        <DialogFooter className={cn(FOOTER_CLASS, "flex-col gap-2 sm:flex-col sm:justify-start")}>
          {result ? (
            <div className="flex w-full items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[13px]" title={result}>Saved to <span className="text-muted-foreground">{tail(result)}</span></span>
              <Button variant="outline" onClick={openInExplorer}>Open in explorer</Button>
              <Button onClick={onClose}>Done</Button>
            </div>
          ) : (
            <div className="flex w-full items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground tabular-nums">{plan ? `About ${size(total)}` : ""}</span>
              <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button disabled={!plan || busy || !!textProblem} onClick={() => { void doExport(); }}>{busy ? "Exporting…" : "Export"}</Button>
            </div>
          )}
          {err ? <p className="m-0 w-full text-[13px] text-destructive" role="alert">{err}</p> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
