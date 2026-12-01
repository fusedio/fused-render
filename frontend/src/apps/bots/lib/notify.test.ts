// A notification's click in a workspace tab (SPEC §56 WS-50): the host opens
// the Bots tab on that bot — shown first — and the page selects nothing
// itself, so a background tab never moves or marks a bot read unseen.
import { describe, expect, test } from "bun:test";
import { getState } from "../state/store";
import { showBotFromNotice } from "./notify";

describe("showBotFromNotice", () => {
  test("in a workspace frame the host opens the bot's page; the page's own selection is not touched", () => {
    const asked: string[] = [];
    const before = getState().sel;
    showBotFromNotice("ab12 cd", (href) => {
      asked.push(href);
      return true;
    });
    expect(asked).toEqual(["/bots/ab12%20cd"]);
    expect(getState().sel).toBe(before);
  });
});
