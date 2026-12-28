# Task Runs: run ids, a SendMessage resume, pauses and a list drop

A synthetic trace, hand-written, not a live capture (conduit-test-hyx7k.4). Every frame follows the
Claude Agent SDK's own types (`SDKTaskStartedMessage`, `SDKTaskUpdatedMessage`,
`SDKTaskNotificationMessage`, `SDKBackgroundTasksChangedMessage` in
`@anthropic-ai/claude-agent-sdk/sdk.d.ts`) and the envelope of the real
`foreground-agent-backgrounded-turn.jsonl`.

The live capture `task-runs-send-message-resume.jsonl` covers run ids, the SendMessage resume and
the list. This trace stays for what a session driven through the SDK cannot be made to do: pause a
subagent (Claude Code 2.1.337 pauses only a workflow, from its terminal), change a description, and
drop a run from the list before its outcome.

What it covers, by line:

- 1: a foreground subagent opens run `r01`; 6 moves it to the background.
- 2: a `plan` task, which conduit never treats as work: no evidence.
- 3: a shell started inside the subagent (`parent_task_id`).
- 5: an ambient monitor.
- 8: the subagent's description changes; 9 lists the new description.
- 10, 11: the subagent pauses and resumes.
- 12, 13: the shell completes.
- 15, 17: the monitor is killed (`stopped`).
- 18: the list drops the subagent before its outcome (19, 20) arrives.
- 21: SendMessage resumes the subagent: same `task_id`, new `run_id` `r02`, always
  backgrounded, launched by the SendMessage call.
- 23 to 25: the resumed run fails, and leaves the list.

`task-runs-resume-turn.evidence.json` is the Task Run evidence the Claude adapter must
report for it, in order; `task-runs-resume-turn.facts.json` adds the lists.
