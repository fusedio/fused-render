"""Instant facts the app works out itself for a call's quick take (D1802)."""

import datetime as dt
from zoneinfo import ZoneInfo

import pytest

from fused_render import browser_call_compute as bcc

NOW = dt.datetime(2026, 12, 23, 15, 42, tzinfo=ZoneInfo("Asia/Kolkata"))


@pytest.mark.parametrize("q, text, ref", [
    ("What time is it?", "It's 3:42 PM (IST).", bcc.CLOCK),
    ("What's the time in London?", "It's 10:12 AM (GMT).", bcc.CLOCK),
    ("What day is it today?", "It's Wednesday, 23 December 2026.", bcc.CLOCK),
    ("What time is 3 PM PST in India?", "3:00 PM PST is 4:30 AM IST the next day.", bcc.TIMEZONE),
    ("What's 12 times 7?", "12 × 7 = 84.", bcc.ARITHMETIC),
    ("How much is 1,200 divided by 4?", "1200 ÷ 4 = 300.", bcc.ARITHMETIC),
    ("what's 15% of 200", "15% of 200 is 30.", bcc.ARITHMETIC),
    ("10 miles in km", "10 miles is 16.09 km.", bcc.UNITS),
    ("how many minutes in 3 hours", "3 hours is 180 minutes.", bcc.UNITS),
    ("30°C in F", "30°C is 86°F.", bcc.UNITS),
])
def test_the_app_works_out_clock_arithmetic_and_conversions(q, text, ref):
    assert bcc.compute(q, NOW) == {"text": text, "ref": ref}


@pytest.mark.parametrize("q", [
    "How many PRs did Akshil open today?", "what's the 2026-12-23 plan", "Is it 2:30 PM his time?",
    "what does SLA stand for", "what's 10 / 0", "what is 2^100", "5 kg in miles", "", "What's the plan?",
])
def test_anything_it_cannot_read_surely_is_left_to_the_model(q):
    assert bcc.compute(q, NOW) is None
