"""Instant facts the app works out itself, for a call's quick take (D1802).

A question the triage marks as an instant fact ("what time is it", "3 PM PST
in IST", "12 times 7", "10 miles in km") is answered here when it can be, with
no model: the Mac's clock, plain arithmetic, a time-zone conversion between
known zones, or a unit conversion. Only such an app-computed value may be
labelled "Solid" with the source "computed"
(`browser_call_confidence.quick_label`); the model's own quick take keeps its
lower label. Anything this cannot read surely returns None (never a guess).
"""

from __future__ import annotations

import ast
import datetime as _dt
import operator
import re
from zoneinfo import ZoneInfo

#: Where a computed value came from (the source's ref, shown on its hint).
CLOCK = "This Mac's clock"
ARITHMETIC = "Arithmetic"
TIMEZONE = "Time-zone conversion"
UNITS = "Unit conversion"

# Zones named by abbreviation, region or city. PST/EST and friends mean the
# region's time as people say them on calls (its daylight time when in force).
ZONES = {
    "pst": "America/Los_Angeles", "pdt": "America/Los_Angeles", "pt": "America/Los_Angeles",
    "pacific": "America/Los_Angeles", "california": "America/Los_Angeles",
    "san francisco": "America/Los_Angeles", "sf": "America/Los_Angeles", "seattle": "America/Los_Angeles",
    "los angeles": "America/Los_Angeles",
    "mst": "America/Denver", "mdt": "America/Denver", "mountain": "America/Denver", "denver": "America/Denver",
    "cst": "America/Chicago", "cdt": "America/Chicago", "central": "America/Chicago", "chicago": "America/Chicago",
    "est": "America/New_York", "edt": "America/New_York", "et": "America/New_York",
    "eastern": "America/New_York", "new york": "America/New_York", "nyc": "America/New_York",
    "ist": "Asia/Kolkata", "india": "Asia/Kolkata", "bangalore": "Asia/Kolkata", "bengaluru": "Asia/Kolkata",
    "mumbai": "Asia/Kolkata", "delhi": "Asia/Kolkata",
    "utc": "UTC", "gmt": "UTC",
    "bst": "Europe/London", "uk": "Europe/London", "london": "Europe/London",
    "cet": "Europe/Paris", "cest": "Europe/Paris", "paris": "Europe/Paris", "berlin": "Europe/Berlin",
    "jst": "Asia/Tokyo", "japan": "Asia/Tokyo", "tokyo": "Asia/Tokyo",
    "sgt": "Asia/Singapore", "singapore": "Asia/Singapore",
    "aest": "Australia/Sydney", "sydney": "Australia/Sydney",
}
_ZONE_RX = "|".join(sorted((re.escape(z) for z in ZONES), key=len, reverse=True))
_TIME_RX = r"(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?"

_NOW_TIME = re.compile(r"\bwhat(?:'s| is)?\s+(?:the\s+)?time\b(?:\s+is\s+it)?(?:\s+(?:right\s+)?now)?"
                       rf"(?:\s+(?:in|for)\s+({_ZONE_RX})\b)?", re.I)
_NOW_DATE = re.compile(r"\bwhat(?:'s| is)\s+(?:the\s+|today'?s\s+)?date\b|\bwhat\s+day\s+is\s+(?:it|today)\b|"
                       r"\btoday'?s\s+date\b", re.I)
_CONVERT_TIME = re.compile(rf"\b{_TIME_RX}\s+({_ZONE_RX})\b\s*(?:is\s+what\s+)?(?:in|to|for)\s+({_ZONE_RX})\b",
                           re.I)

_OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
        ast.Pow: operator.pow, ast.USub: operator.neg, ast.UAdd: operator.pos}
_WORD_OPS = [(r"\bdivided\s+by\b", "/"), (r"\bover\b", "/"), (r"\bmultiplied\s+by\b", "*"), (r"\btimes\b", "*"),
             (r"\bplus\b", "+"), (r"\bminus\b", "-"), (r"[x×]", "*"), (r"÷", "/")]
