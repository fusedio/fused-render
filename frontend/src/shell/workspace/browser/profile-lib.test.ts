// The browser profiles' UI, its pure half (D1741): a typed name's refusals and
// the delete confirm's words.
import { describe, expect, test } from "bun:test";
import { copiedText, copyConfirmText, deleteText, nameProblem, withCopiedSites } from "./profile-lib";
import { profileHue, profileLetter } from "./ProfileAvatar";

const row = (name: string, site_count = 0, chat_count?: number) => ({
  id: "bp_000000000001",
  name,
  colour: "blue",
  letter: name[0],
  path: "/f/" + name,
  sites: [],
  site_count,
  missing: false,
  ...(chat_count === undefined ? {} : { chat_count }),
});

describe("nameProblem", () => {
  test("refuses empty, a path character, a leading dot, a name used in any case", () => {
    expect(nameProblem("  ", [])).toBe("Enter a name.");
    expect(nameProblem("a/b", [])).not.toBeNull();
    expect(nameProblem("a:b", [])).not.toBeNull();
    expect(nameProblem(".hidden", [])).not.toBeNull();
    expect(nameProblem("work", [{ name: "Work" }])).toBe("Name already used.");
    expect(nameProblem(" Side ", [{ name: "Work" }])).toBeNull();
  });
});

describe("deleteText", () => {
  test("says what goes: sign-ins, the tabs here, the folder and its sites, the chats", () => {
    expect(deleteText(row("Work", 12, 5), 3)).toBe(
      "Signs out of everything in Work. Closes 3 tabs. Its folder and 12 sites go to Trash, with their history. 5 chats are archived.",
    );
    expect(deleteText(row("Client X"), 0)).toBe("Signs out of everything in Client X. Its folder goes to Trash.");
    expect(deleteText(row("One", 1, 1), 1)).toBe("Signs out of everything in One. Closes 1 tab. Its folder and 1 site go to Trash, with their history. 1 chat is archived.");
  });
});

describe("the avatar", () => {
  test("the name's first letter, upper case; a known colour's hue, else grey", () => {
    expect(profileLetter("work")).toBe("W");
    expect(profileLetter("  ")).toBe("?");
    expect(profileLetter("ñandu")).toBe("Ñ");
    expect(profileHue("teal")).toBe("var(--series-5)");
    expect(profileHue("nope")).toBe(profileHue("grey"));
  });
});

describe("copy sign-ins words (D1744)", () => {
  test("the confirm names the source and the profile and warns once", () => {
    expect(copyConfirmText("Chrome · Me · me@x.com", "Work")).toBe(
      "Copies the sign-ins of Chrome · Me · me@x.com into Work. Some sites may still ask you to sign in again.",
    );
  });
  test("the done line counts cookies and asks for a reload", () => {
    expect(copiedText(1, "Work")).toBe("Copied 1 cookie. Reload open Work tabs to use them.");
    expect(copiedText(42, "Work")).toBe("Copied 42 cookies. Reload open Work tabs to use them.");
    expect(copiedText(0, "Work")).toBe("Nothing could be copied.");
  });
  test("a copy's sites join the server's, once each, the server's first", () => {
    expect(withCopiedSites(["Google"], ["GitHub", "Google"])).toEqual(["Google", "GitHub"]);
    expect(withCopiedSites(["Google"], undefined)).toEqual(["Google"]);
  });
});
