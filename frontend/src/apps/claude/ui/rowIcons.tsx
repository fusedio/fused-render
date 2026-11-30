// The quiet tool row's glyphs (Part 2): one lucide icon per kind, 16px, muted.
import { BookOpen, Brain, Eye, ListChecks, Search, SquarePen, Terminal, Globe, Wrench } from "lucide-react";

import type { RowIconKey } from "../protocol/summaries";

const MAP = {
  read: Eye,
  edit: SquarePen,
  terminal: Terminal,
  search: Search,
  web: Globe,
  skill: BookOpen,
  todo: ListChecks,
  thinking: Brain,
  tool: Wrench,
} as const;

export function RowIcon({ kind }: { kind: RowIconKey }) {
  const Icon = MAP[kind] ?? Wrench;
  return (
    <span className="row-ico" aria-hidden="true">
      <Icon className="size-4" strokeWidth={2} />
    </span>
  );
}
