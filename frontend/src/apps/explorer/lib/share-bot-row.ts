// The "Send to bot…" row: the file goes to a bot's FILES folder with a
// message (shell/ShareBotModal, opened through platform/lib/share-bot). One
// definition for every menu a file or folder has — the kebabs, the crumb bar,
// the listing background and a listing row (bar-menus' entryMenu `bot` row,
// right after the open rows) — and pure, like Preview's `shareRow`.
//
// A FILE OR A FOLDER: a file is copied to the bot's FILES folder; a folder is
// added to the folders the bot may read.
//
// ABSENT where the server runs no bots (Windows).
import { createElement } from "react";
import { Bot } from "lucide-react";
import type { MenuEntry } from "@platform/ui/ContextMenu";

export function shareBotRow(args: { botsAvailable: boolean; isDir: boolean; onClick: () => void }): MenuEntry[] {
  if (!args.botsAvailable) return [];
  return [
    {
      label: "Send to bot…",
      // lucide at MenuIcons' own weight (1.5 on a 24 grid, 16px).
      icon: createElement(Bot, { size: 16, strokeWidth: 1.5, "aria-hidden": true }),
      title: args.isDir ? "Let a bot read this folder, with a message" : "Send this file to a bot, with a message",
      onClick: args.onClick,
    },
  ];
}
