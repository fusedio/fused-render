// An expert's Settings › Skills: its Claude Code skills (.claude/skills/<name>/SKILL.md in its home) as cards (Edit,
// delete with a confirm) and the hand-written form (Name, When to use, Instructions). The bots' SkillsSection.tsx in
// look; an expert's skill has a description in place of trigger words, and it learns by itself, so no Learn button.
// Every op saves at once and answers with the new list; nothing here goes through the dialog's Save.
// A character's skills (Canvas Bot; dialogs/CharacterSkills.tsx) use the same form through `api` and `who`.
import { useEffect, useMemo, useRef, useState } from "react";
import { Trash2Icon } from "lucide-react";
import { Button } from "@platform/shadcn/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@platform/shadcn/ui/field";
import { Input } from "@platform/shadcn/ui/input";
import { Textarea } from "@platform/shadcn/ui/textarea";
import { expertApi, type ExpertSkill } from "../lib/api";
import { revealWithin } from "../lib/scroll";
import { actExpert, errMsg } from "../state/store";
import { CARD_CLASS } from "./shell";

/** A skill as the form lists it. `locked`: shown, never edited or deleted here (one that shipped with its owner). */
export type SkillRow = Pick<ExpertSkill, "name" | "description" | "body"> & { locked?: boolean };
/** Where the skills are kept: each call answers with the list after it, or undefined when it was refused (and said so). */
export interface SkillsApi {
  list: () => Promise<SkillRow[]>;
  save: (name: string, body: { description: string; body: string; new?: boolean }) => Promise<SkillRow[] | undefined>;
  remove: (name: string) => Promise<SkillRow[] | undefined>;
}

export interface ExpertSkillsSectionProps {
  s: { id: string };
  /** askConfirm with the dialog held open while it is up (ExpertDialog owns the `busy` ref). */
  confirm: (title: string, text: string) => Promise<boolean>;
  /** Default: the expert's own routes (/api/experts/<id>/skills). */
  api?: SkillsApi;
  /** Who the skills belong to, as the sentences say it. Default: "the expert". */
  who?: string;
  /** Open on this skill's form. */
  edit?: string;
}

/** What the server takes for a new skill's folder name (home.py SKILL_NAME). */
const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 64);

