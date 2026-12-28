# Task Runs: a background agent resumed with SendMessage

A live capture (conduit-test-hyx7k.4): Claude Code 2.1.337 through the Claude Agent SDK, one
streaming session in an empty folder, Haiku. Three prompts: start a background agent and a
background shell, resume the finished agent with SendMessage, then the SDK's `stopTask` on the
shell. Edited after capture: the working folder's paths were replaced with
`/private/tmp/task-runs-capture`, the init frame lost its plugins, skills, slash commands, memory
paths and socket path, and the `rate_limit_event` frame was dropped. Nothing else changed. Partial
messages were off, so assistant text arrives only as whole messages.

What it records, by line:

- 3, 4: the list names the agent's run before `task_started` opens it. 9, 10: the shell likewise.
- 14, 15: a foreground shell inside the agent (`parent_task_id`, never listed) ends with
  `task_notification` alone, no `task_updated`.
- 19 to 21: the agent ends: `task_updated`, `task_notification`, then the list drops it.
- 33, 34: SendMessage resumes the agent: same `task_id`, a new `run_id` that sorts after the first,
  launched by the SendMessage call, listed before its `task_started`.
- 44 to 46: the resumed run ends the same way.
- 50 to 52: `stopTask` kills the shell: `killed`, then `stopped`, then an empty list.

What it does not record: a paused run. Claude Code 2.1.337 pauses only a workflow
(`local_workflow`), from its terminal UI, and the SDK has no control request for it, so a session
driven through the SDK never pauses one. Nor a description change, or a run that leaves the list
with no outcome. `task-runs-resume-turn.jsonl`, which is synthetic, covers pauses, the description
change and a list drop ahead of the outcome.

`task-runs-send-message-resume.facts.json` is the task evidence, lists included, that the Claude
adapter must report for it, in order. The replay sends only the first prompt, as `run-of-turn-1`, so
the turn that resumed the agent counts as one Claude Code began itself. `test/unit/provider/task-fact-delivery.test.ts` delivers it
over a real runner connection.
