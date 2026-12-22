import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import { CallQuestions } from "./CallQuestionBlock";
import type { CallQuestion } from "./call-questions-lib";

// ASK ABOUT THE CALL (D1802): the card, never the composer, takes a typed
// question while the tab listens.

const question = (id: string, over: Partial<CallQuestion> = {}): CallQuestion => ({
  id,
  who: "Sina",
  question: "What's our Q3 number?",
  t: 1,
  state: "ready",
  forPerson: true,
  approaches: [],
  answers: [],
  busy: false,
  added: false,
  ...over,
});

const noop = () => undefined;
const texts = (r: ReactTestRenderer) =>
  r.root
    .findAll((n) => typeof n.type === "string")
    .flatMap((n) => n.children.filter((c): c is string => typeof c === "string"))
    .join(" ");
const input = (r: ReactTestRenderer): ReactTestInstance => r.root.find((n) => n.type === "input");
const type = (r: ReactTestRenderer, value: string) => act(() => input(r).props.onChange({ target: { value } }));
const enter = async (r: ReactTestRenderer) => {
  await act(async () => {
    input(r).props.onKeyDown({ key: "Enter", preventDefault: noop });
  });
};

test("no question and no ask (listening off, the page's card): nothing", () => {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<CallQuestions questions={[]} variant="panel" chatBusy={false} handoff={noop} />);
  });
  expect(r.toJSON()).toBe(null);
});

test("no question yet: one 'Ask about this call…' row; Enter asks and it reads as 'You asked:' until its block comes", async () => {
  const asked: string[] = [];
  const ask = (t: string) => {
    asked.push(t);
    return Promise.resolve("q9");
  };
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<CallQuestions questions={[]} variant="panel" chatBusy={false} handoff={noop} ask={ask} />);
  });
  expect(input(r).props.placeholder).toBe("Ask about this call…");
  type(r, "  When does it ship?  ");
  await enter(r);
  expect(asked).toEqual(["When does it ship?"]);
  expect(texts(r)).toContain("You asked:");
  expect(texts(r)).toContain("When does it ship?");
  expect(texts(r)).toContain("Reading the question…");
  expect(r.root.findAll((n) => n.type === "input").length).toBe(0);
  // Its own block arrives on the next poll and takes the draft's place.
  act(() => {
    r.update(<CallQuestions questions={[question("q9", { who: "You", quiet: true, question: "When does it ship?" })]} variant="panel" chatBusy={false} handoff={noop} ask={ask} />);
  });
  expect(texts(r)).not.toContain("Reading the question…");
  expect(r.root.findAll((n) => n.props["aria-label"] === "New question").length).toBe(1);
});

test("not taken: the row comes back with the words kept", async () => {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<CallQuestions questions={[]} variant="panel" chatBusy={false} handoff={noop} ask={() => Promise.resolve("")} />);
  });
  type(r, "Again?");
  await enter(r);
  expect(input(r).props.value).toBe("Again?");
  expect(input(r).props.placeholder).toBe("Ask about this call…");
});

test("a block on view: '+ New question' opens an empty 'You asked:' with the input focused; Escape goes back", () => {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<CallQuestions questions={[question("a")]} variant="panel" chatBusy={false} handoff={noop} ask={() => Promise.resolve("b")} />);
  });
  const btn = r.root.find((n) => n.type === "button" && n.props["aria-label"] === "New question");
  act(() => btn.props.onClick());
  expect(texts(r)).toContain("You asked:");
  expect(input(r).props.autoFocus).toBe(true);
  expect(input(r).props.value).toBe("");
  act(() => input(r).props.onKeyDown({ key: "Escape", preventDefault: noop }));
  expect(texts(r)).toContain("Sina asked:");
});

test("without ask (the card over the page) the block has no '+ New question'", () => {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<CallQuestions questions={[question("a")]} variant="page" chatBusy={false} handoff={noop} />);
  });
  expect(r.root.findAll((n) => n.props["aria-label"] === "New question").length).toBe(0);
});