export function ExpertSkillsSection({ s, confirm, api: given, who = "the expert", edit: editFirst }: ExpertSkillsSectionProps) {
  const api = useMemo<SkillsApi>(() => given ?? {
    list: () => expertApi.skills(s.id).then((r) => r.skills),
    save: (name, body) => actExpert(() => expertApi.saveSkill(s.id, name, body)).then((r) => r?.skills),
    remove: (name) => actExpert(() => expertApi.deleteSkill(s.id, name)).then((r) => r?.skills),
  }, [given, s.id]);
  const Who = who.charAt(0).toUpperCase() + who.slice(1);
  const [sk, setSk] = useState<SkillRow[] | null>(null);
  const [err, setErr] = useState("");
  const [form, setForm] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);  // the skill's name while editing an existing one
  const [name, setName] = useState(""), [description, setDescription] = useState(""), [body, setBody] = useState("");
  const opened = useRef(false);
  useEffect(() => {
    let live = true;
    void api.list().then((rows) => {
      if (!live) return;
      setSk(rows);
      // The one the dialog was opened on (a card's Edit in the pane), once.
      const first = editFirst && !opened.current ? rows.find((k) => k.name === editFirst && !k.locked) : undefined;
      opened.current = true;
      if (first) edit(first);
    }, (e) => { if (live) setErr(errMsg(e)); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);
  // The form opens under the list: bring it into view inside the dialog's own scroller only ([data-sec]).
  const focusForm = (id: string) => requestAnimationFrame(() => {
    const el = document.getElementById("xsform");
    revealWithin(el?.closest<HTMLElement>("[data-sec]") ?? null, el);
    document.getElementById(id)?.focus({ preventScroll: true });
  });
  // Which draft the form holds: a save that finishes closes the form only if it still holds the draft it sent.
  const draft = useRef(0);
  const edit = (k: SkillRow) => {
    draft.current++;
    setEditing(k.name); setName(k.name); setDescription(k.description); setBody(k.body); setForm(true); focusForm("xsdesc");
  };
  const blank = () => { draft.current++; setEditing(null); setName(""); setDescription(""); setBody(""); setForm(true); focusForm("xsname"); };
  const del = async (k: SkillRow) => {
    if (!(await confirm(`Delete the skill "${k.name}"?`, `${Who} stops using it.`))) return;
    const rows = await api.remove(k.name);
    if (!rows) return;
    setSk(rows);
    if (editing === k.name) { setForm(false); setEditing(null); }
  };
  const finalName = editing ?? slug(name).replace(/-+$/, "");
  const save = async () => {
    const mine = draft.current;
    const rows = await api.save(finalName, { description, body, ...(editing ? {} : { new: true }) });
    if (!rows) return;  // refused (the banner says why): the draft stays for another try
    setSk(rows);
    if (draft.current === mine) { setForm(false); setEditing(null); }
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-[13px] leading-5 text-muted-foreground">A skill is a set of instructions for one kind of work. {Who}, and a task it helps, reads a skill when its description fits the work. {Who} also writes skills itself as it learns.</p>
      {err ? <p className="m-0 text-sm text-destructive" role="alert">{err}</p> : null}
      <div className="flex flex-col gap-3" id="xslist">
        {!sk ? (err ? null : <p className="m-0 text-sm text-muted-foreground">Loading…</p>) : sk.length ? sk.map((k) => (
          <section key={k.name} className={CARD_CLASS} data-name={k.name}>
            <div className="flex items-start justify-between gap-4">
              <div className="flex min-w-0 flex-col gap-1">
                <div className="text-[15px] font-medium">{k.name}</div>
                <div className="text-[13px] leading-5 text-muted-foreground">{k.description}</div>
              </div>
              {k.locked ? null : (
                <div className="flex shrink-0 items-center gap-1">
                  <Button variant="outline" size="sm" data-op="edit" onClick={() => edit(k)}>Edit</Button>
                  <Button variant="ghost" size="icon-xs" data-op="delete" aria-label={`Delete ${k.name}`} title="Delete" className="text-muted-foreground hover:text-destructive" onClick={() => { void del(k); }}><Trash2Icon /></Button>
                </div>
              )}
            </div>
            {k.body ? <div className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-5 text-muted-foreground">{k.body}</div> : null}
          </section>
        )) : <p className="m-0 text-sm text-muted-foreground">No skills yet. Write one here, or tell {who} in its chat.</p>}
      </div>
      <div><Button id="xsnew" variant="outline" disabled={!sk} onClick={blank}>Write a skill</Button></div>
      {form ? (
        <FieldGroup id="xsform" className={CARD_CLASS}>
          <Field>
            <FieldLabel htmlFor="xsname">Name</FieldLabel>
            <Input id="xsname" placeholder="e.g. canvas-layout" disabled={!!editing} value={name} onChange={(e) => setName(slug(e.target.value))} />
            <FieldDescription>{editing ? "A skill keeps its name." : "Lowercase letters, digits and dashes."}</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="xsdesc">When to use it</FieldLabel>
            <Textarea id="xsdesc" rows={2} placeholder="e.g. Use when laying out a canvas or moving its nodes." value={description} onChange={(e) => setDescription(e.target.value)} />
            <FieldDescription>{Who} picks a skill by this description.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="xsbody">Instructions</FieldLabel>
            <Textarea id="xsbody" rows={9} className="max-h-80" placeholder={"1. …\n2. …"} value={body} onChange={(e) => setBody(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button id="xscancel" variant="outline" onClick={() => { setForm(false); setEditing(null); }}>Cancel</Button>
            <Button id="xssave" disabled={!finalName || !description.trim()} onClick={() => { void save(); }}>{editing ? "Save skill" : "Add skill"}</Button>
          </div>
        </FieldGroup>
      ) : null}
    </div>
  );
}
