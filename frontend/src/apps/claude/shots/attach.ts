// FROM A GESTURE TO AN ATTACHMENT (T:11258-11750, 7067-7215, 10645, 10855,
// 10903, 16519).
//
// Four gestures, one pipeline: the camera (`attachPane`), a paste or a drop of
// BYTES (`attachFiles`), a drag from inside fused-render that carried a real
// PATH (`attachPaths`), and the send-time badged overview (`attachOverview`).
// All four land in the shots directory, wear a chip, open the same viewer, ride
// the same `<pane-shot>` block and leave the same receipt — which is the whole
// design: that directory is already the one path `--allowed-tools` pre-approves a
// `Read` of, already pruned (12h/200 files), already served back through
// `/api/fs/raw` for a restored turn.
//
// Nothing here throws for a reason the user could act on. Every refusal becomes
// an attachment carrying its own `why`, so nothing the user gestured at
// disappears without an answer — and since D615 exactly ONE thing still refuses:
// an upload that failed.
import { rawUrl, uploadFile, deleteEntry } from "@platform/lib/api";
import { runAgent } from "../protocol/agent";
import type { PaneShotWire } from "../protocol/wire";
import { capturePane, captureOverview, type CaptureOptions } from "./capture";
import { viewNoteFrom } from "./dom-capture";
import { shotExt, shotPixels } from "./encode";
import {
  SHOT_MIME_EXT,
  SHOT_SUFFIX_CROP,
  SHOT_SUFFIX_OVERVIEW,
  SHOT_SUFFIX_VIEW,
  shotBase,
  shotDirOf,
  shotFileExt,
  shotJoin,
  shotStamp,
  forgetPendingShotsDir,
  shotsDir,
  shotsDirSeen,
} from "./dir";
import {
  SHOT_PATH_TYPE,
  type Attachment,
  type CaptureResult,
  type PaneShotEntry,
  type Receipt,
  type ShotBadge,
  type ShotKind,
} from "./types";

// ── what it IS (T:11366-11430) ──────────────────────────────────────────────

/** Anything with the two fields the kind rules read. A `File` is one; so is the
 *  `{name, type:""}` a real-path drag synthesises (T:11683). */
export interface NamedBlob {
  name?: string;
  type?: string;
}

/** Whether this file is a picture at all. `type` first because it is what the
 *  clipboard supplies and what the browser sniffed; the extension is the fallback
 *  for a drag whose source gave no type. It no longer decides whether the
 *  attachment HAPPENS — every file type is accepted now (T:11392).
 *
 *  THE FALLBACK LIST COVERS THE FORMATS NO BROWSER DECODES, and that is the
 *  point of it: Safari drops the MIME on a drag of `IMG_4031.HEIC`, so the type
 *  test says nothing and the extension is all there is. Called a `file`, such a
 *  drop skipped the image road entirely — no decode attempt, so no
 *  `image_to_png` ask and no undecodable note either: the one format on this
 *  machine that NEEDS the server's Pillow was the one format never offered to
 *  it (Bugbot, PR #1064). heic/heif and tif/tiff take the image road, fail the
 *  browser decode, and come back converted.
 *
 *  T:11392 carried only the browser-decodable six; it is extended in the same
 *  breath (`shotIsImage`), so the two lists still read as one rule. */
export function isImage(file: NamedBlob | null | undefined): boolean {
  if (!file) return false;
  if ((file.type || "").slice(0, 6) === "image/") return true;
  return /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?)$/i.test(file.name || "");
}

/** WHAT the attachment will be called on the wire (T:11366). */
export function kindFor(file: NamedBlob): ShotKind {
  return isImage(file) ? "image" : "file";
}

/** What to call the COPY on disk. A picture's name follows its BYTES, because a
 *  clipboard image arrives with no filename and an agent Reading a `.png` that
 *  holds JPEG bytes gets a file it cannot open. A file keeps its own extension
 *  verbatim, and keeps NONE when it has none — the `.png` fallback that is right
 *  for a nameless blob would be a lie about a Makefile (T:11403). */
export function saveExt(file: NamedBlob): string {
  if (isImage(file)) return shotFileExt(file.type, file.name);
  const n = file.name || "";
  const dot = n.lastIndexOf(".");
  return dot > 0 ? n.slice(dot).toLowerCase() : "";
}

/** The FORMAT a name or path claims, spelled the way a person says it. Only ever
 *  used in the sentence a converted attachment wears, and that sentence has to
 *  name the format the user recognises: they dropped `IMG_4031.HEIC`, so
 *  "converted from HEIC" is checkable against the chip next to it (T:11416). */
