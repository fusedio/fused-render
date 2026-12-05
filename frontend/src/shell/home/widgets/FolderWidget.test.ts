// A bookmark folder's rows on Home (FolderWidget `folderItems`): each
// favourite opens its PAGE (workspace-lib `favouritePageUrl`).
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { expect, test } from "bun:test";
import type { BookmarkFolder } from "@platform/lib/bookmarks";

const { folderItems } = await import("./FolderWidget");

test("a favourite saved on a chat pane links to its page, not to that chat", () => {
  const folder = {
    id: "f",
    name: "Work",
    children: [
      { id: "a", name: "Repo", url: "/explorer/view/Users/me/repo?sort=name&_side=claude&session_id=s1" },
      { id: "b", name: "Git", url: "/explorer/view/Users/me/repo?_side=git" },
      { id: "c", name: "Notes", url: "/explorer/view/Users/me/n.md?_mode=code" },
    ],
  } as unknown as BookmarkFolder;
  expect(folderItems(folder).map((i) => i.href)).toEqual([
    "/explorer/view/Users/me/repo?sort=name",
    "/explorer/view/Users/me/repo?_mode=git",
    "/explorer/view/Users/me/n.md?_mode=code",
  ]);
});
