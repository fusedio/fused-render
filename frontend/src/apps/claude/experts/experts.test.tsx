// The expert task tools read as plain words in the tool row, the status line
// and the approval card, and every other tool keeps its own name.
import { expect, test } from "bun:test";

import { packedExpertLines, packToast, plainReason, plainSentence } from "@platform/lib/experts";
import { expertToolLabel } from "./tool-labels";
import { summarizePermission } from "../protocol/summaries";
import { activityDetail, activityVerb } from "../ui/WorkingLine";

const T = (t: string) => `mcp__fused_render__expert_${t}`;

test("the three labels name the expert from the tool input", () => {
  expect(expertToolLabel(T("pull"), "Canvas", true)).toBe("Used the Canvas expert");
  expect(expertToolLabel(T("pull"), undefined, true)).toBe("Looked up the experts");
  expect(expertToolLabel(T("note"), "Canvas", true)).toBe("Sent a note to the Canvas expert");
  expect(expertToolLabel(T("breakout"), "Canvas", true)).toBe("Breakout with the Canvas expert");
});

test("tools that are not the three get no label", () => {
  expect(expertToolLabel(T("list"), "Canvas", true)).toBeNull();
  expect(expertToolLabel("mcp__fused_render__s3_read", "Canvas", true)).toBeNull();
});

test("the status line says it while it runs, without the name repeated as detail", () => {
  const stats = {
    phase: "tooling",
    activity: { tool: { name: T("note"), detail: "Canvas" } },
  } as unknown as Parameters<typeof activityVerb>[0];
  expect(activityVerb(stats, "Thinking", 0)).toBe("Sending a note to the Canvas expert");
  expect(activityDetail(stats)).toBe("");
});

test("the app's own expert: create, edit and skills read as words, running and done", () => {
  expect(expertToolLabel(T("create"), "Budget", true)).toBe("Created the Budget expert");
  expect(expertToolLabel(T("create"), "Budget", false)).toBe("Creating the Budget expert");
  expect(expertToolLabel(T("edit"), "Budget", true)).toBe("Edited the Budget expert");
  expect(expertToolLabel(T("skill_save"), "Budget", true)).toBe("Saved a skill of the Budget expert");
  expect(expertToolLabel(T("skill_delete"), "Budget", false)).toBe("Removing a skill of the Budget expert");
});

test("the create card names the expert and the app", () => {
  const card = summarizePermission({
    tool: T("create"),
    input: { name: "Budget", about: "Household budgets", app: "/Users/me/Fused/local/budget" },
  });
  expect(card.sub).toBe("New expert Budget for the app budget");
  expect(card.body).toBe("Household budgets");
  expect(summarizePermission({ tool: T("skill_delete"), input: { expert: "Budget", skill: "bills" } }).sub).toBe(
    "Remove the skill bills of the Budget expert",
  );
});

test("a missing name never leaves a gap in the words", () => {
  expect(expertToolLabel(T("note"), undefined, true)).toBe("Sent a note to an expert");
  expect(expertToolLabel(T("edit"), "  ", false)).toBe("Editing an expert");
  expect(summarizePermission({ tool: T("create"), input: { about: "x" } }).sub).toBe(
    "New expert for the app this task works in if it is in one",
  );
  expect(summarizePermission({ tool: T("skill_delete"), input: {} }).sub).toBe("Remove a skill of an expert");
});

test("pack lines say Includes only for what this call wrote, and every refusal", () => {
  const p = {
    written: ["/apps/w/expert-aaaa1111.fusedexpert"],
    included: [
      { id: "aaaa1111", name: "Weather", skills: 2 },
      { id: "bbbb2222", name: "Maps", skills: 1 },
    ],
    refused: [{ id: "cccc3333", name: "", why: "its original is not on this Mac." }],
  };
  expect(packedExpertLines(p)).toEqual([
    "Includes the expert Weather.",
    "The app's expert was not packed: its original is not on this Mac.",
  ]);
  // A routine publish with nothing rewritten says nothing.
  expect(packedExpertLines({ written: [], included: p.included, refused: [] })).toEqual([]);
  expect(packedExpertLines({ written: ["C:\\apps\\w\\expert-aaaa1111.fusedexpert"], included: [{ id: "aaaa1111", name: "", skills: 0 }] })).toEqual([
    "Includes the app's expert.",
  ]);
  expect(packedExpertLines({ refused: [{ id: "x", name: "W", why: "KeyError" }] })).toEqual(["W was not packed."]);
  expect(packToast({ written: [], included: p.included, refused: [] }, "weather")).toBe("Weather, Maps are already packed.");
  expect(packToast({ written: [], included: [], refused: [] }, "weather")).toBe("Nothing to pack for weather.");
});

test("a server reason shows only when it reads as words", () => {
  expect(plainSentence("the packed expert is missing or too large.")).toBe("The packed expert is missing or too large");
  expect(plainSentence("the packed expert is not the expert the app names")).toBe(
    "The packed expert is not the expert the app names",
  );
  // The server's own refusal sentences read as words.
  for (const said of [
    "An expert named Weather already exists",
    "Weather already belongs to another app",
    "This app already has an expert for that id: Weather",
    "the check for secrets could not finish. An earlier version of it still travels with the app",
    "it may hold a secret (in about, skills/rates.md)",
    "the new expert's lineage was not recorded",
  ]) {
    expect(plainReason(said)).toBe(said);
  }
  for (const raw of ["BadZipFile", "[Errno 2] No such file or directory: '/x'", "'key'", "KeyError: 'name'", "", null]) {
    expect(plainReason(raw)).toBeNull();
  }
});
