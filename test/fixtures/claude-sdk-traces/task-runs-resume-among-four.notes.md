# Task Runs: an agent resumed among three others in one turn

Composed, not a live capture (conduit-test-hyx7k.5): the smallest turn that shows what session
ses_7b244 showed. That session was deleted, so its own frames are gone.

Every system, user, assistant and result frame is a line of the live capture
`task-runs-send-message-resume.jsonl`, with the ids, `count one` and prompts renumbered for agents
two to four, and fresh `uuid`s. That capture ran without partial messages, which a main tool row
needs, so each assistant step is wrapped in stream frames carrying its own content; their envelopes
come from `concurrent-background-work-turn.jsonl`.

What it records, by line:

- 2 to 37: four background agents launched in one turn, each listed before its `task_started`.
- 38 to 40: agent one ends.
- 41 to 56: SendMessage resumes agent one (same `task_id`, a new `run_id`), and the turn ends.
- 57 to 59: the resumed run ends.
- 60 to 68: agents two to four end, one after another.
