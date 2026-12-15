// "OPEN IN TASKS": the URL it writes must be the one the Tasks page reads back.
import { expect, test } from "bun:test";
import { openInTasksHref, TASKS_PEEK_PARAM } from "@platform/lib/task-actions";
import { PEEK_PARAM, readPeekParam } from "./task-peek-store";

test("the href is the Tasks page's own deep link", () => {
  expect(TASKS_PEEK_PARAM).toBe(PEEK_PARAM);
  const href = openInTasksHref({ on: true, taskKey: "k/1", pathname: "/" })!;
  expect(readPeekParam(href.slice(href.indexOf("?")))).toBe("k/1");
});