_MATH_ASK = re.compile(r"\b(?:what(?:'s| is)|how\s+much\s+is|calculate|compute)\b", re.I)
_EXPR = re.compile(r"[\d.\s()+\-*/^]+")
_PERCENT = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:%|percent)\s+of\s+(\d[\d,]*(?:\.\d+)?)\b", re.I)
_DATE_OR_CLOCK = re.compile(r"\d{4}-\d{1,2}-\d{1,2}|\d{1,2}:\d{2}")

# Units by dimension: name -> (dimension, factor to the base unit).
_UNITS = {
    "km": ("len", 1000.0), "kilometer": ("len", 1000.0), "kilometre": ("len", 1000.0),
    "m": ("len", 1.0), "meter": ("len", 1.0), "metre": ("len", 1.0),
    "cm": ("len", 0.01), "centimeter": ("len", 0.01), "centimetre": ("len", 0.01),
    "mile": ("len", 1609.344), "mi": ("len", 1609.344),
    "ft": ("len", 0.3048), "foot": ("len", 0.3048), "feet": ("len", 0.3048),
    "kg": ("mass", 1.0), "kilo": ("mass", 1.0), "kilogram": ("mass", 1.0),
    "g": ("mass", 0.001), "gram": ("mass", 0.001),
    "lb": ("mass", 0.45359237), "lbs": ("mass", 0.45359237), "pound": ("mass", 0.45359237),
    "second": ("time", 1.0), "sec": ("time", 1.0), "minute": ("time", 60.0), "min": ("time", 60.0),
    "hour": ("time", 3600.0), "hr": ("time", 3600.0), "day": ("time", 86400.0), "week": ("time", 604800.0),
    "celsius": ("temp", 0.0), "c": ("temp", 0.0), "fahrenheit": ("temp", 0.0), "f": ("temp", 0.0),
}
_UNIT_RX = r"(?:" + "|".join(sorted((re.escape(u) for u in _UNITS), key=len, reverse=True)) + r")(?:e?s)?"
_NUM = r"(-?\d[\d,]*(?:\.\d+)?)"
_CONVERT_UNIT = re.compile(rf"{_NUM}\s*(?:°\s*)?(?:degrees?\s+)?({_UNIT_RX})\b\s+(?:in|to|into|is\s+how\s+many)\s+"
                           rf"(?:°\s*)?({_UNIT_RX})\b", re.I)
_HOW_MANY = re.compile(rf"\bhow\s+many\s+({_UNIT_RX})\s+(?:are\s+)?(?:in|is)\s+{_NUM}\s*({_UNIT_RX})\b", re.I)


def _unit(word: str) -> str | None:
    w = word.lower().rstrip(".")
    if w in _UNITS:
        return w
    for suf in ("es", "s"):
        if w.endswith(suf) and w[: -len(suf)] in _UNITS:
            return w[: -len(suf)]
    return None


def _num(x: float) -> str:
    if abs(x - round(x)) < 1e-9:
        return f"{int(round(x)):,}"
    s = f"{x:,.2f}".rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


def _clock(t: _dt.datetime) -> str:
    return t.strftime("%I:%M %p").lstrip("0")


def _zone_name(t: _dt.datetime, word: str) -> str:
    return t.tzname() or word.upper()


def _now(now: _dt.datetime | None) -> _dt.datetime:
    return now if now is not None else _dt.datetime.now().astimezone()


def _time_now(m: re.Match, now: _dt.datetime) -> dict:
    zone = (m.group(1) or "").lower()
    t = now.astimezone(ZoneInfo(ZONES[zone])) if zone else now
    where = f" ({_zone_name(t, zone)})" if zone or t.tzname() else ""
    return {"text": f"It's {_clock(t)}{where}.", "ref": CLOCK}


def _convert_time(m: re.Match, now: _dt.datetime) -> dict | None:
    hour, minute, ampm, src, dst = m.group(1), m.group(2), (m.group(3) or "").replace(".", "").lower(), \
        m.group(4).lower(), m.group(5).lower()
    h, mi = int(hour), int(minute or 0)
    if mi > 59 or h > 23 or (ampm and not 1 <= h <= 12):
        return None
    if ampm == "pm" and h != 12:
        h += 12
    elif ampm == "am" and h == 12:
        h = 0
    zs, zd = ZoneInfo(ZONES[src]), ZoneInfo(ZONES[dst])
    base = now.astimezone(zs)
    at = _dt.datetime(base.year, base.month, base.day, h, mi, tzinfo=zs)
    there = at.astimezone(zd)
    days = (there.date() - at.date()).days
    when = {1: " the next day", -1: " the day before"}.get(days, "")
    return {"text": f"{_clock(at)} {_zone_name(at, src)} is {_clock(there)} {_zone_name(there, dst)}{when}.",
            "ref": TIMEZONE}


