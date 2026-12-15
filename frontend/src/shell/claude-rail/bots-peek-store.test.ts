// The Bots card's store and the door's press rule (door-card-store
// `doorAction`; D1620: back with the rail's Bots and Tasks doors).
import { describe, expect, test } from "bun:test";
import { BOTS_CARD_KEY, BOTS_PEEK_ID, botsCardStore, botsDoorAction } from "./bots-peek-store";
import { doorAction } from "./door-card-store";

describe("a door's press", () => {
  test("a modified press is the page's, whatever the card does", () => {
    expect(doorAction({ modified: true, ready: true, pinned: false })).toBe("native");
    expect(doorAction({ modified: true, ready: false, pinned: true })).toBe("native");
  });

  test("with no card to show it opens the page", () => {
    expect(doorAction({ modified: false, ready: false, pinned: false })).toBe("navigate");
  });

  test("else it pins the card, and pinned already closes it", () => {
    expect(doorAction({ modified: false, ready: true, pinned: false })).toBe("pin");
    expect(doorAction({ modified: false, ready: true, pinned: true })).toBe("close");
  });

  test("the Bots door runs on the same rule, with its own key, id and pin word", () => {
    expect(botsDoorAction).toBe(doorAction);
    expect(botsCardStore.key).toBe(BOTS_CARD_KEY);
    expect(botsCardStore.id).toBe(BOTS_PEEK_ID);
    expect(botsCardStore.pinWord).toBe("bots");
  });
});
