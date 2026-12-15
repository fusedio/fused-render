

def test_runaway_children_warn_once_and_rearm(monkeypatch):
    from fused_render import health

    events = []
    monkeypatch.setattr(health, "record_event", lambda kind, **f: events.append((kind, f)))
    trail = health.ResourceTrail(backend=None)
    big = {"other": {"n": health.CHILD_WARN + 1, "rss": 0}}
    trail._watch_children(big)
    trail._watch_children(big)
    assert [k for k, _ in events] == ["runaway-children"]
    trail._watch_children({"other": {"n": 3, "rss": 0}})
    trail._watch_children(big)
    assert len(events) == 2
