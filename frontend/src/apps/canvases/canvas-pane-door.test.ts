import { describe, expect, it } from "bun:test";
import { paneChatUrl } from "@apps/claude/ui/list-rows";
import { cloneEntryOfUrl, paneLandingHop } from "./canvas-pane-door";

const DIR = "/Users/me/Fused/canvas/custom/me/TAS_data";

describe("paneLandingHop", () => {
  it("the card's Open on the clone is the canvas chat's landing", () => {
    expect(paneLandingHop(paneChatUrl(DIR, ""), DIR)).toEqual({ file: null });
    expect(paneLandingHop(paneChatUrl(DIR + "/", ""), DIR + "/")).toEqual({ file: null });
  });
  it("…and on a node file, that node's", () => {
    expect(paneLandingHop(paneChatUrl(DIR + "/udf_1.py", ""), DIR)).toEqual({ file: "udf_1.py" });
    expect(paneLandingHop(paneChatUrl(DIR + "/my map.json", ""), DIR)).toEqual({ file: "my map.json" });
  });
  it("a door naming a conversation keeps its own way", () => {
    expect(paneLandingHop(paneChatUrl(DIR, "s1"), DIR)).toBeNull();
    expect(paneLandingHop(paneChatUrl(DIR, "") + "&queued=q1", DIR)).toBeNull();
    expect(paneLandingHop(paneChatUrl(DIR, "") + "&run=r1", DIR)).toBeNull();
  });
  it("anything that is not a chat door onto this clone navigates", () => {
    expect(paneLandingHop("/explorer/view" + DIR, DIR)).toBeNull();
    expect(paneLandingHop(paneChatUrl("/Users/me/Fused/canvas/custom/me/TAS_data_copy", ""), DIR)).toBeNull();
    expect(paneLandingHop(paneChatUrl("/Users/me/Fused", ""), DIR)).toBeNull();
    expect(paneLandingHop(paneChatUrl(DIR + "/sub/udf_1.py", ""), DIR)).toBeNull();
    expect(paneLandingHop("/canvases/custom/TAS_data", DIR)).toBeNull();
    expect(paneLandingHop("/tasks?peek=x", DIR)).toBeNull();
  });
});

describe("cloneEntryOfUrl", () => {
  it("a Windows clone matches its own links, either slash", () => {
    const win = "C:\\Users\\me\\Fused\\canvas\\custom\\user\\TAS";
    expect(paneLandingHop(paneChatUrl("C:/Users/me/Fused/canvas/custom/user/TAS", ""), win)).toEqual({ file: null });
    expect(paneLandingHop(paneChatUrl("C:/Users/me/Fused/canvas/custom/user/TAS/udf_1.py", ""), win)).toEqual({ file: "udf_1.py" });
    expect(paneLandingHop(paneChatUrl("C:/Users/me/Fused/canvas/custom/user/TAS/udf_1.py", ""), "C:/Users/me/Fused/canvas/custom/user/TAS")).toEqual({ file: "udf_1.py" });
  });
  it("reads embed links too, with their query (the node hop's reader)", () => {
    const e = cloneEntryOfUrl("/explorer/embed" + DIR + "/udf_1.py?session_id=s9", DIR);
    expect(e?.file).toBe("udf_1.py");
    expect(e?.params.get("session_id")).toBe("s9");
  });
  it("a malformed segment is no entry", () => {
    expect(cloneEntryOfUrl("/explorer/view" + DIR + "/%E0%A4%A", DIR)).toBeNull();
  });
});
