"""What every Laya typed-decision worker shares (SPEC §40, D887): the request
check and the truncation warning.

Stdlib only, on purpose. `laya_mlx/` and `laya_onnx.py` run in separate
interpreters — one has `mlx`, the other `onnxruntime` — so neither can import
from the other, but both put `runners/` on `sys.path` and import this beside
`worker_base` and `formats`.
"""

#: The three question types Laya answers. `choice` and `score` need `criteria`
#: (the options / the rubric levels); `noul` — "No / Unknown / Yes-ish",
#: P(true) for a proposition — takes none.
QUESTION_TYPES = ("choice", "score", "noul")
_CRITERIA_TYPES = ("choice", "score")


def validate_request(body):
    """The `(state, questions)` pair out of a request body, or a `ValueError`
    that names the question at fault.

    Mirrors what each library's `Agent._to_internal` will accept, checked here
    first so the caller reads a sentence about THEIR request rather than a
    `KeyError` three frames inside the library. The route validates the same
    shape before the request reaches this process (D633's closed envelope);
    this is the second half of that pair, for a caller reaching `/generate`
    directly.
    """
    if not isinstance(body, dict):
        raise ValueError("the request body must be an object")
    state = body.get("state")
    if not isinstance(state, (str, dict, list)):
        raise ValueError(
            "'state' must be a string, an object, or a list of messages")
    if isinstance(state, str) and not state.strip():
        raise ValueError("'state' must not be empty")
    questions = body.get("questions")
    if not isinstance(questions, dict) or not questions:
        raise ValueError(
            "'questions' must be a non-empty object keyed by question id")
    for qid, q in questions.items():
        if not isinstance(q, dict):
            raise ValueError(f"question {qid!r} must be an object")
        qtype = q.get("type")
        if qtype not in QUESTION_TYPES:
            raise ValueError(
                f"question {qid!r}: 'type' must be one of "
                f"{', '.join(QUESTION_TYPES)}")
        instructions = q.get("instructions")
        if not isinstance(instructions, str) or not instructions.strip():
            raise ValueError(
                f"question {qid!r}: 'instructions' must be a non-empty string")
        criteria = q.get("criteria")
        if qtype in _CRITERIA_TYPES:
            # Same rule the route enforces (`ai_runtime._validate_questions`):
            # a choice takes labels or label: description; a score is an
            # ORDERED rubric, so only a list says which level is worst.
            if isinstance(criteria, dict) and qtype == "choice":
                labels = list(criteria)
            elif isinstance(criteria, list):
                labels = criteria
            else:
                raise ValueError(
                    f"question {qid!r}: a {qtype!r} question needs 'criteria' — "
                    + ("a list of labels or an object of label: description"
                       if qtype == "choice" else "an ordered list of levels, worst first"))
            if len(labels) < 2:
                raise ValueError(
                    f"question {qid!r}: 'criteria' needs at least two entries")
            if not all(isinstance(label, str) and label.strip() for label in labels):
                raise ValueError(
                    f"question {qid!r}: every criteria label must be a "
                    f"non-empty string")
            if len(set(labels)) != len(labels):
                raise ValueError(
                    f"question {qid!r}: criteria labels must be unique")
        elif criteria not in (None, [], {}):
            raise ValueError(
                f"question {qid!r}: a 'noul' question takes no 'criteria'")
    return state, questions


def truncation_warnings(agent, state, questions):
    """The D633 `warnings[]` entries for a state that did not fit.

    Laya fits instructions and options first and keeps only as much of the
    state as is left, silently — only too many options raises. A string or
    object state is cut from the TAIL; a conversation list is cut from the
    START so the newest turn survives (`laya_mlx.agent._encode_state`). Either
    way a page would read a confident answer about text the model did not see,
    so this re-runs the CPU-side `agent.prepare` (tokenisation only,
    milliseconds) and names the questions whose state was cut, in the slot that
    already means "we dropped part of your input".

    `agent` is a `laya_mlx` agent or any subclass: `prepare` and `cfg` are the
    only two members read. Never raises — the prediction already succeeded.
    """
    try:
        items, _ = agent.prepare(state, questions)
    except Exception:  # noqa: BLE001 - never fail a finished prediction on the check
        return []
    cut = [qid for qid, item in zip(questions, items)
           if (item.get("state_stats") or {}).get("truncated")]
    if not cut:
        return []
    max_len = int(agent.cfg.get("max_len", 512))
    lost = "start of the conversation" if isinstance(state, list) else "end of the text"
    return [{
        "type": "other",
        "message": (
            f"The state was cut to fit this model's {max_len}-token window for "
            f"question(s) {', '.join(repr(q) for q in cut)}; the {lost} was "
            f"not read. Shorten the state or the options, or use a "
            f"checkpoint with a longer window."),
    }]
