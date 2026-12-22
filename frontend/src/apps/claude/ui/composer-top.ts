// A ROW THE HOST PUTS DIRECTLY ABOVE THE COMPOSER (the workspace panel's live
// listening view, D1786): above the quick-action chips in a chat, above the
// new chat's chips on its home. Null everywhere else (the Tasks page, embeds,
// a seat that is not shown).
import { createContext, type ReactNode } from "react";

export const ComposerTop = createContext<ReactNode>(null);
