// The Allow button on a tool auto mode refused. A context rather than a prop
// threaded through Transcript → Turn → SegmentView → ToolChip, like the task
// index: only a denied chip reads it. `null` — the default, and what the chat
// provides for a view nothing can be sent from (history only, another agent) —
// draws the denial with no button.
import { createContext, useContext } from "react";

export type AllowDenied = (toolUseId: string) => Promise<void>;

export const AllowDeniedContext = createContext<AllowDenied | null>(null);

export function useAllowDenied(): AllowDenied | null {
  return useContext(AllowDeniedContext);
}

// The risk read on a refused call: the severity pill and one-sentence summary
// a permission card shows. `watch` starts the read (or replays the cached one)
// and calls `onRead` each time more is known; it returns the unsubscribe.
// `null` draws the denial without a read.
export type DeniedRead = { severity: string; summary: string; failed?: boolean };
export type DeniedRisk = (toolUseId: string, onRead: (read: DeniedRead) => void) => () => void;

export const DeniedRiskContext = createContext<DeniedRisk | null>(null);

export function useDeniedRisk(): DeniedRisk | null {
  return useContext(DeniedRiskContext);
}

// Whether the chat has a turn running: an approved call is "retrying" until it ends.
export const ChatBusyContext = createContext(false);

export function useChatBusy(): boolean {
  return useContext(ChatBusyContext);
}
