// The `.fusedexpert` package's INSTALL PAGE (docs/experts.md §17): BotFilePage's twin for an expert, built from
// the same @platform/ui/appstore blocks. Rendered IN PLACE by the shell (shell/App.tsx ExpertFileView) for
// /explorer/view|embed/<path>.fusedexpert, so a double-click, a click in a listing and a drop on the Bots page
// (which uploads the bytes first, then navigates here) all land on one page.
//
// Nothing in the file runs here. The page reads the read-only probe (GET /api/experts/file/install) and its one
// action POSTs the install, which makes a NEW expert (a taken name gets a number) or, when the probe found this
// package's expert already here and the reader kept "Update it", updates that one in place; then opens it. The
// file's skills and memory become what an agent reads, so they are listed before the button and memory has its
// own tick. An update replaces the skills the package brought (a skill of the same name written here included) and
// keeps the ones written on this Mac, for an expert installed from a file by this version or later: only such an
// install stamps which skills it brought (experts/expertfile.py), and the probe does not say whether this one did,
// so the page words it as that condition rather than promising it. The first submit pins the choice (mode, memory):
// the radio and the tick lock, and a Retry after an error re-sends exactly that.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Brain, FolderOpen, ShieldCheck } from "lucide-react";
import {
  ActionPill,
  DetailBody,
  DetailHero,
  DetailLayout,
  DetailSection,
  DetailSkeleton,
  Delayed,
  InfoList,
  InfoStrip,
  StatusCallout,
  TrustCard,
  plainClick,
  type ActionPillProps,
  type BackLink,
  type InfoListRow,
  type InfoStripItem,
  type TrustItem,
} from "@platform/ui/appstore";
import { Checkbox } from "@platform/shadcn/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@platform/shadcn/ui/radio-group";
import { basename, dirname } from "@platform/lib/format";
import { useDocumentTitle } from "@platform/lib/hooks";
import { navReach } from "@platform/lib/nav-history";
import { notify } from "@platform/lib/notifications";
import { IS_EMBED, IS_TOP_EMBED, navigateUrl, viewUrlForFsPath } from "@platform/lib/router";
import { leaveTopEmbed } from "@platform/lib/workspace-bridge";
import { botHref } from "../routes";
import { Face } from "../components/Face";
import { defaultMode, expertMatch, install, isBusy, probe as getProbe, type ExpertFileMode, type ExpertFileProbe } from "./expertfile";

function shortDate(iso: string | null | undefined): string | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

const AGENT: Record<string, string> = { claude: "Claude", copilot: "Copilot", cursor: "Cursor" };

// The expert's page (the Bots page lists experts beside bots, under the same /bots/<id> route): the same three
// cases as BotFilePage's openBot.
function openExpert(id: string) {
  const href = botHref(id);
  if (IS_TOP_EMBED) leaveTopEmbed(href);
  else if (IS_EMBED) {
    try {
      (window.top ?? window).location.assign(href);
    } catch {
      location.assign(href);
    }
  } else navigateUrl(href);
}

type Phase = { kind: "idle" } | { kind: "installing" } | { kind: "done"; id: string; name: string } | { kind: "error"; message: string; busy?: boolean };
/** What the first submit sent; a Retry re-sends it. */
type Sent = { memory: boolean; target?: string };

