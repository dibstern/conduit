# Amendment 2026-12-18: a permission's timeout is a Run Ledger deadline

Bead `conduit-test-5dwwx.47`, design in `conduit-test-5dwwx.7`. This file wins over CONTRACT.md
3.10 (the bullet saying a permission's timeout is main's and the ledger holds no timeout
deadline) and 3.7 (the list of deadline owners). Everything else in CONTRACT.md and the earlier
amendments stands.

User-visible behaviour:

- A permission left unanswered for `CONDUIT_PERMISSION_TIMEOUT_MS` (5 minutes) is rejected at
  that time, even across a daemon restart. Before, a restart reset its clock, and the sweep ran
  only every 30 s.
- The provider receives the reject answer once, and the card goes away. An answer from the
  browser after that is refused, as before.

## Why

`PermissionTimeoutLive` swept `PendingInteractionService`'s in-memory permissions every 30 s, and
`takeTimedOutPermissions` appended `permission.resolved` and enqueued the reject. That was a second
deadline system beside the ledger alarm, and its clock lived in memory: a restart between the ask
and the deadline started it again.

## The rule

**A permission's timeout is a deadline on its interaction, fired by the ledger alarm.**

1. A permission's request sets `timeout = {at: now + policy.permissionMs, opened}` on its
   interaction. A log decided without `permissionMs` sets null, so it replays as before.
2. The deadline is open while the interaction is unresolved and has no answer delivery. Any
   answer, the user's or the timeout's, closes it, so the first answer still wins.
3. Firing it decides what a control `answer` `reject` decides: a `deliver_answer` send to the
   label's Run, with commandId `permission-timeout:<interaction id>`.
4. The alarm's write, in the transaction that records `alarm_fired`, appends main's
   `permission.resolved` (`decision: reject`, source `permission-timeout`, that commandId) and
   enqueues the answer's provider command outbox row. The card and `pending_approvals` follow the
   event, and the outbox reactor delivers the answer as any other.
5. The arm folds that event as a repeat of the answer it names, so the ledger answers once. For
   OpenCode it folds as `interaction_resolved`, as any OpenCode answer does.
6. An interaction stored before the field existed decodes with `timeout = {at: 0, opened: 0}`: it
   is due at its session's next alarm.

## Single writers

- `Interaction.timeout`: the decider, at the request.
- The timeout's `permission.resolved` event and its outbox row: the run-ledger scheduler's alarm
  write.
- The answer's delivery and its `effect_outcome`: the outbox reactor.

## Contract text this replaces

- 3.10: "A permission's timeout is main's ... The ledger folds it as any answer and holds no timeout
  deadline" becomes D65 above.
- 3.7: the deadline owners gain a permission's timeout.
- Appendix A gains A.25 for this decision.