def _eval(node: ast.AST) -> float:
    if isinstance(node, ast.Expression):
        return _eval(node.body)
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return float(node.value)
    if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
        a, b = _eval(node.left), _eval(node.right)
        if isinstance(node.op, ast.Pow) and abs(b) > 10:
            raise ValueError("exponent too large")
        return _OPS[type(node.op)](a, b)
    if isinstance(node, ast.UnaryOp) and type(node.op) in _OPS:
        return _OPS[type(node.op)](_eval(node.operand))
    raise ValueError("not arithmetic")


def _arithmetic(text: str) -> dict | None:
    m = _PERCENT.search(text)
    if m:
        p, of = float(m.group(1)), float(m.group(2).replace(",", ""))
        return {"text": f"{_num(p)}% of {_num(of)} is {_num(p * of / 100)}.", "ref": ARITHMETIC}
    if not _MATH_ASK.search(text) or _DATE_OR_CLOCK.search(text):
        return None
    t = re.sub(r"(?<=\d),(?=\d{3}\b)", "", text)
    for rx, op in _WORD_OPS:
        t = re.sub(rx, f" {op} ", t, flags=re.I)
    best = ""
    for m in _EXPR.finditer(t):
        cand = m.group(0).strip()
        if len(re.findall(r"\d+(?:\.\d+)?", cand)) >= 2 and re.search(r"\d\s*[-+*/^]\s*[\d(]", cand):
            if len(cand) > len(best):
                best = cand
    if not best:
        return None
    try:
        val = _eval(ast.parse(best.replace("^", "**"), mode="eval"))
    except (SyntaxError, ValueError, ZeroDivisionError, OverflowError):
        return None
    shown = re.sub(r"\s+", " ", best).replace("*", "×").replace("/", "÷")
    return {"text": f"{shown} = {_num(val)}.", "ref": ARITHMETIC}


def _convert_units(n: float, a: str, b: str) -> dict | None:
    ua, ub = _unit(a), _unit(b)
    if not ua or not ub or ua == ub:
        return None
    da, fa = _UNITS[ua]
    db, fb = _UNITS[ub]
    if da != db:
        return None
    if da == "temp":
        to_f = ub in ("f", "fahrenheit")
        if to_f == (ua in ("f", "fahrenheit")):
            return None
        val = n * 9 / 5 + 32 if to_f else (n - 32) * 5 / 9
        return {"text": f"{_num(n)}°{'C' if to_f else 'F'} is {_num(val)}°{'F' if to_f else 'C'}.", "ref": UNITS}
    val = n * fa / fb
    return {"text": f"{_num(n)} {a.lower()} is {_num(val)} {b.lower()}.", "ref": UNITS}


def compute(text: str, now: _dt.datetime | None = None) -> dict | None:
    """`{"text", "ref"}` when the app can work the instant fact out itself,
    else None. `now` (aware) is for tests; the Mac's clock otherwise."""
    t = " ".join(str(text or "").replace("\u2019", "'").split())
    if not t:
        return None
    try:
        m = _CONVERT_TIME.search(t)
        if m:
            return _convert_time(m, _now(now))
        m = _HOW_MANY.search(t)
        if m:
            return _convert_units(float(m.group(2).replace(",", "")), m.group(3), m.group(1))
        m = _CONVERT_UNIT.search(t)
        if m:
            return _convert_units(float(m.group(1).replace(",", "")), m.group(2), m.group(3))
        m = _NOW_TIME.search(t)
        if m and not re.search(r"\d", t):
            return _time_now(m, _now(now))
        if _NOW_DATE.search(t) and not re.search(r"\d", t):
            return {"text": f"It's {_now(now).strftime('%A, %-d %B %Y')}.", "ref": CLOCK}
        return _arithmetic(t)
    except Exception:  # noqa: BLE001 - never a crash on a call; just no computed answer
        return None
