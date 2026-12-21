// A character's skills, written by hand (Canvas Bot; platform/lib/characters.ts): the pane's Skills tab opens it
// from "New" and from a card's Edit. The form is the expert's own (ExpertSkillsSection.tsx) on the character's
// routes; a skill that shipped with the character is listed and not edited. Every op saves at once, and the pane's
// list reads again (SKILLS_CHANGED).
import { useMemo, useRef } from "react";
import { characterApi, type Character, type CharacterSkill } from "@platform/lib/characters";
import { cn } from "@platform/lib/utils";
import { Button } from "@platform/shadcn/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@platform/shadcn/ui/dialog";
import { SKILLS_CHANGED } from "../state/character";
import { errMsg, showBanner } from "../state/store";
import { askConfirm } from "./ask";
import { ExpertSkillsSection, type SkillRow, type SkillsApi } from "./ExpertSkillsSection";
import { DIALOG_CLASS, DIALOG_SIZE, FOOTER_CLASS, HEADER_CLASS } from "./shell";

const row = (k: CharacterSkill): SkillRow => ({ name: k.name, description: k.description, body: k.body, locked: k.origin === "shipped" });

export function CharacterSkillsDialog({ c, skill, onClose }: { c: Character; skill?: string; onClose: () => void }) {
  // A confirm over the dialog must not also close it (ExpertDialog.tsx `busy`).
  const busy = useRef(false);
  const confirm = async (title: string, text: string) => {
    busy.current = true;
    try { return await askConfirm(title, text); } finally { busy.current = false; }
  };
  const api = useMemo<SkillsApi>(() => {
    const list = () => characterApi.skills(c.id).then((rows) => rows.map(row));
    // A change, then the list after it; a refusal says why in the banner and answers nothing.
    const then = (call: Promise<unknown>) => call.then(() => { window.dispatchEvent(new Event(SKILLS_CHANGED)); return list(); })
      .catch((e) => { showBanner(errMsg(e)); return undefined; });
    return { list, save: (name, body) => then(characterApi.saveSkill(c.id, name, body)), remove: (name) => then(characterApi.deleteSkill(c.id, name)) };
  }, [c.id]);
  return (
    <Dialog open modal={false} onOpenChange={(open) => { if (!open && !busy.current) onClose(); }}>
      <DialogContent showCloseButton={false} className={cn(DIALOG_CLASS, DIALOG_SIZE)}>
        <DialogHeader className={HEADER_CLASS}>
          <DialogTitle>{c.name} skills</DialogTitle>
          <DialogDescription>What it follows in every canvas it lives in.</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-6 pb-5" data-sec="skills">
          <ExpertSkillsSection s={c} confirm={confirm} api={api} who={c.name} {...(skill ? { edit: skill } : {})} />
        </div>
        <DialogFooter className={FOOTER_CLASS}>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
