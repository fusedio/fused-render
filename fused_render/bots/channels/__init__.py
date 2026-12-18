"""Channels: the surfaces a bot's one conversation reaches a person on
(docs/bots.md §10). `base` is the contract, `router` the policy, one module
per channel kind beside them. `registry.start()` builds the router with every
channel this platform has; nothing here starts on import.

The engines use three helpers from here, so a task thread never touches a
channel object: `caps_for(via)`, `prompt_for(bot)` and `login_text(bot, q)`."""
from __future__ import annotations

from fused_render import capabilities

from fused_render.bots.channels import base
from fused_render.bots.channels.base import WEB_CAPS, Caps

KIND_LABELS = {"imessage": "iMessage", "botsend": "a local script (botsend)", "web": "the web page",
               base.HANDOFF_KIND: "Super Bot", base.APP_KIND: "an app page (fused.bots)",
               base.PHONE_KIND: "the Fused Render app on their phone"}

# The iOS app's Bots screens (docs §14) show the whole chat: cards with buttons, option chips, thumbnails, the live
# shot. What the phone cannot do is drive the bot's browser on the Mac (no take-over there), so a `login` still
# means walking to the Mac.
PHONE_CAPS = Caps(can_login=False)


def available() -> list:
    """The channel objects this platform can run (iMessage needs macOS)."""
    out = []
    if capabilities.supported("imessage"):
        from fused_render.bots.channels.imessage import ImessageChannel
        out.append(ImessageChannel())
    return out


def caps_for(via) -> Caps:
    """What the surface a task came from can show (web for anything unknown)."""
    kind = (via or {}).get("kind") or base.WEB_KIND
    if kind == "imessage":
        from fused_render.bots.channels.imessage import CAPS
        return CAPS
    if kind == base.PHONE_KIND:
        return PHONE_CAPS
    return WEB_CAPS


def prompt_for(bot) -> str:
    """The CHANNEL paragraph for this task's prompt ('' for web and routine tasks)."""
    v = getattr(bot, "task_via", None)
    return base.prompt_section(v, caps_for(v), KIND_LABELS.get((v or {}).get("kind") or "", ""),
                               approvals=base.approvals_by_text(getattr(bot, "meta", None)))


def origin_label(bot) -> str:
    """The 'task from …' phrase in the YOU line of both engines."""
    v = getattr(bot, "task_via", None) or {}
    kind = v.get("kind") or base.WEB_KIND
    if kind == base.ROUTINE_KIND or getattr(bot, "task_origin", "manual") == "routine":
        return "routine (user may be away)"
    if kind == base.WEB_KIND:
        return "chat"
    if kind == base.HANDOFF_KIND:
        return "Super Bot (a hand-off; your final message is the result it gets)"
    if kind == base.APP_KIND:
        return f"the app {base.app_key_of(v)!r} (its page reads your final message as the result; the user is at the Mac)"
    if kind == base.PHONE_KIND:
        return f"{KIND_LABELS[kind]} (user is on their phone, reading this chat there, not at the Mac)"
    return f"{KIND_LABELS.get(kind, kind)} (user is on their phone, replies are texted back)"


def login_text(bot, q: str) -> str:
    """The question shown for a `login`: the web user is already looking at the
    live view and has control; a phone user has to come to the Mac."""
    if caps_for(getattr(bot, "task_via", None)).can_login:
        return f"{q} I've paused and opened my browser for you. Sign in there, then click Done."
    return (f"{q} I've paused with my browser handed to you: on the Mac, open this bot in fused-render, "
            "sign in there, then click Done. I'll wait.")
