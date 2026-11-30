// The `.fusedexpert` package's INSTALL PAGE (docs/experts.md §17): BotFilePage's twin for an expert, built from
// the same @platform/ui/appstore blocks. Rendered IN PLACE by the shell (shell/App.tsx ExpertFileView) for
// /explorer/view|embed/<path>.fusedexpert, so a double-click, a click in a listing and a drop on the Bots page
// (which uploads the bytes first, then navigates here) all land on one page.
//
// Nothing in the file runs here. The page reads the read-only probe (GET /api/experts/file/install) and its one
// action POSTs the install, which always makes a NEW expert (a taken name gets a number) and then opens it. The
// file's skills and memory become what an agent reads, so they are listed before the button and memory has its
// own tick. After the first submit the action never fires again from this mount: a second POST would make a
// second expert.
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
import { basename, dirname } from "@platform/lib/format";
import { useDocumentTitle } from "@platform/lib/hooks";
import { navReach } from "@platform/lib/nav-history";
import { notify } from "@platform/lib/notifications";
import { IS_EMBED, IS_TOP_EMBED, navigateUrl, viewUrlForFsPath } from "@platform/lib/router";
import { botHref } from "../routes";
import { Face } from "../components/Face";
import { install, probe as getProbe, type ExpertFileProbe } from "./expertfile";

function shortDate(iso: string | null | undefined): string | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

const AGENT: Record<string, string> = { claude: "Claude", copilot: "Copilot" };

// The expert's page (the Bots page lists experts beside bots, under the same /bots/<id> route): the same three
// cases as BotFilePage's openBot.
function openExpert(id: string) {
  const href = botHref(id);
  if (IS_TOP_EMBED) location.assign(href);
  else if (IS_EMBED) {
    try {
      (window.top ?? window).location.assign(href);
    } catch {
      location.assign(href);
    }
  } else navigateUrl(href);
}

type Phase = { kind: "idle" } | { kind: "installing" } | { kind: "done"; id: string; name: string } | { kind: "error"; message: string };

export function ExpertFilePage({ path }: { path: string }) {
  const [probe, setProbe] = useState<ExpertFileProbe | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [memory, setMemory] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (openTimer.current) clearTimeout(openTimer.current);
    },
    [],
  );
  const fileName = basename(path);
  const name = probe?.install_name || fileName.replace(/\.fusedexpert$/i, "");
  useDocumentTitle(name);

  useEffect(() => {
    let live = true;
    getProbe(path)
      .then((p) => {
        if (!live) return;
        setProbe(p);
        setError(null);
        // On when the file carries it: the person installing chose to open a file that has it.
        setMemory(p.memory);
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
  const busy = phase.kind === "installing" || phase.kind === "done";
  const renamed = p.install_name !== p.name;

  const run = async () => {
    setPhase({ kind: "installing" });
    try {
      const r = await install(path, p.memory && memory);
      setPhase({ kind: "done", id: r.id, name: r.name });
      notify({ title: `${r.name} installed`, tone: "info" });
      openTimer.current = setTimeout(() => openExpert(r.id), 700);
    } catch (e) {
      setPhase({ kind: "error", message: (e as Error).message || "Install failed" });
    }
  };

  let pill: ActionPillProps;
  let note: ReactNode;
  if (phase.kind === "installing") {
    pill = { state: "progress", progress: null, label: "Installing" };
    note = "Creating the expert…";
  } else if (phase.kind === "done") {
    const id = phase.id;
    pill = { state: "open", label: "Open expert", onClick: () => openExpert(id) };
    note = <b>Installed · opening…</b>;
  } else if (phase.kind === "error") {
    pill = { state: "retry", title: phase.message, onClick: () => void run() };
    note = <span className="is-error">{phase.message}</span>;
  } else {
    pill = { state: "get", emphasis: "filled", wide: true, label: "Install expert", onClick: () => void run() };
    note = renamed ? `An expert named ${p.name} is already here; this one installs as ${p.install_name}` : "Installs as a new expert";
  }

  const exported = shortDate(p.exported_at);
  const strip: InfoStripItem[] = [
    { label: "Skills", value: String(p.skills.length), caption: p.skills.length === 1 ? "Skill" : "Skills" },
    { label: "Memory", value: p.memory ? "Yes" : "No", caption: p.memory ? "In this file" : "Not in this file" },
    { label: "Agent", value: AGENT[p.run_backend] ?? p.run_backend, caption: "Runs on" },
    { label: "Exported", value: exported ?? "—", caption: "Export date" },
  ];

  const rows: InfoListRow[] = [
    { label: "Name", value: p.install_name },
    { label: "Agent", value: AGENT[p.run_backend] ?? p.run_backend },
    { label: "Folder", value: "None" },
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
      title: "Starts with no folder",
      detail: "The exporter's folder is not in the file; set one in its Settings.",
      tone: "ok",
    },
    {
      key: "memory",
      icon: <Brain size={16} strokeWidth={2} />,
      title: p.memory ? (memory ? "Memory: included" : "Memory: left out") : "Memory: not in this file",
      detail: p.memory ? "What its author's expert remembered." : undefined,
    },
  ];

  const memoryToggle = p.memory ? (
    <label className="flex cursor-pointer items-center gap-2 text-[13px]">
      <Checkbox checked={memory} disabled={busy} onCheckedChange={(c) => setMemory(!!c)} />
      Include what it remembers
    </label>
  ) : undefined;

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
        name={name}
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
            <TrustCard items={trust} footer={memoryToggle} />
          </>
        }
      />
    </DetailLayout>
  );
}

export default ExpertFilePage;