export function ExpertFilePage({ path }: { path: string }) {
  const [probe, setProbe] = useState<ExpertFileProbe | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [memory, setMemory] = useState(false);
  /** Update the expert already here, or install as a new one (only offered when the probe found a match). */
  const [chosenMode, setChosenMode] = useState<ExpertFileMode>("new");
  const [sent, setSent] = useState<Sent | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (openTimer.current) clearTimeout(openTimer.current);
    },
    [],
  );
  const fileName = basename(path);
  const name = probe?.name || fileName.replace(/\.fusedexpert$/i, "");
  useDocumentTitle(name);

  useEffect(() => {
    let live = true;
    getProbe(path)
      .then((p) => {
        if (!live) return;
        setProbe(p);
        setError(null);
        // Memory is on when the file carries it (the person installing chose to open a file that has it) for a
        // new expert; an update keeps the expert's own memory unless asked.
        const m = defaultMode(expertMatch(p));
        setChosenMode(m);
        setMemory(p.memory && m === "new");
      })
      .catch((e: Error & { status?: number }) => {
        if (!live) return;
        // Experts switched off: every /api/experts route answers the unknown-path 404.
        setError(e.status === 404 ? "Experts are switched off. Turn them on in Preferences, then open this file again." : e.message || "Couldn't read this expert package");
      });
    return () => {
      live = false;
    };
  }, [path]);

  const canBack = navReach().back && !IS_TOP_EMBED;
  const back: BackLink | undefined = canBack
    ? { label: "Back", href: viewUrlForFsPath(dirname(path)), onClick: plainClick(() => history.back()) }
    : undefined;

  if (!probe) {
    return (
      <DetailLayout back={back}>
        {error ? (
          <StatusCallout tone="warn" title={/no such file/i.test(error) ? "Expert package not found" : "Couldn't open this expert package"}>
            {error}
          </StatusCallout>
        ) : (
          <Delayed>
            <DetailSkeleton />
          </Delayed>
        )}
      </DetailLayout>
    );
  }

  const p = probe;
  const match = expertMatch(p);
  const ex = match.existing;
  // From the first submit on the choice is the pinned one, in the error phase too (a Retry resends it).
  const busy = sent !== null || phase.kind === "installing" || phase.kind === "done";
  const updating = sent ? !!sent.target : chosenMode === "update" && !!ex;
  const verb = updating ? "Updated" : "Installed";
  const renamed = !updating && p.install_name !== p.name;

  // Switching the radio resets memory to that mode's default (on for a new expert, off for an update).
  const chooseMode = (v: ExpertFileMode) => {
    setChosenMode(v);
    setMemory(p.memory && v === "new");
  };

  // `force`: the update was refused because the expert is working, and the reader chose to stop it.
  const run = async (force = false) => {
    const body: Sent = sent ?? { memory: p.memory && memory, ...(updating && ex ? { target: ex.id } : {}) };
    if (!sent) setSent(body);
    setPhase({ kind: "installing" });
    try {
      const r = await install(path, body.memory, body.target, force);
      setPhase({ kind: "done", id: r.id, name: r.name });
      notify({ title: `${r.name} ${body.target ? "updated" : "installed"}`, tone: "info" });
      openTimer.current = setTimeout(() => openExpert(r.id), 700);
    } catch (e) {
      setPhase({ kind: "error", message: (e as Error).message || "Install failed", busy: isBusy(e) });
    }
  };

  let pill: ActionPillProps;
  let note: ReactNode;
  if (phase.kind === "installing") {
    pill = { state: "progress", progress: null, label: updating ? "Updating" : "Installing" };
    note = updating ? "Updating the expert…" : "Creating the expert…";
  } else if (phase.kind === "done") {
    const id = phase.id;
    pill = { state: "open", label: "Open expert", onClick: () => openExpert(id) };
    note = <b>{verb} · opening…</b>;
  } else if (phase.kind === "error") {
    pill = { state: "retry", title: phase.message, onClick: () => void run() };
    note = phase.busy ? (
      <span className="flex flex-col items-start gap-1">
        <span className="is-error">{phase.message}</span>
        <button
          type="button"
          className="as-link-btn"
          title="Ends its open chats and its learning run, then updates it. A reply it was writing is cut off; the notes it was learning from wait for its next run."
          onClick={() => void run(true)}
        >
          Stop it and update
        </button>
      </span>
    ) : (
      <span className="is-error">{phase.message}</span>
    );
  } else {
    pill = { state: "get", emphasis: "filled", wide: true, label: updating ? "Update expert" : "Install expert", onClick: () => void run() };
    note = updating
      ? `Updates ${ex?.name || "the expert"} in place`
      : renamed
        ? `An expert named ${p.name} is already here; this one installs as ${p.install_name}`
        : "Installs as a new expert";
  }

  const exported = shortDate(p.exported_at);
  const strip: InfoStripItem[] = [
    { label: "Skills", value: String(p.skills.length), caption: p.skills.length === 1 ? "Skill" : "Skills" },
    { label: "Memory", value: p.memory ? "Yes" : "No", caption: p.memory ? "In this file" : "Not in this file" },
    { label: "Agent", value: AGENT[p.run_backend] ?? p.run_backend, caption: "Runs on" },
    { label: "Exported", value: exported ?? "—", caption: "Export date" },
  ];

  const rows: InfoListRow[] = [
    { label: "Name", value: updating ? ex?.name || p.name : p.install_name },
    // An update leaves the expert's agent and folder as they are.
    { label: "Agent", value: updating ? "Unchanged" : (AGENT[p.run_backend] ?? p.run_backend) },
    { label: "Folder", value: updating ? "Unchanged" : "None" },
  ];

  const trust: TrustItem[] = [
    {
      key: "instructions",
      icon: <ShieldCheck size={16} strokeWidth={2} />,
      title: "Its skills are instructions an agent follows",
      detail: "Install an expert only from someone you trust.",
    },
    {
      key: "folder",
      icon: <FolderOpen size={16} strokeWidth={2} />,
      title: updating ? "Keeps its folder, chats and learning" : "Starts with no folder",
      detail: updating
        ? "What it knows, its subject and the skills it came with are replaced by the file's. If it was installed from a file by this version of Fused Render or later, skills written on this Mac are kept unless the file has one of the same name."
        : "The exporter's folder is not in the file; set one in its Settings.",
      tone: "ok",
    },
    {
      key: "memory",
      icon: <Brain size={16} strokeWidth={2} />,
      title: updating
        ? p.memory && memory
          ? "Memory: replaced with the file's"
          : "Memory: keeps its own"
        : p.memory
          ? memory
            ? "Memory: included"
            : "Memory: left out"
          : "Memory: not in this file",
      detail: p.memory ? "What its author's expert remembered." : undefined,
    },
  ];

  const memoryToggle = p.memory ? (
    <label className="flex cursor-pointer items-center gap-2 text-[13px]">
      <Checkbox checked={memory} disabled={busy} onCheckedChange={(c) => setMemory(!!c)} />
      {updating ? "Replace its memory with the file's" : "Include what it remembers"}
    </label>
  ) : undefined;

  // The expert is already here: say so, and let the reader update it or install a second one (BotFilePage's card).
  const alreadyHere = ex ? (
    <TrustCard
      title={null}
      items={[
        {
          key: "existing",
          icon: (
            <span className="block size-7 [&>svg]:block [&>svg]:size-full">
              <Face b={{ id: ex.id, name: ex.name, face: ex.face }} />
            </span>
          ),
          title: (
            <>
              <span className="font-normal">Already here as </span>
              {ex.name}
            </>
          ),
          detail:
            match.state === "same"
              ? "Already up to date."
              : match.state === "diverged"
                ? "Edited here since it was installed. Updating replaces the edits to what it knows and to the skills it came with. If it was installed from a file by this version of Fused Render or later, skills written on this Mac are kept."
                : undefined,
        },
      ]}
      footer={
        <RadioGroup value={updating ? "update" : "new"} disabled={busy} onValueChange={(v) => chooseMode(v as ExpertFileMode)} className="gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground">
            <RadioGroupItem value="update" />
            Update it
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground">
            <RadioGroupItem value="new" />
            Install as a new expert
          </label>
        </RadioGroup>
      }
    />
  ) : null;

  const main = (
    <>
      <DetailSection title="What it knows">
        <p className="whitespace-pre-wrap text-[14px] leading-relaxed">{p.about}</p>
      </DetailSection>
      {p.subject && (
        <DetailSection title="Subject">
          <p className="whitespace-pre-wrap text-[14px] leading-relaxed">{p.subject}</p>
        </DetailSection>
      )}
      <DetailSection title="Skills">
        {p.skills.length ? (
          <ul className="flex flex-col">
            {p.skills.map((s) => (
              <li key={s.name} className="flex flex-col gap-0.5 border-b border-border py-2.5 last:border-b-0">
                <span className="text-[14px] font-medium">{s.name}</span>
                {s.description && <span className="text-[13px] text-muted-foreground">{s.description}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[14px] text-muted-foreground">This expert comes with no skills.</p>
        )}
      </DetailSection>
    </>
  );

  return (
    <DetailLayout back={back}>
      <DetailHero
        icon={
          <span className="block size-28 [&>svg]:block [&>svg]:size-full">
            <Face b={{ id: path, name: p.name, face: p.face }} />
          </span>
        }
        name={updating ? name : p.install_name}
        subtitle="A Fused expert, packed into one file."
        author={<span title={path}>{fileName}</span>}
        actions={<ActionPill size="lg" {...pill} />}
        actionsNote={note}
      />
      <InfoStrip items={strip} />
      <DetailBody
        main={main}
        aside={
          <>
            <InfoList rows={rows} />
            {alreadyHere}
            <TrustCard items={trust} footer={memoryToggle} />
          </>
        }
      />
    </DetailLayout>
  );
}

export default ExpertFilePage;
