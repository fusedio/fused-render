import type { Bot } from "@apps/bots/lib/api";
import { botHref, listHref } from "@apps/bots/routes";
import { Face } from "@apps/bots/components/Face";
import { botStatusWords } from "@platform/lib/bot-status";
import { botHasUnread } from "@platform/lib/botsPulse";
import { BotDot } from "@platform/ui/BotDot";
import { useHomeBots } from "../data";
import { homeBots } from "../bots";
import { itemCapacity, type Widget } from "../layout";
import { BigCount, EmptyLine, ErrorLine, ItemList, ListSkeleton, type WidgetItem } from "./bits";

const TONE: Record<string, "ok" | "warn" | "err" | "idle"> = {
  running: "ok",
  waiting: "warn",
  error: "err",
  paused: "idle",
};

export function toItem(b: Bot): WidgetItem {
  // step/title survive a run, and a settled bot's note can be a stale running-phase one, so only running, waiting and error show detail.
  // A run start resets step and note but not title: a step-0 running bot shows its note (e.g. a model download), not the last run's page.
  const step = b.step && b.step_cap ? `step ${b.step}/${b.step_cap}` : "";
  const detail = b.status === "running" ? (step ? `${step} · ${b.title || b.note || ""}`.replace(/ · $/, "") : b.note)
    : b.status === "waiting" || b.status === "error" ? b.note : "";
  // ONE STATUS, ONE WORD (D1691): the status says itself once, in the pill, in every surface's words
  // (platform/lib/bot-status) — no "Something went wrong" under "error", no "Idle" beside "idle". Under the name,
  // like the Bots page's row: the detail, else the last thing said. Idle says nothing.
  const words = botStatusWords(b.status);
  return {
    key: b.id,
    name: b.name,
    // The one bot dot on its face (D1639): blinking yellow in progress, red
    // blocked, green unread, none when done.
    icon: (
      <span className="hw-bot-face">
        <Face b={b} />
        <BotDot status={b.status} unread={botHasUnread(b)} blocked={!!b.control && b.control_by === "bot"} />
      </span>
    ),
    sub: detail || b.last_text || undefined,
    href: botHref(b.id),
    pill: words ? { label: words, tone: TONE[b.status] ?? "idle" } : undefined,
  };
}

export function BotsWidget({ widget }: { widget: Widget }) {
  const { data, error, retry } = useHomeBots();
  if (error && !data) {
    return (
      <div className="hw-body">
        <ErrorLine message="Couldn't reach bots. Turn Bots on in Preferences if it's off." onRetry={retry} />
      </div>
    );
  }
  if (!data) return <div className="hw-body"><ListSkeleton rows={3} label="Loading bots" /></div>;
  if (!data.length) return <div className="hw-body"><EmptyLine>No bots yet.</EmptyLine></div>;
  if (widget.format === "count") {
    const running = data.filter((b) => b.status === "running").length;
    const waiting = data.filter((b) => b.status === "waiting").length;
    return (
      <div className="hw-body">
        <BigCount
          value={String(running)}
          caption={running === 1 ? "bot running" : "bots running"}
          accent={waiting ? `${waiting} waiting on you` : undefined}
        />
      </div>
    );
  }
  const shown = homeBots(data);
  if (!shown.length) return <div className="hw-body"><EmptyLine>All bots are hidden.</EmptyLine></div>;
  return (
    <div className="hw-body">
      <ItemList items={shown.map(toItem)}cap={itemCapacity(widget.size, "list")} moreHref={listHref()} variant="tall" />
    </div>
  );
}
