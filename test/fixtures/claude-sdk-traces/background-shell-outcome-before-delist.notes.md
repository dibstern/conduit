# Background shell outcome before its task-list drop

A deterministic derived trace, not a new live capture. Source:
`background-shell-ends-between-turns.jsonl`.

In every recorded Claude trace, a background task leaves `background_tasks_changed`
before its `task_updated` / `task_notification` arrive. This trace keeps lines
1-84 and moves the source's line 85 (`background_tasks_changed` with `tasks: []`)
after lines 86-87. The outcome then lands while the task is still listed, and the
drop comes last. The server must end the row by its outcome (`ended_by` stays
NULL), and the later drop must not overwrite that.

`scripts/verify-background-ends.mjs` (case `claude-outcome-then-delist`) holds at
line 85 (`--claude 1:85`) so it can capture the running card.
