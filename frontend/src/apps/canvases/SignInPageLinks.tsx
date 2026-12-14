// The sign-in page's address while a browser sign-in waits: open it, or copy
// it. The CLI child opens the system DEFAULT browser, and on a managed
// machine that is often not the browser the company's single sign-on trusts
// (2026-12-14: a first run whose sign-in only went through once the address
// was opened by hand). Copy lets the person paste it into the browser that
// works. Drawn by every sign-in surface: Preferences' card and page, the
// first-run Sign in step and the Canvases page.
import { useEffect, useState } from "react";

import { copyToClipboard } from "@platform/lib/clipboard";

export function SignInPageLinks({
  url,
  className,
  linkClassName = "cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-[inherit] underline",
}: {
  url: string | null | undefined;
  className?: string;
  /** The skin of both controls (an anchor and a button drawn as a link). */
  linkClassName?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(t);
  }, [copied]);
  if (!url) return null;
  return (
    <span className={className}>
      <a className={linkClassName} href={url} target="_blank" rel="noreferrer">
        Open sign-in page
      </a>
      {" · "}
      <button
        type="button"
        className={linkClassName}
        onClick={() => void copyToClipboard(url).then((ok) => setCopied(ok))}
      >
        {copied ? "Copied" : "Copy link"}
      </button>
    </span>
  );
}
