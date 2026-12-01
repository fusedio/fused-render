// ONE opener for the whole chat. The provider sits at the ClaudeChat root and
// renders at most one `FilePreviewModal`; anything below (tool chips, reply
// markdown, the artifact strip, the Files list) calls `useFilePreview()`.
//
// NO PROVIDER = `null`, deliberately: ArtifactRow also renders on the landing
// page outside any chat, and falls back to its old behaviour there.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { openFileInWorkspaceTab } from "@platform/lib/workspace-bridge";

import "../styles/filepreview.css";
import { resolveAgainst } from "../protocol/filePaths";
import { FilePreviewModal } from "./FilePreviewModal";

export type OpenPreview = (path: string) => void;

const FilePreviewContext = createContext<OpenPreview | null>(null);

export function useFilePreview(): OpenPreview | null {
  return useContext(FilePreviewContext);
}

export { FilePreviewContext };

export function FilePreviewProvider({
  cwd,
  enabled = true,
  sessionKey = null,
  children,
}: {
  cwd?: string | null;
  /** The chat's session id: a different session never inherits an open preview. */
  sessionKey?: string | null;
  /** Off on the landing: no chat, so rows there keep their `window.open`. The
   *  provider stays mounted (the tree under it must not remount when the chat
   *  starts) and only hands out `null`. */
  enabled?: boolean;
  children: ReactNode;
}) {
  const [path, setPath] = useState<string | null>(null);
  // Leaving the chat or switching session drops the file, so coming back never
  // remounts the modal with a leftover path.
  // A brand-new chat goes null -> id when its first turn names the session;
  // that is the same chat, so only a change away from a real key resets.
  const prev = useRef({ enabled, sessionKey });
  useEffect(() => {
    const before = prev.current;
    prev.current = { enabled, sessionKey };
    if (before.enabled !== enabled || (before.sessionKey !== null && before.sessionKey !== sessionKey)) {
      setPath(null);
    }
  }, [enabled, sessionKey]);
  const open = useCallback<OpenPreview>(
    (p) => {
      if (!p) return;
      const resolved = resolveAgainst(p, cwd);
      // In a workspace the file is a tab, not an overlay.
      if (!openFileInWorkspaceTab(resolved)) setPath(resolved);
    },
    [cwd],
  );
  const close = useCallback(() => setPath(null), []);
  const value = useMemo(() => (enabled ? open : null), [open, enabled]);
  return (
    <FilePreviewContext.Provider value={value}>
      {children}
      {enabled && path ? <FilePreviewModal path={path} onClose={close} /> : null}
    </FilePreviewContext.Provider>
  );
}
