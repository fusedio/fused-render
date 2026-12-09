// "Set Current View as Preview" as ONE behaviour shared by every door to it:
// the explorer's file menu (Preview.tsx) and App Doctor's `preview` row (the
// app page's Doctor tab and the explorer's App Doctor dialog). Photograph the
// app frame on screen (appShot.captureAppPreview, a native screen shot) and
// write it as the folder's `preview.png` (`setAppPreview`), with the same
// confirm and the same toasts wherever it is asked from.
//
// ORDER: when a still already exists the reader is asked first ("Replace
// preview?"), and only then is the frame asked for and photographed — a
// caller that has to bring the frame on screen (the app page switches to its
// Overview tab) does that AFTER the answer, so the question is asked where
// the reader clicked. Nothing is written until a picture is in hand: a
// refused shot leaves the old file alone.
import { setAppPreview, statPath } from "./api";
import { captureAppPreview, cropRect } from "./appShot";
import { basename } from "./format";
import { notify } from "./notifications";

/** The explorer's shown frame — what "the current view" is on a file view. */
export const SHOWN_PREVIEW_FRAME = ".preview-frame.is-shown";

/** Any modal sheet open on the page (a dialog or an alert dialog). */
const OPEN_SHEET = '[data-slot="dialog-content"], [data-slot="alert-dialog-content"]';

/** The explorer's shown frame when it is fully on screen AND shows `appDir`'s
 *  own live content — its `/render` src aims (`path`, or a template's
 *  `_file`) at the folder or a file inside it, with no `_snapshot` (a past
 *  version's picture is not the app's). Anything else (another app's frame, a
 *  chat pane, a snapshot, a frame off screen) is null. */
export function shownFrameFor(appDir: string): Element | null {
  const el = document.querySelector(SHOWN_PREVIEW_FRAME);
  if (!(el instanceof HTMLIFrameElement) || !cropRect(el)) return null;
  const raw = el.getAttribute("src");
  if (!raw) return null;
  let q: URLSearchParams;
  try {
    q = new URL(raw, location.origin).searchParams;
  } catch {
    return null;
  }
  if (q.has("_snapshot")) return null;
  const subject = (q.get("_file") ?? q.get("path") ?? "").replace(/\/+$/, "");
  const root = appDir.replace(/\/+$/, "");
  return root !== "" && (subject === root || subject.startsWith(root + "/")) ? el : null;
}

/** True when a modal sheet other than the ones matching `except` is open —
 *  a shot taken now would photograph it over the app. */
export function otherSheetOpen(except?: string): boolean {
  return [...document.querySelectorAll(OPEN_SHEET)].some((el) => !(except && el.closest(except)));
}

/** Asks before an existing preview.png is replaced; resolves true for yes. */
export type ConfirmReplace = (q: { title: string; message: string; confirmLabel: string }) => Promise<boolean>;

/** The frame, or a function that brings it on screen and hands it back. */
export type PreviewFrameSource = Element | null | (() => Promise<Element | null>);

/** Photograph `frame` and save it as `<appDir>/preview.png`. Resolves true
 *  when a file was written. Without `confirmReplace` an existing still is
 *  replaced without asking. */
export async function captureAndSaveAppPreview(
  appDir: string,
  frame: PreviewFrameSource,
  opts: { confirmReplace?: ConfirmReplace } = {},
): Promise<boolean> {
  const name = basename(appDir);
  let replacing = false;
  try {
    const s = await statPath(appDir.replace(/\/+$/, "") + "/preview.png");
    if (s.is_dir) {
      notify({ title: "preview.png here is a folder — move it first", tone: "error" });
      return false;
    }
    replacing = true;
  } catch {
    // No preview.png yet (or a stat that could not say): a first save.
  }
  if (replacing && opts.confirmReplace) {
    const yes = await opts.confirmReplace({
      title: "Replace preview?",
      message: `"${name}" already has a preview.png. Replace it with what the app shows now?`,
      confirmLabel: "Replace",
    });
    if (!yes) return false;
  }
  const el = typeof frame === "function" ? await frame() : frame;
  // THE CURRENT VIEW OR NOTHING: a frame that can't be cropped is refused up
  // front rather than saved under a "Preview saved" toast (Bugbot, 2026-08-27).
  if (!cropRect(el)) {
    notify({
      title: "Preview not captured — the app frame has to be fully on screen",
      tone: "error",
    });
    return false;
  }
  const blob = await captureAppPreview(el);
  if (!blob) {
    notify({ title: "Preview not captured — nothing was changed", tone: "info" });
    return false;
  }
  try {
    await setAppPreview(appDir, blob);
    notify({
      title: (replacing ? "Preview replaced — " : "Preview saved — ") + name + "/preview.png",
      tone: "info",
    });
    return true;
  } catch (e) {
    notify({ title: "Could not save preview: " + (e as Error).message, tone: "error" });
    return false;
  }
}

/** Resolves once `selector` names an element fully on screen and the browser
 *  has painted it (two frames, plus `settleMs` for an overlay's exit
 *  animation), or with whatever it names after `timeoutMs`. */
export async function shownElement(
  selector: string,
  { timeoutMs = 1500, settleMs = 200 }: { timeoutMs?: number; settleMs?: number } = {},
): Promise<Element | null> {
  const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
  const start = performance.now();
  let el = document.querySelector(selector);
  while (!cropRect(el) && performance.now() - start < timeoutMs) {
    await frame();
    el = document.querySelector(selector);
  }
  await frame();
  await frame();
  await new Promise((r) => setTimeout(r, settleMs));
  return document.querySelector(selector);
}


/** True once `el`, when it is an iframe, holds a loaded document of its own
 *  (not the initial about:blank, not one still parsing) — waits up to
 *  `timeoutMs`, then false. Anything that is not a readable iframe is true:
 *  there is nothing more to wait for. */
export async function frameLoaded(el: Element | null, timeoutMs = 10000): Promise<boolean> {
  if (!(el instanceof HTMLIFrameElement)) return true;
  const ready = () => {
    try {
      const doc = el.contentDocument;
      if (!doc) return true; // not ours to read
      return doc.readyState === "complete" && doc.location.href !== "about:blank";
    } catch {
      return true;
    }
  };
  const start = performance.now();
  while (!ready()) {
    if (performance.now() - start >= timeoutMs) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}
