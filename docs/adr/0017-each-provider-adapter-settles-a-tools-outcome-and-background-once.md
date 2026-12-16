# ADR-0017: Each provider adapter settles a tool's outcome and background once

- Status: accepted
- Date: 2026-12-16
- Context: design bead conduit-test-819ve.9, epic conduit-test-819ve
  (architecture review 2026-12-09, candidate D)

## Context

Since conduit-test-819ve.3 a tool row's status records only its Tool Outcome,
and the Tool Call End module is its only writer. What reaches that module is
still judged in several places. `tool.completed.outcome` is optional. The
stored-event decoder fills a missing one from `metadata.isError`, else
`succeeded`. So a Claude main-chain error is stored as succeeded (dwxyv), and
Codex reports failure only through `metadata.isError`. A background task's
outcome rides on `metadata.outcome`, mostly on `tool.running`. The projector
splits it out (`splitTaskOutcome`). It also decides that a backgrounded
launch's successful receipt is not an end (`completionOutcome`), even though
Cursor's receipt already says `outcome: succeeded`. At turn end, Claude and
Codex send a resultless `tool.completed` for every open tool, and it is stored
as a fake success.

Background is read from `metadata.backgrounded`, which any metadata merge can
write. RunEnded also skips a row whose `providerTaskId` the Run Ledger lists
live, or cannot list (Unknown). Codex skips its turn-end settle for an open part
with a `providerTaskId` or `childSessionId`. Cursor's `movedToBackground` is
display-only: Cursor learns it only after the shell's completion is sent.

## Decision

1. **`tool.completed` is the tool call's end and carries a closed outcome.** At
   the adapter seam (`ProviderRuntimeEvent`), `outcome` is required and is one
   of `succeeded`, `failed` or `stopped`. The adapter judges it once, from
   `is_error`, an exit code, an item status or a task's terminal status.
   Nothing else carries an outcome: adapters stop sending `metadata.outcome`
   and `metadata.isError`. A background task's outcome, including a Cursor
   child ended by `finishChildren`, arrives as its own `tool.completed`. A
   successful background launch receipt is not an end. The adapter sends it
   as `tool.running`, which gains an optional `result`. Snapshot tool parts
   carry the same closed outcome as `state.outcome`, which is absent while the
   tool runs.
2. **The projector maps and does not judge, by event version.** The mapping
   in `provider-runtime-event-to-domain.ts` stamps `schemaVersion: 3` on every
   tool and snapshot event it writes. It already stamps 2 on `tool.started`.
   For version 3, the projector maps `succeeded`, `failed` and `stopped` to the
   Outcome statuses `completed`, `error` and `stopped`. Below 3 the event was
   stored before this change. For those, the projector keeps today's rule:
   `metadata.isError`, `metadata.outcome`, the backgrounded receipt and the
   resultless guard. That rule moves out of the stored-event decoder, so the
   decoder judges nothing. It stays in the projector because stored events are
   not rewritten. Whether `outcome` is present cannot tell new events from old,
   because Cursor, OpenCode and the Claude subagent path already send it.
3. **Background is one field on the tool row.** The adapter sets
   `background: true` on the first tool event that knows it. That is a Claude
   `is_backgrounded` task or a `run_in_background` Bash, a Codex collab agent
   or a command still running at turn end, or a Cursor `isBackground` task.
   The field is set-only. The message projector stores it in one row column.
   It sets the column from the field or from a stored event's
   `metadata.backgrounded`, whatever the event's version. Adapters stop
   writing that key when they start sending the field, so it is read only
   from older events. A backfill does the same for existing rows. Every reader of "is this row
   background" reads that column: RunEnded, quiet tools, child busy, the
   history adapter and the browser. RunEnded also keeps its Run Ledger input.
   It skips a row whose task the ledger lists live or Unknown. That is task
   liveness, which the Run Ledger owns and Delisted already reads, not a second
   background marker. It also keeps legacy Codex terminals, which carry only a
   `providerTaskId`, open on replay.
4. **No turn-end settle.** Adapters stop sending a resultless `tool.completed`
   at turn end or interrupt. A foreground tool still open ends by RunEnded
   (`ended_by` = `run`, no outcome) or by Lost. The resultless guard serves
   only events below version 3.
5. **Order.** First delete the settle. Next comes the closed outcome, with
   Claude as the tracer, then Codex, Cursor, OpenCode and snapshots. Background
   comes last.

## Rejected

- An optional outcome whose absence means a launch receipt. A missing value
  is judged downstream.
- Telling legacy events apart by whether `outcome` is present. Cursor's
  background receipts already carry `succeeded`, so replay would close them.
- An outcome value `launched`. Background is not an outcome.
- Keeping the `background && succeeded` rule in the projector for new events.
  That is the second judge this decision removes.
- Rewriting stored events to delete the legacy rule. It contradicts ADR-0004
  and the .3 redesign, which keep that normalisation in the projector.
- Keeping `metadata.backgrounded` as the only key. Any metadata merge can write
  it (the Codex subagent path rewrites a part's whole metadata), so it has no
  owner.
- RunEnded reading only the background column. Replay would close legacy Codex
  terminals that the live list keeps open today.
- The Run Ledger's task list as the only background signal. Cursor and OpenCode
  have no list, and Codex collab agents never appear on it.
- Marking Cursor's moved shell as background. The shell's completion is
  already sent when the steer acknowledgement reveals the move. Deferring
  every empty successful shell during a steer adds a buffer, and with no task
  list or outcome left to end the row, it would run until its scope ends.
- Making the settle a `stopped` outcome. The adapter does not know the tool
  stopped, and the Run already records that it was interrupted.

## Consequences

- dwxyv is fixed by construction. The type checker makes every adapter state
  an outcome.
- Every new completion is honest. A turn-end row reads "ended, no outcome",
  never a fake success.
- In a Codex goal, a tool still open at a goal turn's end now stays open
  until the Run ends.
- A Cursor shell moved to the background still ends with its empty
  successful completion, as it does today.
- CONTEXT.md's Tool Outcome and Tool Call entries change as each step lands.
