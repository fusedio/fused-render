// An expert's one form (docs/experts.md), for "+ New bot" › Expert and for its Settings…: the face,
// the name, what it knows, an optional folder it helps in by itself, and where it lives ("Lives in": patterns, one
// per line; in every folder one matches it keeps a chat and a memory, platform/lib/expert-places.ts). The New bot form's shell and
// layout (CreateBot.tsx). Save closes only when the server took it; a refusal (a name taken, a pattern it cannot read)
// shows in the dialog itself, under "Lives in" when it is about a pattern and beside the buttons otherwise: the page's
// banner is behind the dialog.
// An existing expert's Settings also has the bots' section rail (BotSettings.tsx): General (the form) and Skills
// (ExpertSkillsSection.tsx, whose edits save at once, outside Save).
import { useEffect, useMemo, useRef, useState } from "react";
import { AGENT_PREFS_URL, agentLabel, backendOf, defaultEffortFor, defaultModelOf, effortsForModel, modelsOf, useAgentBackends } from "@platform/lib/agent-backends";
import { effortLabel, listedModelIn, modelDescription } from "@platform/lib/model-vocab";
import { cn } from "@platform/lib/utils";
import { EXPERT_AGENTS, useExpertAgent, type Expert } from "@platform/lib/experts";
import { parsePatterns, patternsText } from "@platform/lib/expert-places";
import { Button } from "@platform/shadcn/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@platform/shadcn/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@platform/shadcn/ui/field";
import { Input } from "@platform/shadcn/ui/input";
import { NativeSelect, NativeSelectOption } from "@platform/shadcn/ui/native-select";
import { Textarea } from "@platform/shadcn/ui/textarea";
import { Face } from "../components/Face";
import { expertApi, type Face as FaceT } from "../lib/api";
import { faceOf } from "../lib/face";
import { actExpert, select } from "../state/store";
import { askConfirm } from "./ask";
import { ExpertSkillsSection } from "./ExpertSkillsSection";
import { FacePopover } from "./FacePopover";
import { DIALOG_CLASS, DIALOG_SIZE, FOOTER_CLASS, HEADER_CLASS } from "./shell";


export interface ExpertDialogProps {
  /** Absent: a new one. */
  s?: Expert;
  /** The section it opens on (the pane's Skills tab opens "skills"). */
  tab?: "general" | "skills";
  onClose: () => void;
  /** Cancel on a new one: back to the New bot chooser. */
  onBack?: () => void;
}

