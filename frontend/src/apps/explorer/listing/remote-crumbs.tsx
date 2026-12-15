// The crumbs for a remote (`s3://`) location — one copy for both places a
// path strip is drawn: the crumb bar's own strip (Breadcrumb.tsx, over an S3
// file) and the merged search field's resting crumbs (path-crumbs.tsx, over
// an S3 folder, whose Listing claims the bar exactly as a local folder's does).
import type { ReactNode } from "react";
import { spaLinkProps } from "@platform/lib/router";
import { REMOTE_HOME, parseRemoteLocation } from "@platform/lib/remote";
import { CRUMB_PATH_ATTR } from "@apps/explorer/topbar-menu";

// The crumbs for a remote (`s3://`) location: `S3` › bucket › segment › …,
// each ancestor a link to its own prefix, and the root `S3` a link to the S3
// home (the bare `s3://`, every indexed bucket), where it is the only crumb. Plain links — no spring-load and no
// drop target: an S3 prefix is not a folder a file can be moved into. An
// ancestor does name its prefix to the bar's right-click (CRUMB_PATH_ATTR),
// which answers with "Open in New Tab" alone — nothing local to reveal.
export function remoteCrumbs(loc: string): ReactNode[] {
  const p = parseRemoteLocation(loc);
  if (!p) return [];
  const segs = p.key.split("/").filter((s) => s.length > 0);
  const crumb = (key: string, label: string, target: string, isLast: boolean) => {
    const shrink = label.length > (isLast ? 28 : 7) * 1.5;
    const cls = "path-crumb" + (isLast ? " last" : "") + (shrink ? " shrink" : "");
    if (isLast) {
      return (
        <span key={key} className={cls} title={target}>
          {label}
        </span>
      );
    }
    const link = spaLinkProps(target, { isDir: true });
    return (
      <a key={key} href={link.href} className={cls} title={target} onClick={link.onClick} {...{ [CRUMB_PATH_ATTR]: target }}>
        {label}
      </a>
    );
  };
  const sep = (key: string) => (
    <span key={key} className="path-crumb-sep">
      /
    </span>
  );
  const pieces: ReactNode[] = [crumb("s3", "S3", REMOTE_HOME, !p.bucket)];
  if (!p.bucket) return pieces;
  pieces.push(sep("sep-bucket"), crumb("root", p.bucket, `s3://${p.bucket}/`, segs.length === 0));
  let acc = `s3://${p.bucket}/`;
  segs.forEach((seg, i) => {
    acc += seg + "/";
    pieces.push(sep("sep" + i));
    // The last crumb names the location itself (file or prefix); a link is
    // never needed for it, so its trailing "/" does not matter.
    pieces.push(crumb(acc, seg, acc, i === segs.length - 1));
  });
  return pieces;
}
