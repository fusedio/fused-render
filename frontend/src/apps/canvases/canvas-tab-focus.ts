// THE CANVAS PAGE'S TWO FOCUS QUESTIONS (CanvasWorkspace header, "Focus"),
// as pure rules — and what changes when the page is a TAB of a workspace
// (SPEC §56 WS-47).
//
// On its own page the canvas shares a document with the chat beside it, so
// "is the user typing?" and "is this window focused?" are that document's to
// answer. In a workspace tab they are not: the chat, the sidebar and the tab
// strip live in the HOST window, one level up, and the tab's own document
// knows nothing of a caret in the panel's composer — it read the typing user
// as idle (a hover pulled the keys onto canvas hotkeys) and the host's chrome
// taking the focus as the window losing it (the workbench shut pan and zoom).
// And a tab is hidden without its document hearing of it: one that held the
// focus when the reader switched away went on saying "focused".

/**
 * Whether the user is typing: the active element, followed down through
 * same-origin frames (the right pane's explorer embed nests the chat one
 * level deeper), is a text field or contenteditable. A cross-origin frame
 * (the canvas itself) cannot be seen into and reads as not typing.
 *
 * `doc` is where the walk starts: the page's own document, or — in a
 * workspace tab — the HOST's, whose active element is the panel's composer,
 * or this tab's frame (and the walk comes back down into this page).
 *
 * No `instanceof` here: an element from a child document belongs to that
 * frame's realm, where `HTMLIFrameElement`/`HTMLElement` are different
 * constructors — the walk would stop one level down (the explorer embed's
 * own frames, the chat's editors) and read the typing user as idle.
 */
export function activeElementIsEditable(doc: Document): boolean {
  let el: Element | null = doc.activeElement;
  for (let depth = 0; el && depth < 8; depth++) {
    if (el.tagName === "IFRAME") {
      let inner: Document | null = null;
      try {
        inner = (el as HTMLIFrameElement).contentDocument;
      } catch {
        inner = null;
      }
      if (!inner) return false;
      el = inner.activeElement;
      continue;
    }
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return (el as HTMLElement).isContentEditable === true;
  }
  return false;
}

/** What a document says of itself. */
export interface DocFocus {
  visible: boolean;
  focused: boolean;
}

/**
 * The window's focus as the canvas should count it (`fused-embed-host-focus`).
 * On its own page: this document visible and focused. In a workspace tab
 * (`tab` set): the HOST window visible and focused — a caret in the panel's
 * composer is the window in use, and the canvas under the pointer still pans —
 * AND this tab the shown one; a hidden tab is never focused, whatever focus
 * its frame was left holding.
 */
export function canvasHostFocused(own: DocFocus, tab: { hidden: boolean; host: DocFocus } | null): boolean {
  if (!tab) return own.visible && own.focused;
  return !tab.hidden && tab.host.visible && tab.host.focused;
}