export function formatLabel(name: string | null | undefined): string {
  const s = String(name || "");
  const dot = s.lastIndexOf(".");
  const ext = dot > 0 ? s.slice(dot + 1).toLowerCase() : "";
  const long: Record<string, string> = {
    jpg: "JPEG",
    jpeg: "JPEG",
    tif: "TIFF",
    tiff: "TIFF",
    heic: "HEIC",
    heif: "HEIF",
  };
  return long[ext] || (ext ? ext.toUpperCase() : "that format");
}

// ── the words (T:7067-7120) ─────────────────────────────────────────────────

/** What one attachment IS, in the words the chip, the viewer and the alt text all
 *  use. ONE place, because a pasted image called "preview screenshot" in the
 *  receipt is a receipt that describes the wrong thing (T:7067). */
export function shotNoun(
  att: Pick<Attachment, "kind" | "name" | "pageLabel"> | null,
  paneNoun = "preview",
): string {
  if (!att) return "picture";
  if (att.kind === "image") return att.name || "pasted image";
  if (att.kind === "file") return att.name || "attached file";
  if (att.kind === "overview") return "annotated overview";
  if (att.kind === "crop") return att.name || "crop around a note";
  // A picture of a page beside the chat is named for that page (WS-55).
  if (att.pageLabel) return att.pageLabel + " screenshot";
  return paneNoun + " screenshot";
}

/** The alt text / aria label (T:7075). */
export function shotAlt(att: Pick<Attachment, "kind" | "name"> | null, paneNoun = "preview"): string {
  if (att && att.kind === "image") {
    return "image attached to this message" + (att.name ? ": " + att.name : "");
  }
  if (att && att.kind === "file") {
    return "file attached to this message" + (att.name ? ": " + att.name : "");
  }
  if (att && att.kind === "overview") {
    return "overview of the " + paneNoun + " pane with a badge at each comment";
  }
  if (att && att.kind === "crop") {
    return "close-up of the area a comment points at" + (att.name ? ": " + att.name : "");
  }
  return "screenshot of the whole " + paneNoun + " pane";
}

/** How big it is, in the one unit a reader can act on — only ever shown for a
 *  FILE. `undefined` is a real and ordinary answer: an attachment that came in as
 *  a PATH has no size to report, and inventing "0 KB" for it would read as an
 *  empty file (T:7092). */
