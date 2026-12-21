# Briefing a canvas task
trigger: you are about to start a task that changes a canvas, or the user asks you to delegate work on a canvas

A task is a separate Claude Code session in the canvas folder. It knows nothing of this chat, so the prompt is everything it gets.

1. Read `canvas.toml` and the node files the work touches now, not from memory: they change while you are away.
2. Write the prompt whole and self-contained:
   - the goal in one sentence, in the user's words;
   - the node files involved, by file name, and which are new;
   - the inputs and outputs each node should have, and the edges that change;
   - what done looks like: what to run, and what the result should show;
   - the two or three lines of what you know about this canvas that the work depends on, and nothing else.
3. One job per task. Two unrelated changes are two tasks.
4. Say what to leave alone when a careless change would break something the user relies on.
5. After it finishes, read its last turns before you tell the user it is done, and keep what it taught you about this canvas.
