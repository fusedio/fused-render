// The note under a tool chip whose call Ask when risky ran without a card
// ("Auto-approved · low risk"), by tool_use_id. A context for the same reason
// as the Allow button on a denied chip: only the chip reads it.
import { createContext, useContext } from "react";

export const AutoApprovedContext = createContext<Readonly<Record<string, string>>>({});

const NONE: Readonly<Record<string, string>> = {};

export function useAutoApproved(): Readonly<Record<string, string>> {
  return useContext(AutoApprovedContext) ?? NONE;
}
