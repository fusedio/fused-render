// The page tools at the tab strip's right end (SPEC §56 WS-51): what each tool
// says and whether it can be pressed, in every state the chat hands them.
// react-test-renderer, the RecControls.test pattern; the faces are read off the
// pure `pageToolsFace`, and the paused chip is rendered.
import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

const { PageTools, pageToolsFace } = await import("./PageTools");
import type { PageToolsProps } from "./PageTools";
import type { RecSnapshot, RecState } from "../ann/rec";

const snap = (state: RecState, over: Partial<RecSnapshot> = {}): RecSnapshot => ({
  state,
  status: "",
  marks: 0,
  seconds: 0,
  busy: false,
  ...over,
});

const base: Omit<PageToolsProps, "onScreenshot" | "onComment" | "onVoice" | "onStopVoice"> = {
  show: "tools",
  pageName: "index.html",
  mode: "off",
  armed: false,
  rec: snap("off"),
  micShown: true,
  capturing: false,
  saving: false,
  blocked: false,
};
const noop = { onScreenshot() {}, onComment() {}, onVoice() {}, onStopVoice() {} };

const mounted: Array<ReturnType<typeof create>> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});
function render(p: Partial<PageToolsProps>): ReactTestRendererJSON | ReactTestRendererJSON[] | null {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(<PageTools {...base} {...noop} {...p} />);
  });
  mounted.push(r);
  return r.toJSON();
}
function text(node: ReactTestRendererJSON | ReactTestRendererJSON[] | string | null): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(text).join("|");
  return (node.children || []).map((c) => text(c as ReactTestRendererJSON | string)).join("|");
}

describe("pageToolsFace — at rest", () => {
  test("every tool is named for the page", () => {
    const f = pageToolsFace(base);
    expect(f.camera.label).toBe("Screenshot index.html");
    expect(f.comment.label).toBe("Comment on index.html");
    expect(f.voice.label).toBe("Annotate index.html by voice");
    expect([f.camera.word, f.comment.word, f.comment.on]).toEqual(["Screenshot", "Comment", false]);
    expect([f.camera.inert, f.comment.inert, f.voice.inert, f.menuInert]).toEqual([false, false, false, false]);
    expect(f.rec).toBeNull();
  });

  test("the camera says it is busy, and is disabled for the shot", () => {
    expect(pageToolsFace({ ...base, capturing: true }).camera).toMatchObject({ word: "Capturing…", disabled: true });
    expect(pageToolsFace({ ...base, saving: true }).camera.word).toBe("Saving…");
  });

  test("a machine that cannot record has no voice item", () => {
    expect(pageToolsFace({ ...base, micShown: false }).voice.shown).toBe(false);
  });

  test("a scheduled message holding the chat disables every tool", () => {
    const f = pageToolsFace({ ...base, blocked: true });
    expect([f.camera.disabled, f.comment.inert, f.voice.inert, f.menuInert]).toEqual([true, true, true, true]);
  });
});

describe("pageToolsFace — a round on", () => {
  test("comment mode: the left half reads Commenting, wears the fill and is ✓ Done; camera and menu inert", () => {
    const f = pageToolsFace({ ...base, mode: "comment", armed: true });
    expect([f.comment.word, f.comment.on, f.comment.inert]).toEqual(["Commenting", true, false]);
    expect(f.comment.label).toContain("Done — send the notes");
    expect(f.camera.inert).toBe(true);
    expect(f.menuInert).toBe(true);
  });

  test("a walkthrough: the recorder's face — the stop and its clock, then the settle's tenses", () => {
    const live = pageToolsFace({ ...base, mode: "recording", armed: true, rec: snap("recording", { status: "0:12 · 2" }) });
    expect(live.rec).toMatchObject({ live: true, inert: false, status: "0:12 · 2", label: "Stop the recording" });
    const stopping = pageToolsFace({ ...base, mode: "settling", armed: true, rec: snap("stopping", { status: "Stopping…", busy: true }) });
    expect(stopping.rec).toMatchObject({ live: false, inert: true, status: "Stopping…" });
    const words = pageToolsFace({ ...base, mode: "transcribing", armed: true, rec: snap("transcribing", { status: "Transcribing…", busy: true }) });
    expect(words.rec?.status).toBe("Transcribing…");
  });
});

describe("PageTools — what the slot shows", () => {
  test("null: nothing at all", () => {
    expect(render({ show: null })).toBeNull();
  });

  test("paused: the quiet warning, its words and its title", () => {
    const got = render({ show: "paused" }) as ReactTestRendererJSON;
    expect(text(got)).toContain("Can't comment on this page");
    const chip = (got.children as ReactTestRendererJSON[])[0];
    expect(chip.props.title).toBe("Commenting is paused — it continues on a tab that can be commented on");
  });

  test("paused with a walkthrough recording: the warning AND its stop, so it is never out of reach", () => {
    let stopped = 0;
    const got = render({
      show: "paused",
      mode: "recording",
      armed: true,
      rec: snap("recording", { status: "0:05" }),
      onStopVoice: () => {
        stopped += 1;
      },
    }) as ReactTestRendererJSON;
    const kids = got.children as ReactTestRendererJSON[];
    expect(kids).toHaveLength(2);
    expect(text(kids[1])).toContain("0:05");
    act(() => (kids[1].props.onClick as () => void)());
    expect(stopped).toBe(1);
  });
});

describe("PageTools — the tools", () => {
  function buttons(node: ReactTestRendererJSON | ReactTestRendererJSON[] | null): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const walk = (n: ReactTestRendererJSON | string | null) => {
      if (!n || typeof n === "string") return;
      if (n.type === "button") out.push(n.props);
      for (const kid of n.children || []) walk(kid as ReactTestRendererJSON | string);
    };
    for (const n of Array.isArray(node) ? node : [node]) walk(n);
    return out;
  }

  test("the camera, the comment half and its chevron; a press reaches its handler", () => {
    let shots = 0;
    let comments = 0;
    const got = render({
      onScreenshot: () => {
        shots += 1;
      },
      onComment: () => {
        comments += 1;
      },
    });
    const [camera, comment, more] = buttons(got);
    expect(camera["aria-label"]).toBe("Screenshot index.html");
    expect(comment["aria-label"]).toBe("Comment on index.html");
    expect(more["aria-label"]).toBe("More ways to annotate index.html");
    act(() => (camera.onClick as () => void)());
    act(() => (comment.onClick as () => void)());
    expect([shots, comments]).toEqual([1, 1]);
    expect(text(got)).toContain("Screenshot");
  });

  test("a walkthrough replaces the split button with its face", () => {
    const got = render({ mode: "recording", armed: true, rec: snap("recording", { status: "0:09 · 1" }) });
    const bs = buttons(got);
    expect(bs).toHaveLength(2);
    expect(bs[1]["aria-label"]).toBe("Stop the recording");
    expect(text(got)).toContain("0:09 · 1");
  });
});
