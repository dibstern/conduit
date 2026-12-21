---
name: verify-run-execution
description: Model-check durable run execution and Stop in the provider command outbox with TLA+. One outbox row, its command receipt and its evidence.effect_outcome events, raced by two reactor fibers and the removed-project sweep. Use when changing orchestration-side-effect-reactor.ts (markRunning, reclaimableControl, executeControlRow, recordControlOutcome, runLedgerEffect, refuseProjectCommand, endRefusedRow, writeFailure, nextPendingRequests, withDrainSession, drain's sweep or heldStarts), settleOutboxRow / writeOutcomeRow / endedRowOutcome in run-ledger-arm.ts, the outbox's generated status column or lease, the receipt read model in orchestration-read-model.ts, or project-startup.ts's recovery call. Also use when asked whether a Stop or control command can reach the provider twice, end with two outcomes, or leave its receipt disagreeing with its row.
---

# verify-run-execution

`RunExecution.tla` models one non-send row of `provider_command_outbox` inside one daemon (no crash). Each action is one SQL write under the commit permit, or one in-memory step between writes, and cites its symbol in `src/lib/provider/orchestration-side-effect-reactor.ts` (R) or `src/lib/persistence/effect/run-ledger-arm.ts` (A).

The reactor never writes the row's status. A claim (R:markRunning) writes `attempt_count + 1` and the reactor's lease. A reporter appends an `effect_outcome` naming its transmission, and A:writeOutcomeRow folds it in the same write through A:settleOutboxRow, the only writer of `recorded_status` and `settled_transmission`. `status` is a generated column: `running` while `recorded_status` is pending or retryable_failed and `attempt_count > settled_transmission` (migration `0122_outbox_running_derived`). The receipt's status is read from the command's latest row (`COMMAND_RECEIPTS_AS_READ` in `src/lib/provider/orchestration-read-model.ts`).

The model has three row kinds, one config each:

| Kind | Rows | Executor |
|---|---|---|
| `control` | `interrupt_turn`, `end_session`, `native_command` with a `provider_process_id` (every new Stop and control) | R:executeControlRow, R:recordControlOutcome |
| `ledger` | `probe`, `stop_task`, `cancel_request` from run-ledger-arm.ts | R:runLedgerEffect |
| `legacy` | `end_session` / `native_command` with a NULL `provider_process_id` | R:executeRow generic path, R:writeFailure. These never reach the provider. |

## Rules

- **OneDeliveryAtATime**: no two fibers have the command at the provider at once.
- **NoUnaskedRedelivery**: within one daemon life, the provider sees a command again only after a recorded retryable outcome.
- **NoSendAfterEnd**: no claim reaches the provider for a row that already ended. Before 5dwwx.41 TerminalStays caught such a claim; the claim no longer writes status, so it needs its own rule.
- **OneOutcomePerAttempt**: a transmission `(commandId, n)` gets one final `effect_outcome`. A retryable outcome is not final (CONTRACT.md 3.12, docs/plans/2026-10-24-run-ledger-contract).
- **TerminalStays**: a completed, failed or cancelled row is never rewritten.
- **ReceiptAgrees**: the `command_receipts` status a waiter polls (R:durableOutcome) matches the row's derived status.

## Run it

From the repo root, one command (about 30 s):

```bash
pnpm verify:formal verify-run-execution
```

It runs `check.sh`, then lists the covered files below that changed since the sync commit. `bash .agents/skills/verify-run-execution/check.sh` runs the check alone.

`check.sh` runs `sync-guards.mjs` into a temp directory. That reads the eight guards the model relies on from R, A and the read model and writes a `control`, `ledger` and `legacy` config beside a copy of the spec; a guard missing from the code is left out, so the model checks the code as it is. Then it model-checks each rule once per kind, plus teeth rows that drop one guard, and prints `ok` or `MISMATCH` per row against the baseline below. TLC comes from `scripts/tlc.sh` (TLC 1.7.4).

| Exit | Meaning |
|---|---|
| 0 | Every row matched: guards hold, teeth rows break, F4 still reproduces. |
| 1 | A guard or teeth row changed, or `sync-guards.mjs` found a guard gone, `writeFailure` gained a held check (which may be the F4 fix), recovery writes an outbox row again, the claim stops writing its lease and `attempt_count + 1` or writes status again, or the generated `status` predicate changed. Read the counterexample. |
| 2 | A known finding no longer reproduces. It may be fixed: confirm in the code, then update the baseline and findings here. |
| 3 | TLC or node errored or is not installed. |

Read any counterexample with `/statechart` on the spec and the config the row names, using this skill's `view.mjs`; to rebuild those inputs, run `node .agents/skills/verify-run-execution/sync-guards.mjs OUT` with a new directory outside the repo.

## Expected baseline (at the sync commit)

| Config | Result |
|---|---|
| control | All rules hold. 66 distinct states. |
| ledger | All rules hold. |
| legacy | OneOutcomePerAttempt breaks (finding F4). Everything else holds. |

Any other result is a change. The guards found are ClaimStatus, ClaimCas, ReclaimForeignLease, ControlOutcome, LedgerOutcome, RefusalHeld, ArmSettles and ReceiptDerived.

### Known finding

- **F4 (legacy)**: The heldStarts wake claims a legacy `end_session` row without the session lane (attempt 1). The provider effect fails, and R:executeRow reads the project gate as served. The project is removed. The drain's sweep reads the row, takes the lane (it is free), and R:refuseProjectCommand -> R:endRefusedRow appends a permanent `project_inactive` outcome for transmission 1; the arm cancels the row. The first fiber then reaches R:writeFailure, which appends a second permanent outcome for transmission 1 with no held check (the arm writes no row for it). Two final `effect_outcome` events for `(command, 1)`. No provider call is made, so the harm is the duplicated evidence. The gate read and the write have been separate steps since 858d16ccb. Until 52f9478d1 the model reached F4 through the recovery reset instead.

### Fixed findings

- **F1 (ledger)**, fixed by 52f9478d1 (5dwwx.41): project startup's R:prepareRecovery reset a running `cancel_request` to pending while its interrupt call was open, and the next drain sent a second interrupt. Recovery now writes no outbox row, and R:reclaimableControl reclaims only a row held by another reactor's lease. The ledger OneDeliveryAtATime and NoUnaskedRedelivery rows now hold, and the ReclaimForeignLease teeth row shows the lease is what holds them.

## Reading a counterexample

- **A real bug** is a path whose every step is an action this code can take in this order. Check each step against the cited symbol: its WHERE clause, the lane (R:withDrainSession and R:nextPendingRequests's `drainingSessions` filter), and `liveCommands`. Then replay the path in a scratch vitest under `test/unit/provider/` against `makePersistenceEffectLayer(":memory:", ...)`. Block the provider effect or the `projectGate` with a Deferred to hold a fiber between writes, and delete the test afterwards.
- **A modelling error** is a step the code cannot take. Fix the action and cite the code that forbids the step. Examples from building this model: a legacy row never calls the provider, no fiber picks a legacy row while its session lane is held, and the daemon builds one reactor, so every reclaim in one daemon life names this reactor's own lease (`daemon-orchestration-layer.ts`).
- Never weaken a rule to make a run pass. Narrow a rule only when the code or the contract says the case is allowed, and write down why next to the rule.

## Keeping it in sync

- A new guard, write or race on these paths gets an action or a guard name in `AllGuards`, plus a regex in `sync-guards.mjs`.
- `check.sh`'s teeth rows drop one guard from the model and confirm a rule breaks. To check a guard against the code itself, delete it in R or A, rerun `check.sh` (sync-guards drops it, so its guard rows break), then restore the file with `git checkout` on that one file. A deletion that breaks no rule needs a reason. For example, ClaimStatus covers for ClaimCas, so removing ClaimCas alone is caught by nothing (the `gap` row).
- After re-checking the model against R, move the sync commit below to the new HEAD and update the baseline table and `check.sh`'s rows.

## Coverage record

Sync commit: `64731b8cc`

Covered files:

- `src/lib/provider/orchestration-side-effect-reactor.ts` (R)
- `src/lib/persistence/effect/run-ledger-arm.ts` (A)
- `src/lib/provider/orchestration-read-model.ts`
- `src/lib/persistence/effect/migrations.ts` (the generated `status` column, `0122_outbox_running_derived`)
- `src/lib/domain/daemon/Layers/project-startup.ts`

Covered:

- Claim: R:markRunning (writes attempt and lease, never status), R:reclaimableControl's lease check, R:nextPendingRequests, R:withDrainSession, R:drain's head routing and heldStarts.
- Control: R:executeControlRow (`executingControls`, the attempts-exhausted branch), R:recordControlOutcome's held check.
- Ledger: R:runLedgerEffect's held check and outcome.
- Legacy: R:executeRow's failure path, its gate read and refusal, R:writeFailure, and the runProviderEffect tail that rejects NULL-process controls.
- Removed-project sweep: R:drain's sweep, R:refuseProjectCommand and R:endRefusedRow.
- Settlement: A:writeOutcomeRow, A:settleOutboxRow, A:endedRowOutcome, the generated status column.
- Receipt: `COMMAND_RECEIPTS_AS_READ` / `RECEIPT_STATUS_OF_ROW` (orchestration-read-model.ts).
- Recovery: R:prepareProjectRecovery (project-startup.ts) is checked to write no outbox row (`sync-guards.mjs`), so the model has no recovery action.

Not covered:

- `send_turn` delivery, ambiguous delivery and the durable send outbox.
- The Stop fence and acceptance in provider-turn-service.ts / R:acceptedControls.
- The run-ledger decider and its fresh retry rows.
- `resolve_permission` / `resolve_question`.
- Retirement: `cancelControls` in `src/lib/persistence/effect/retire-pending-prompts.ts` settles control rows through A:settleOutboxRow.
- The arm's end_session held / confirm writes, and R:executeRow's pre-claim gate refusal (the same guarded write as the sweep).
- Crash and restart, and reclaim of a row leased by a previous daemon (the foreign-lease path).
- More than one reactor. The daemon builds one, with drains that can overlap.
- Retry backoff timing.

Bounds: MaxAttempts 2 (5 in code), 2 fibers, 1 row.