export function ExpertDialog({ s, tab: initialTab, onClose, onBack }: ExpertDialogProps) {
  const [name, setName] = useState(s?.name || "");
  const [about, setAbout] = useState(s?.about || "");
  const [folder, setFolder] = useState(s?.folder || "");
  const [livesIn, setLivesIn] = useState(() => patternsText(s?.places));
  const [face, setFace] = useState<FaceT | null>((s?.face as FaceT | null) ?? null);
  const [backend, setBackend] = useState(s?.backend || "claude");
  // THE MODEL AND EFFORT ARE THE EXPERT'S OWN, fixed here for every one of its sessions (the chat's pills
  // say them and take no pick; experts/store.py DEFAULT_MODEL / DEFAULT_EFFORT): a new expert is Sonnet on
  // medium. The lists are the agent catalog's, the same the task page offers (`modelsOf`, `effortsForModel`).
  const [model, setModel] = useState(s?.model || defaultModelOf(s?.backend || "claude"));
  const [effort, setEffort] = useState(s ? s.effort : "medium");
  const models = backendOf(backend).models;
  // A stored id the list spells otherwise (a legacy Fable id) is offered as its listed row; one the list does
  // not carry at all (a newer id) is kept as its own row, so Save never silently moves it.
  const listedModel = listedModelIn(model, modelsOf(backend)) || model;
  const efforts = effortsForModel(backend, listedModel);
  // WHAT THE PICKER SHOWS IS WHAT SAVE SENDS: a stored "" (the agent's own default, which a package or an older
  // manifest may carry) or a level this model does not take is shown as the model's default level, and Save
  // writes that level, so the pair is explicit from then on.
  const shownEffort = efforts.includes(effort) ? effort : defaultEffortFor(backend, listedModel);
  const pickBackend = (id: string) => {
    setBackend(id);
    if (id === backend) return;
    // A new agent has its own catalog: the pair starts on that agent's defaults, as the server does on Save.
    const m = defaultModelOf(id);
    setModel(m);
    setEffort(defaultEffortFor(id, m));
  };
  const pickModel = (id: string) => {
    setModel(id);
    const list = effortsForModel(backend, id);
    if (!list.includes(effort)) setEffort(defaultEffortFor(backend, id));
  };
  // The agent picker shows once a second expert-capable agent is switched on in Preferences; an expert
  // already on an agent that is off keeps it listed (the server moves it to the next one that is on, `store.settle_backend`), so Save never silently moves it.
  const agents = useAgentBackends();
  const offered = EXPERT_AGENTS.filter((id) => id === backend || agents.backends.some((b) => b.id === id));
  const backendOff = !agents.backends.some((b) => b.id === backend);
  const runsOn = useExpertAgent(backend);
  const subject = useMemo(() => ({ id: s?.id, name: name || "Expert", face }), [s?.id, name, face]);
  const ok = !!name.trim() && !!about.trim();
  // The server's words for a Save it refused. One about a pattern (experts/places.py `clean`) belongs to that field.
  const [refused, setRefused] = useState("");
  const badPattern = /pattern|regular expression|has:|re:/.test(refused);
  const livesRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!badPattern) return;
    livesRef.current?.focus();
    // The message is the field's last line: bring it into the form's own scroll area.
    livesRef.current?.parentElement?.lastElementChild?.scrollIntoView?.({ block: "nearest" });
  }, [badPattern, refused]);
  const save = async () => {
    if (!ok) return;
    const body = { name: name.trim(), about: about.trim(), folder: folder.trim(), face: faceOf(subject), backend,
      model: listedModel, effort: efforts.length ? shownEffort : "", places: parsePatterns(livesIn) };
    setRefused("");
    let why = "";
    const r = await actExpert(() => (s ? expertApi.patch(s.id, body) : expertApi.create(body)).catch((e: unknown) => {
      why = e instanceof Error ? e.message : String(e);
      throw e;
    }));
    if (!r) { setRefused(why); return; }
    onClose();
    if (!s) select(r.id);
  };
  // The avatar popover's outside press must not also close the dialog (CreateBot.tsx `busy`).
  const busy = useRef(false);
  const [tab, setTab] = useState<"general" | "skills">(initialTab ?? "general");
  /** askConfirm with the dialog held open while it is up (the Skills section's delete). */
  const confirm = async (title: string, text: string) => {
    busy.current = true;
    try { return await askConfirm(title, text); } finally { busy.current = false; }
  };
  const holdFor = (open: boolean) => { if (open) busy.current = true; else window.setTimeout(() => { busy.current = false; }, 0); };

  return (
    <Dialog open modal={false} onOpenChange={(open) => { if (!open && !busy.current) onClose(); }}>
      <DialogContent showCloseButton={false} className={cn(DIALOG_CLASS, DIALOG_SIZE)}>
        <DialogHeader className={HEADER_CLASS}>
          <DialogTitle>{s ? `${s.name} settings` : "New expert"}</DialogTitle>
          <DialogDescription>
            An expert knows one subject, remembers what you teach it in its chat, and helps your tasks with it.
            {s?.app_name ? ` This one is from ${s.app_name}.` : ""}
          </DialogDescription>
        </DialogHeader>
        <div className={cn("flex min-h-0 flex-1 px-6 pb-5", s ? "gap-6" : "gap-8")}>
          {s ? (
            <nav className="-ml-2.5 flex w-36 shrink-0 flex-col gap-0.5 self-start" aria-label="Settings sections">
              {([["general", "General"], ["skills", "Skills"]] as const).map(([t, l]) => (
                <button key={t} type="button" aria-current={tab === t ? "page" : undefined} onClick={() => setTab(t)}
                  className={cn("flex h-8 w-full cursor-pointer appearance-none items-center rounded-md border-0 bg-transparent px-2.5 text-sm outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50",
                    tab === t ? "bg-foreground/[0.08] font-medium text-foreground" : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground")}>
                  {l}
                </button>
              ))}
            </nav>
          ) : null}
          {s && tab === "skills" ? (
            <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto" data-sec="skills">
              <ExpertSkillsSection s={s} confirm={confirm} />
            </div>
          ) : <>
          <aside className={cn("flex shrink-0 flex-col items-center gap-5 self-start", s ? "w-40" : "w-64")}>
            <FacePopover subject={subject} onPick={setFace} onOpenChange={holdFor} className="w-fit flex-col gap-2" title="Edit avatar">
              <span className="size-28 [&>svg]:block [&>svg]:size-full"><Face b={subject} /></span>
              <span className="text-xs text-muted-foreground group-hover:text-foreground">Edit avatar</span>
            </FacePopover>
          </aside>
          <FieldGroup className="min-h-0 min-w-0 flex-1 overflow-y-auto">
            <Field>
              <FieldLabel htmlFor="spname">Name</FieldLabel>
              <Input id="spname" autoFocus placeholder="e.g. Canvas" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field>
              <FieldLabel htmlFor="spabout">What it knows</FieldLabel>
              <Textarea id="spabout" rows={3} className="max-h-56" value={about} onChange={(e) => setAbout(e.target.value)}
                placeholder="e.g. Building canvases: layout, the UDFs they call, and how we name things." />
            </Field>
            <Field>
              <FieldLabel htmlFor="spfolder">Folder (optional)</FieldLabel>
              <Input id="spfolder" placeholder="/path/to/project" value={folder} onChange={(e) => setFolder(e.target.value)} />
              <FieldDescription>A task working in this folder gets its guidance by itself.</FieldDescription>
            </Field>
            <Field data-invalid={badPattern || undefined}>
              <FieldLabel htmlFor="spplaces">Lives in (optional)</FieldLabel>
              <Textarea id="spplaces" ref={livesRef} rows={2} className="max-h-40 font-mono text-xs" spellCheck={false} value={livesIn}
                aria-invalid={badPattern || undefined} aria-describedby={badPattern ? "spplaces-err" : undefined}
                onChange={(e) => { setLivesIn(e.target.value); if (badPattern) setRefused(""); }}
                placeholder={"~/projects/*\nhas:canvas.toml"} />
              <FieldDescription>
                One per line: a folder path (<code>*</code> matches any name), <code>has:name</code> for any folder that holds
                a file or folder of that name, or <code>re:</code> and a regular expression. It keeps one chat and a memory
                in each folder it lives in. Empty: it lives nowhere.
              </FieldDescription>
              {badPattern ? <FieldError id="spplaces-err">{refused}</FieldError> : null}
            </Field>
            {offered.length > 1 ? (
              <Field>
                <FieldLabel htmlFor="spagent">Agent</FieldLabel>
                <NativeSelect className="w-full" id="spagent" value={backend} onChange={(e) => pickBackend(e.target.value)}>
                  {offered.map((id) => <NativeSelectOption key={id} value={id}>{agentLabel(id)}</NativeSelectOption>)}
                </NativeSelect>
                <FieldDescription>
                  {backendOff
                    ? (runsOn !== backend
                      ? <>{agentLabel(backend)} is off in <a href={AGENT_PREFS_URL}>Preferences</a>; the expert moves to {agentLabel(runsOn)}.</>
                      : <>{agentLabel(backend)} is off in <a href={AGENT_PREFS_URL}>Preferences</a>; its chat and learning wait until it is on.</>)
                    : "Runs its chat, breakouts and learning. Changing it starts a new chat; the old one stays above as the earlier conversation."}
                </FieldDescription>
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor="spmodel">Model</FieldLabel>
              <NativeSelect className="w-full" id="spmodel" value={listedModel} onChange={(e) => pickModel(e.target.value)}>
                {models.map((m) => {
                  const note = modelDescription(m.id);
                  return <NativeSelectOption key={m.id} value={m.id}>{note ? `${m.label} · ${note}` : m.label}</NativeSelectOption>;
                })}
                {models.some((m) => m.id === listedModel) ? null : <NativeSelectOption value={listedModel}>{listedModel}</NativeSelectOption>}
              </NativeSelect>
              <FieldDescription>Its chat, breakouts and learning all run on this model. Applies from the next message.</FieldDescription>
            </Field>
            {efforts.length ? (
              <Field>
                <FieldLabel htmlFor="speffort">Thinking</FieldLabel>
                <NativeSelect className="w-full" id="speffort" value={shownEffort} onChange={(e) => setEffort(e.target.value)}>
                  {efforts.map((v) => <NativeSelectOption key={v} value={v}>{effortLabel(v)}</NativeSelectOption>)}
                </NativeSelect>
                <FieldDescription>How much it thinks per step.</FieldDescription>
              </Field>
            ) : null}
          </FieldGroup>
          </>}
        </div>
        <DialogFooter className={FOOTER_CLASS}>
          {refused && !badPattern ? <p role="alert" className="mr-auto min-w-0 self-center text-left text-xs text-destructive">{refused}</p> : null}
          <Button variant="outline" onClick={onBack || onClose}>Cancel</Button>
          <Button disabled={!ok} onClick={() => void save()}>{s ? "Save" : "Create expert"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