export function sizeLabel(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

/** What a REFUSED attachment says, on the row, in both places one is drawn (the
 *  pending chip and the sent receipt). ONE function because the two used to spell
 *  it differently ("image failed" against "no image"), which made a receipt look
 *  like a different event from the chip it replaced. `why` is ONE SHORT CLAUSE so
 *  it fits on the row; the full sentence stays in the title and the viewer's note
 *  line (T:7112). */
export function failLabel(att: Pick<Attachment, "kind" | "why">): string {
  const what =
    att.kind === "image"
      ? "no image"
      : att.kind === "file"
        ? "no file"
        : att.kind === "overview"
          ? "no overview screenshot"
          : att.kind === "crop"
            ? "no crop"
            : "no pane screenshot";
  return att.why ? what + " — " + att.why : what;
}

// ── the camera and the overview (T:10088, 10127) ────────────────────────────

function newId(): string {
  return crypto.randomUUID();
}

/** One picture of the whole visible pane, uploaded, as an Attachment — or one
 *  with `view: null` naming what stopped it. The pane SEAT is unique (a second
 *  click replaces the first, T:11309): that is the tray's swap to make, so this
 *  only marks the seat (T:10088, 11258). */
export async function attachPane(
  frame: HTMLIFrameElement | null,
  opts: CaptureOptions = {},
): Promise<Attachment> {
  const dir = beginShotsDir();
  const shot = await capturePane(frame, opts);
  return uploadCapture(shot, "pane", SHOT_SUFFIX_VIEW, dir);
}

/** One picture of the pane that SOMEONE ELSE took — the canvas host's shot
 *  of its workbench (`shots/canvas-shot`) — uploaded as the pane seat exactly
 *  as `attachPane` would have: same chip, same receipt, same wire entry, with
 *  `note` as its caveat. A refusal (`blob: null`) is a chip too, with `why` as
 *  the sentence, so a canvas that would not answer is still on the record. */
export async function attachPaneFromBlob(
  shot: { blob: Blob | null; why?: string; note?: string; fix?: string },
): Promise<Attachment> {
  const dir = beginShotsDir();
  if (!shot.blob) {
    const why = shot.why ?? "the canvas sent no picture";
    const att = await uploadCapture(
      { blob: null, width: 0, height: 0, notes: [], via: "none", why },
      "pane",
      SHOT_SUFFIX_VIEW,
      dir,
    );
    // The chip's own words (`failLabel`): "no pane screenshot — <why>", so a
    // workbench that was still loading, or a node that was not there, is
    // named on the chip and not only in the hover.
    att.why = why;
    if (shot.fix) att.fix = shot.fix;
    return att;
  }
  let width = 0;
  let height = 0;
  try {
    const bmp = await createImageBitmap(shot.blob);
    width = bmp.width;
    height = bmp.height;
    bmp.close();
  } catch {
    // Undecodable here is not a refusal: the bytes still upload and the
    // agent's Read decides. The size only feeds the caveat line.
  }
  return uploadCapture(
    {
      blob: shot.blob,
      width,
      height,
      notes: shot.note ? [shot.note] : [],
      via: "native",
      thumb: URL.createObjectURL(shot.blob),
    },
    "pane",
    SHOT_SUFFIX_VIEW,
    dir,
  );
}

/** T:10083 asks `shotDirPath()` BEFORE `shotPane()`, so an unresolvable shots
 *  dir costs nothing. Here it is started ALONGSIDE the capture instead: the
 *  round trip overlaps the style walk in the ordinary case, and the dead-dir
 *  case still ends in the chip T's own upload failure ends in ("it could not be
 *  saved"), rather than trading that sentence for a serialized request on every
 *  capture. Rejections are parked here so the in-flight promise cannot become an
 *  unhandled rejection while the capture is still running; `uploadCapture`
 *  awaits it inside its own try. */
function beginShotsDir(): Promise<string> {
  const p = shotsDir();
  p.catch(() => {});
  return p;
}

/**
 * The send-time overview, UPLOADED: ONE whole-pane screenshot with a red letter
 * badge burned in at each note's spot (T:10127).
 *
 * IT TAKES THE PICTURE IT IS GIVEN, and does not take one itself, because the
 * badge POINTS are the annotation subsystem's to compute — which notes resolved,
 * which scrolled out of the pane, and the sentence each of the second kind puts
 * on the wire (`ann/overview.overviewFor`, whose answer the notes are then
 * folded with). A second capture here would photograph a pane that has moved on
 * between the two, and the badges burned into the first picture would be the
 * letters describing the second.
 *
 * `frame` is still the argument for the ORDINARY road (`attachPane`); this one
 * only needs the bytes, the caveats and the `why`.
 *
 * NOT ADDED TO THE TRAY by its caller, and that asymmetry is T's (T:16698-16708):
 * a failed send hands the user's own pictures back as pending chips — they were
 * attached deliberately and may not be retakeable — but REVOKES the overview,
 * which is the page's own picture of a pane that has since moved on. A retried
 * send captures a fresh one.
 */
export async function attachOverview(
  capture: CaptureResult,
): Promise<Attachment> {
  return uploadCapture(capture, "overview", SHOT_SUFFIX_OVERVIEW, beginShotsDir());
}

/** The one-call form, for a caller that has badges but no capture yet. Kept
 *  because `captureOverview`'s options (the budget, the XO flag, `rectOf`) are
 *  `shots/`'s own vocabulary and a caller should not have to assemble them. */
export async function captureAndAttachOverview(
  frame: HTMLIFrameElement | null,
  badges: ShotBadge[],
  opts: CaptureOptions = {},
): Promise<Attachment> {
  return attachOverview(await captureOverview(frame, badges, opts));
}

/** THE SAVE HAS A BUDGET. The picture is taken; what is left is a shots-dir
 *  lookup and one upload, each a round trip to the local server. Unbounded,
 *  a stalled transport (a socket that never answers, a proxy that swallows
 *  the upload) left the chip on "attaching…" and the seat on "Capturing…"
 *  for ever, with the scrim long gone — a capture that looked alive and was
 *  not. Past this the chip says it could not be saved, like any other
 *  failed upload, and the seat comes back. */
export const SHOT_SAVE_TIMEOUT_MS = 20_000;
let shotSaveTimeoutMs = SHOT_SAVE_TIMEOUT_MS;
export function setShotSaveTimeoutForTests(ms: number): void {
  shotSaveTimeoutMs = ms;
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(what + " did not answer within " + Math.round(ms / 1000) + " s")),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** The overview's per-note crops, UPLOADED: one close-up of each note's target,
 *  cut from the same bitmap as the overview. A crop that could not be saved is
 *  left out rather than shown as a failed chip — the overview already carries
 *  every note, and the crop is the extra look. */
export async function attachCrops(capture: CaptureResult): Promise<Attachment[]> {
  const dir = beginShotsDir();
  const rows = await Promise.all(
    (capture.crops ?? []).map(async (c) => {
      const att = await uploadCapture(
        {
          blob: c.blob,
          width: c.width,
          height: c.height,
          notes: [],
          via: capture.via,
          thumb: c.thumb,
        },
        "crop",
        SHOT_SUFFIX_CROP + (c.label.toLowerCase().replace(/[^a-z0-9]+/g, "") || "x"),
        dir,
      );
      att.name = "crop around note " + c.label;
      return att;
    }),
  );
  return rows.filter((att) => att.view);
}

async function uploadCapture(
  shot: Awaited<ReturnType<typeof capturePane>>,
  kind: ShotKind,
  suffix: string,
  dirp?: Promise<string>,
): Promise<Attachment> {
  const att: Attachment = { id: newId(), kind, view: null };
  if (kind === "pane") att.seat = "pane";
  if (!shot.blob) {
    // A failed capture still becomes a chip, and still rides the message:
    // degrading to "no image" is right, degrading to "no evidence anything was
    // asked for" is the silent-failure shape (T:11305).
    att.viewNote = shot.why;
    return att;
  }
  try {
    let dir: string;
    try {
      dir = await within(dirp ?? shotsDir(), shotSaveTimeoutMs, "the screenshot folder lookup");
    } catch (err) {
      // The lookup that stalled must not be the one every later capture
      // waits on too (`shotsDir` keeps one in flight).
      forgetPendingShotsDir();
      throw err;
    }
    const path = shotJoin(dir, shotStamp() + suffix + shotExt(shot.blob));
    // Its own full budget, not the lookup's remainder: a slow lookup must
    // not turn a healthy upload into "could not be saved" with the file
    // landing on disk anyway.
    const upload = uploadFile(path, shot.blob, shotBase(path));
    try {
      await within(upload, shotSaveTimeoutMs, "the upload");
    } catch (err) {
      // The chip now says "could not be saved"; an upload that lands AFTER
      // that would leave an orphan the user never sees, and a retry a
      // second copy. Take it back off disk when it does.
      void upload.then(() => deleteEntry(path).catch(() => {}), () => {});
      throw err;
    }
    att.view = path;
    if (shot.thumb) att.thumb = shot.thumb;
    // Never suppressed for a blank canvas, only annotated: the caveat rides
    // beside the real picture (T:10104).
    const caveats = viewNoteFrom(shot.notes, shot.incomplete ?? false);
    if (caveats) att.viewNote = caveats;
    return att;
  } catch (err) {
    // The bytes never landed, so the thumbnail is a handle to a Blob nothing will
    // ever show — released here, since no chip is going to hold it.
    att.thumb = shot.thumb;
    revoke(att);
    att.thumb = undefined;
    att.view = null;
    att.why = "could not be saved";
    att.viewNote = "not attached: it could not be saved (" + message(err) + ")";
    return att;
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── pasted and dropped BYTES (T:11530-11628) ────────────────────────────────

/** `shotPixels`, which is a decode and can therefore reject (a codec that gives
 *  up mid-frame, a browser that refuses the bytes). An undecodable picture is
 *  not a refusal — it is the road that asks the server for a PNG — so a
 *  rejection here answers exactly as `null` does. */
async function pixelsOf(file: File): Promise<Awaited<ReturnType<typeof shotPixels>>> {
  try {
    return await shotPixels(file);
  } catch {
    return null;
  }
}

/** Take one thing the user brought in. Never throws.
 *
 *  NO CAP OF ANY KIND, ON ANY FILE (Akshil, 2026-09-09, P2-6: "any and every
 *  file, size and type must not matter"). There was never a size REFUSAL here
 *  (D615) or a type gate (D612) — what there was is now gone too: a picture over
 *  4 MiB used to be re-encoded down before the upload, on T's argument that the
 *  number is about the agent's read of the pixels rather than about the disk
 *  (T:11355, T:11518). It is still the bytes the agent reads, and the owner's
 *  answer to that is the agent's problem: an attachment is handed over AS IT IS,
 *  and a downscale the user did not ask for is this app quietly changing the
 *  evidence someone attached. `SHOT_IMG_MAX_BYTES` stays where it belongs — on
 *  the PANE SCREENSHOT this app takes ITSELF (`shots/dom-capture`), which is a
 *  picture it composed and therefore gets to size.
 *
 *  The HEIC→PNG server transcode below stays: it is a conversion for a format
 *  nothing here can read, not a refusal, and the chip says it happened. */
export async function attachFile(file: File): Promise<Attachment> {
  const kind = kindFor(file);
  const name = file.name || (kind === "image" ? "pasted image" : "attached file");
  // What actually gets written, what the chip says happened to it, and whether a
  // 22px view of it would show anything. Decided in this order because each
  // answer feeds the next (T:11549).
  let blob: Blob = file;
  let note = "";
  let pic = kind === "image";
  let undecodable = false;
  if (kind === "image") {
    const pix = await pixelsOf(file);
    if (!pix) {
      // Still attached, and still called an image — but the note is NOT written
      // here, because what it should say is not known yet: the server gets asked
      // for a PNG after the upload (T:11554).
      pic = false;
      undecodable = true;
    } else {
      // NOTHING IS DONE TO THE PIXELS (P2-6). The decode happened for one
      // reason only — to learn whether a 22px view of this would show anything,
      // which is what `pic` answers — so the object URL the <img> road minted is
      // released and the FILE'S OWN BYTES are what goes up. There used to be a
      // re-encode over 4 MiB here, and with it a `try`/`finally` guarding
      // `drawImage`'s throw on a tainted or zero-dimension canvas (Bugbot, PR
      // #1064); with the encode gone there is nothing left in this branch that
      // can throw.
      pix.free();
    }
  }
  try {
    const dir = await shotsDir();
    // The extension follows whichever bytes are going up: the file's own when the
    // file itself is being copied, and the ENCODER'S when it was re-encoded — a
    // path called `.jpg` holding webp bytes is the exact lie `shotExt` prevents
    // (T:11567).
    const ext = blob === file ? saveExt(file) : shotExt(blob);
    const path = shotJoin(dir, shotStamp() + ext);
    await uploadFile(path, blob, name);
    // THE ONE THING THIS BROWSER CANNOT DO FOR ITSELF: the bytes are on disk now,
    // inside the one directory the server will convert in, so a picture no engine
    // here can decode gets one more chance from the side that has Pillow and (on
    // a Mac) the OS's own decoders (T:11574).
    let conv: { path: string; width: number; height: number; source_w: number; source_h: number } | null =
      null;
    if (undecodable) {
      conv = await serverPng(path);
      note = conv
        ? "converted from " +
          formatLabel(name) +
          " to " +
          formatLabel(conv.path) +
          " on the server (" +
          conv.source_w +
          "×" +
          conv.source_h +
          " → " +
          conv.width +
          "×" +
          conv.height +
          ") because neither the browser nor the agent can read that format"
        : "attached as bytes: this browser cannot decode " +
          name +
          " and the " +
          "server could not convert it either, so the agent probably cannot " +
          "read this format — say so rather than guessing at the pixels";
    }
    // A thumbnail and a `size` are ALTERNATIVES, not a pair: whatever can be SEEN
    // answers "which one did I just attach" by being looked at, and whatever
    // cannot answers it by name and size. A CONVERTED picture is on the seen side
    // of it, and carries no `size` for exactly the reason no other drawable
    // picture does — which is what keeps the restore path's `bare` test true
    // (T:11597).
    const att: Attachment = { id: newId(), kind, view: conv ? conv.path : path, name };
    if (note) att.viewNote = note;
    if (conv) att.thumb = rawUrl(conv.path);
    else if (pic) att.thumb = URL.createObjectURL(blob);
    else att.size = file.size;
    return att;
  } catch (err) {
    return {
      id: newId(),
      kind,
      view: null,
      name,
      viewNote: "not attached: it could not be saved (" + message(err) + ")",
      why: "could not be saved",
    };
  }
}

/** EVERYTHING in a paste or a drop, in order. Sequential rather than
 *  `Promise.all`, and that is the one decision this function still makes: they
 *  share one shots directory and one upload channel, and the chips appearing one
 *  after another as they land IS the feedback for a drop big enough to take a
 *  moment. A parallel fan-out would buy little and would land the chips in a
 *  scrambled order (T:11618). No count cap (D617). */
export async function* attachFiles(files: File[]): AsyncIterable<Attachment> {
  for (const f of (files || []).filter(Boolean)) {
    yield await attachFile(f);
  }
}

/** `image_to_png`: never throws and never rejects — a failure here leaves the
 *  attachment exactly as D613 left it (bytes, a glyph, a note), so the only thing
 *  riding on this call is how GOOD the attachment is, never whether there is one
 *  (T:11438). */
async function serverPng(
  path: string,
): Promise<{ path: string; width: number; height: number; source_w: number; source_h: number } | null> {
  try {
    const out = await runAgent("image_to_png", { path });
    return out && "path" in out && out.path ? out : null;
  } catch {
    return null;
  }
}

// ── an attachment that is already a PATH (T:11634-11696) ────────────────────

/** No upload, no bytes read, no size (the page never opened the file —
 *  `undefined` is the honest answer). An image still gets a thumbnail, because
 *  `/api/fs/raw` will serve it and a picture the user can see is the whole reason
 *  the thumbnail exists. Copying would be the WRONG answer even though it would
 *  work: the file is one the user already has, at a path they can name, and the
 *  agent is about to be asked to Read it — likely to EDIT it next, which a copy
 *  in a directory pruned in 12 hours cannot survive (T:11680). */
export function attachPaths(paths: string[]): Attachment[] {
  const out: Attachment[] = [];
  for (const path of paths || []) {
    const name = shotBase(path);
    const kind = kindFor({ name, type: "" });
    const att: Attachment = { id: newId(), kind, view: path, name, brought: true };
    if (kind === "image") att.thumb = rawUrl(path);
    out.push(att);
  }
  return out;
}

/** Every directory the agent has to be allowed to Read for THIS message, beyond
 *  the shots dir it is always allowed. Only real-path attachments contribute:
 *  everything that was copied lives under the shots dir, which the spawn line
 *  pre-approves unconditionally, so filtering it out is what keeps the
 *  `--allowed-tools` line from growing a duplicate rule on every turn.
 *  Deduplicated, because dropping six rows out of one folder is one grant
 *  (T:11698). */
export function readDirs(
  attachments: Pick<Attachment, "view">[] | null | undefined,
  dir?: string,
): string[] {
  const skip = dir || "";
  const dirs: string[] = [];
  for (const s of attachments || []) {
    if (!s || !s.view) continue;
    const d = shotDirOf(s.view);
    if (!d || d === skip) continue;
    if (dirs.indexOf(d) === -1) dirs.push(d);
  }
  return dirs;
}

/** `readDirs` against whatever `shotsDir` has already answered —
 *  the synchronous read T's `shotDirSeen` exists for (T:9018). */
export function readDirsFor(
  attachments: Pick<Attachment, "view">[] | null | undefined,
): string[] {
  return readDirs(attachments, shotsDirSeen());
}

// ── cleanup (T:10645) ───────────────────────────────────────────────────────

/** Release an attachment's thumbnail and forget it. The blob URL is the only
 *  handle to a Blob the size of a full-pane PNG, so an unrevoked one pins it for
 *  the life of the page. Idempotent — the field is cleared — because both a drop
 *  and an abandoned capture can reach it. A `rawUrl` thumb is not an object URL
 *  and revoking it is a no-op, which is why the same call is safe for every
 *  kind. */
export function revoke(att: Attachment | null | undefined): void {
  if (!att || !att.thumb) return;
  if (att.thumb.startsWith("blob:")) {
    try {
      URL.revokeObjectURL(att.thumb);
    } catch {
      /* already gone */
    }
  }
  att.thumb = "";
}

/**
 * A SEND THAT LANDED, as far as the blob URLs are concerned.
 *
 * The receipts under a sent bubble are drawn with the ATTACHMENT'S OWN `thumb`
 * (`receiptFor`), which for a capture or a pasted picture is an object URL — so
 * the BUBBLE, not the tray, is what keeps a full-pane Blob reachable. Nothing
 * came looking for those once the send launched: the unmount revoke only walks
 * sends still in flight, and `newChat`, a file change or a later unmount simply
 * DROPS the turns, blobs and all (Bugbot, PR #1064).
 *
 * The bytes are on disk at `view` by then, so the receipts are re-pointed at the
 * server copy — `rawUrl(view)`, which is EXACTLY what `receiptsFromWire` draws a
 * restored turn with, so the thumbnail, the viewer and the popup all keep
 * working on the road they already knew — and the object URLs become
 * unreferenced.
 *
 * PURE, and it hands back BOTH halves: a fresh `Receipt[]` for the turn (the
 * rows are memoized on identity, so a mutation in place would leave the `<img>`
 * pointed at a URL that is about to be revoked) and the attachments whose thumbs
 * are now nobody's, for the caller to `revoke` through its own seam.
 *
 * A blob with NO `view` behind it (an upload that failed) is left exactly as it
 * is: the object URL is then the only copy of those pixels there is, and
 * revoking it would trade a leak for a broken picture.
 */
export function settleReceipts(
  receipts: Receipt[] | null | undefined,
  items: Attachment[] | null | undefined,
): { receipts: Receipt[]; spent: Attachment[] } {
  // BY ID and not by kind+view: every refusal has `view: null`, so kind+view
  // cannot tell two of them apart (PR2 review) — and a merged array may hold
  // another owner's rows, which are not this send's to rewrite.
  const server = new Map<string, string>();
  const spent: Attachment[] = [];
  for (const att of items || []) {
    if (!att || !att.thumb || !att.thumb.startsWith("blob:")) continue;
    if (!att.view) continue;
    server.set(att.id, rawUrl(att.view));
    spent.push(att);
  }
  const rows = (receipts || []).map((r) => {
    const url = r && r.id ? server.get(r.id) : undefined;
    // Only where there was one: a FILE receipt carries neither, and handing it a
    // `src` would point an <img> at a .csv (T:10820).
    if (!url || (!r.thumb && !r.src)) return r;
    return { ...r, ...(r.thumb ? { thumb: url } : {}), ...(r.src ? { src: url } : {}) };
  });
  return { receipts: rows, spent };
}

// ── the wire (T:16519) ──────────────────────────────────────────────────────

/** Each picture goes on the wire as its path, its note, its kind, its name and
 *  nothing else: `thumb` is a blob URL belonging to THIS page, a dead link
 *  everywhere else and unreadable to the agent (T:16519).
 *
 *  The overview rides the same block, FIRST — it is the picture the annotations
 *  block tells the model to read (T:16545); each note's crop follows, named for
 *  its note. */
export function toWire(attachments: Attachment[] | null | undefined): PaneShotEntry[] {
  const out: PaneShotEntry[] = [];
  let overviews = 0;
  for (const s of attachments || []) {
    if (!s) continue;
    const wire: PaneShotEntry = { kind: s.kind || "pane", view: s.view || null };
    if (s.viewNote) wire.viewNote = s.viewNote;
    // T:16546-16550 builds the overview entry out of kind/view/viewNote and
    // NOTHING else: it is the page's own picture of the pane, so it has no name
    // the user gave it, no size worth quoting, and its refusal is already the
    // whole of `viewNote`. `why` is the receipt's short clause for an attachment
    // the USER brought (see below), and an overview has no receipt of its own.
    // …EXCEPT WHICH PAGE IT IS OF, where a message carries pictures of pages
    // beside the chat (SPEC §56 WS-55/52): there may be several, and `name` is
    // what ties each to its page. Several overviews keep the order given.
    if (s.kind === "overview") {
      if (s.page !== undefined && s.name) wire.name = s.name;
      out.splice(overviews, 0, wire);
      overviews += 1;
      continue;
    }
    // The short clause too, and for the SCREEN rather than for the model: a
    // restored turn rebuilds its receipt out of this JSON alone, and without it a
    // refusal that said why while the page was open goes back to saying "no
    // image" and nothing else the moment the session is reopened.
    if (s.why) wire.why = s.why;
    // `name` rides for both kinds the user BROUGHT IN, and the block's own text
    // leans on it — a capture of this pane has no such name (T:16532).
    // A crop's name is the sentence tying it to its note.
    if (s.name && (s.kind === "image" || s.kind === "file" || s.kind === "crop")) {
      wire.name = s.name;
    }
    // …and a camera picture of a page beside the chat says which page.
    if (s.name && s.kind === "pane" && s.page !== undefined) wire.name = s.name;
    // And how big, for a file only — plus an image the browser could not decode,
    // for the same reason: there is no small picture of it to look at, so this is
    // the only measurement of it there is. Absent when unknown (a real-path
    // attachment was never opened) rather than sent as 0 (T:16539).
    if ((s.kind === "file" || s.kind === "image") && typeof s.size === "number") {
      wire.size = s.size;
    }
    out.push(wire);
  }
  return out;
}

// ── receipts (T:10815-10930) ────────────────────────────────────────────────

/** The row under a sent user turn. ONE builder for the live send and for a
 *  restored transcript: a screenshot visible while the session lasts and gone the
 *  moment it is reopened is a screenshot the user cannot rely on having sent
 *  (T:10815). */
export function receiptFor(att: Attachment): Receipt {
  const label = att.view
    ? att.kind === "image"
      ? "image attached" + (att.name ? ": " + att.name : "")
      : att.kind === "file"
        ? "file attached" + (att.name ? ": " + att.name : "")
        : att.kind === "overview"
          ? "annotated overview attached"
          : att.kind === "crop"
            ? att.name || "crop attached"
            : "screenshot attached"
    : failLabel(att);
  const r: Receipt = { id: att.id, kind: att.kind, label, view: att.view };
  // Never `src` for a file: an <img> pointed at a .csv is a broken-image glyph,
  // which reads as a bug in the chat (T:10820).
  if (att.kind !== "file" && att.thumb) {
    r.thumb = att.thumb;
    r.src = att.thumb;
  }
  if (att.viewNote) r.viewNote = att.viewNote;
  if (att.name) r.name = att.name;
  if (typeof att.size === "number") r.size = att.size;
  if (att.why) r.why = att.why;
  return r;
}

/** The receipts for a turn read back out of a session file. `src` is added here
 *  because only the live page knows how to fetch a path.
 *
 *  A picture gets a `src` (it is drawn); a FILE gets a `probe` instead (there is
 *  nothing to draw, and the only question left about it is whether the path it
 *  names is still there). An IMAGE carrying a `size` is one the sending browser
 *  could not decode — `attachFile` writes a thumbnail OR a size, never both — so
 *  it has no pixels this browser can draw either, and it takes the file's
 *  treatment rather than a broken `<img>` that would then blame the pruner for a
 *  format (T:10903). */
export function receiptsFromWire(entries: PaneShotWire[] | null | undefined): Receipt[] {
  const out: Receipt[] = [];
  for (const shot of entries || []) {
    const kind = (shot.kind || "pane") as ShotKind;
    const att: Attachment = {
      id: newId(),
      kind,
      view: shot.view || null,
      name: shot.name,
      size: shot.size,
      viewNote: shot.viewNote,
      why: shot.why,
    };
    const r = receiptFor(att);
    const bare = kind === "file" || (kind === "image" && typeof shot.size === "number");
    if (shot.view) {
      if (bare) r.probe = rawUrl(shot.view);
      else {
        r.src = rawUrl(shot.view);
        r.thumb = r.src;
      }
    }
    out.push(r);
  }
  return out;
}

/** A restored turn whose file the shots directory has pruned (12h/200 files).
 *  Said in words rather than left as a broken-image glyph, which a reader takes
 *  for a bug in the chat rather than for a temp file that expired (T:10875). */
export async function probePruned(receipt: Receipt): Promise<boolean> {
  if (!receipt.probe) return false;
  try {
    const res = await fetch(receipt.probe, { method: "HEAD" });
    return !res.ok;
  } catch {
    // A DELIBERATE DIVERGENCE FROM T, and the one in this module. T:10869-10879
    // is `.then(r => { if (!r.ok) throw }).catch(append)`, so one `catch` serves
    // both a 404 and a rejected fetch — and a request that never left the
    // machine therefore labels a file that is still on disk "— file pruned".
    // A blip is not a verdict: only the SERVER can say the pruner has been
    // through, so an unanswered question leaves the row saying what it said.
    return false;
  }
}

/** The words a pruned glyph row appends (T:10883). */
export function prunedLabel(kind: ShotKind): string {
  return " — " + (kind === "image" ? "image" : "file") + " pruned";
}

// ── the gestures' own reading of a DataTransfer (T:11644-11750) ─────────────

/** TWO payloads answer yes, and the order they are TRIED in is the whole point:
 *  a drag from inside fused-render carries the real path, and a copy of a file
 *  the user already has is strictly worse than the file itself (T:11742). */
export function dragHasAttachment(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  return types.indexOf("Files") !== -1 || types.indexOf(SHOT_PATH_TYPE) !== -1;
}

/** Real paths a drop carried, one per line. Newline-joined because a multi-row
 *  selection is one drag, and a newline is the one character a filesystem path
 *  cannot contain on the platforms this ships to (T:11665). */
export function pathsFromDrop(dt: DataTransfer | null | undefined): string[] {
  if (!dt || Array.from(dt.types || []).indexOf(SHOT_PATH_TYPE) === -1) return [];
  let raw = "";
  try {
    raw = dt.getData(SHOT_PATH_TYPE) || "";
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** PASTE. `clipboardData.files` is empty for a clipboard that holds only text, so
 *  a paste of words falls through untouched to the textarea — which is the
 *  important half: this listener sits on a box a user types in all day, and
 *  stealing an ordinary paste would be a far worse bug than never having had the
 *  feature. The caller `preventDefault`s ONLY when this answers non-empty
 *  (T:11719). */
export function filesFromPaste(e: { clipboardData?: DataTransfer | null }): File[] {
  const data = e.clipboardData;
  if (!data) return [];
  const files = Array.from(data.files || []);
  if (files.length) return files;
  // Some Chromium builds expose a bitmap clipboard only through `items`.
  return Array.from(data.items || [])
    .filter((i) => i.kind === "file")
    .map((i) => i.getAsFile())
    .filter((f): f is File => !!f);
}

/** Files a drop carried, when it carried no real path (T:11775). */
export function filesFromDrop(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];
  return Array.from(dt.files || []);
}

export { SHOT_MIME_EXT };
