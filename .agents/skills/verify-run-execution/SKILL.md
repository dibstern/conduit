---
name: verify-run-execution
description: Model-check durable run execution and Stop in the provider command outbox with TLA+. One outbox row, its command receipt and its evidence.effect_outcome events, raced by two reactor fibers, the removed-project sweep and a project's startup recovery. Use when changing orchestration-side-effect-reactor.ts (markRunning, executeControlRow, recordControlOutcome, runLedgerEffect, prepareRecovery / prepareProjectRecovery, refuseProjectCommand, writeFailure, nextPendingRequests, withDrainSession, drain's sweep or heldStarts), the outbox or command_receipts statuses, endedRowOutcome in run-ledger-arm.ts, or project-startup.ts's recovery call. Also use when asked whether a Stop or control command can reach the provider twice, end with two outcomes, or leave its receipt disagreeing with its row.
---

# verify-run-execution

`RunExecution.tla` models one non-send row of `provider_command_outbox` inside one daemon (no crash). Each action is one SQL write under the commit permit, or one in-memory step between writes, and cites its symbol in `src/lib/provider/orchestration-side-effect-reactor.ts` (R).

The model has three row kinds, one config each:

| Kind | Rows | Executor |
|---|---|---|
| `control` | `interrupt_turn`, `end_session`, `native_command` with a `provider_process_id` (every new Stop and control) | R:executeControlRow, R:recordControlOutcome |
| `ledger` | `probe`, `stop_task`, `cancel_request` from run-ledger-arm.ts | R:runLedgerEffect |
| `legacy` | `end_session` / `native_command` with a NULL `provider_process_id` | R:executeRow generic path, R:writeFailure. These never reach the provider. |

## Rules

- **OneDeliveryAtATime**: no two fibers have the command at the provider at once.
- **NoUnaskedRedelivery**: within one daemon life, the provider sees a command again only after a recorded retryable outcome.
- **OneOutcomePerAttempt**: a transmission `(commandId, n)` gets one final `effect_outcome`. A retryable outcome is not final (CONTRACT.md 3.12, docs/plans/2026-10-24-run-ledger-contract).
- **TerminalStays**: a completed, failed or cancelled row is never rewritten.
- **ReceiptAgrees**: the `command_receipts` status a waiter polls (R:durableOutcome) matches the row.

## Run it

From the repo root, one command (about 20 s):

```bash
pnpm verify:formal verify-run-execution
```

It runs `check.sh`, then lists the covered files below that changed since the sync commit. `bash .agents/skills/verify-run-execution/check.sh` runs the check alone.

`check.sh` runs `sync-guards.mjs` into a temp directory. That reads the six guards the model relies on from R and writes a `control`, `ledger` and `legacy` config beside a copy of the spec; a guard missing from the code is left out, so the model checks the code as it is. Then it model-checks each rule once per kind, plus teeth rows that drop one guard, and prints `ok` or `MISMATCH` per row against the baseline below. TLC comes from `scripts/tlc.sh` (TLC 1.7.4).

| Exit | Meaning |
|---|---|
| 0 | Every row matched: guards hold, teeth rows break, F1 and F4 still reproduce. |
| 1 | A guard or teeth row changed, or `sync-guards.mjs` found a guard gone from R (or `writeFailure` gained one, which may be the F4 fix). Read the counterexample. |
| 2 | A known finding no longer reproduces. It may be fixed: confirm in the code, then update the baseline and findings here. |
| 3 | TLC or node errored or is not installed. |

Read any counterexample with `/statechart` on the spec and the config the row names, using this skill's `view.mjs`; to rebuild those inputs, run `node .agents/skills/verify-run-execution/sync-guards.mjs OUT` with a new directory outside the repo.

## Expected baseline (at the sync commit)

| Config | Result |
|---|---|
| control | All rules hold. 132 states. |
| ledger | OneDeliveryAtATime and NoUnaskedRedelivery break (finding F1). Everything else holds. |
| legacy | OneOutcomePerAttempt breaks (finding F4). Everything else holds. |

Any other result is a change. The guards found are ClaimStatus, ClaimCas, ControlOutcome, LedgerOutcome, RecoverySkipsRun and SweepReceipt.

### Known findings, both replayed against the real code

- **F1 (ledger)**: A drain claims a `cancel_request` row and its interrupt call is open. Project startup runs R:prepareProjectRecovery, and R:prepareRecovery resets the running row to pending, because `executingControls` holds only control rows. The next drain claims it again. The provider gets a second interrupt while the first is still open. That is a session-wide interrupt, so it can hit a newer turn.
- **F4 (legacy)**: The heldStarts wake claims a legacy `end_session` row without the session lane, so the claim sets attempt 1. Recovery resets the row. The next drain claims it in the lane (attempt 2) and R:writeFailure ends it. The first claim then reaches its own R:writeFailure, which matches only `request_sequence`/`project_key`. That gives two permanent `effect_outcome` events for `(command, 2)` and none for 1. No provider call is made, so the harm is the duplicated evidence.

## Reading a counterexample

- **A real bug** is a path whose every step is an action this code can take in this order. Check each step against the cited symbol: its WHERE clause, the lane (R:withDrainSession and R:nextPendingRequests's `drainingSessions` filter), and `liveCommands`. Then replay the path in a scratch vitest under `test/unit/provider/` against `makePersistenceEffectLayer(":memory:", ...)`. Block the provider effect or the `projectGate` with a Deferred to hold a fiber between writes, and delete the test afterwards.
- **A modelling error** is a step the code cannot take. Fix the action and cite the code that forbids the step. Examples from building this model: a legacy row never calls the provider, and no fiber picks a legacy row while its session lane is held.
- Never weaken a rule to make a run pass. Narrow a rule only when the code or the contract says the case is allowed, and write down why next to the rule.

## Keeping it in sync

- A new guard, write or race on these paths gets an action or a guard name in `AllGuards`, plus a regex in `sync-guards.mjs`.
- `check.sh`'s teeth rows drop one guard from the model and confirm a rule breaks. To check a guard against the code itself, delete it in R, rerun `check.sh` (sync-guards drops it, so its guard rows break), then restore R with `git checkout` on that one file. A deletion that breaks no rule needs a reason. For example, ClaimStatus covers for ClaimCas, so removing ClaimCas alone is caught by nothing (the `gap` row).
- After re-checking the model against R, move the sync commit below to the new HEAD and update the baseline table and `check.sh`'s rows.

## Coverage record

Sync commit: `13b0d1633`

Covered files:

- `src/lib/provider/orchestration-side-effect-reactor.ts` (R)
- `src/lib/persistence/effect/run-ledger-arm.ts`
- `src/lib/domain/daemon/Layers/project-startup.ts`

Covered:

- Claim: R:markRunning, R:nextPendingRequests, R:withDrainSession, R:drain's head routing and heldStarts.
- Control: R:executeControlRow (`executingControls`, the attempts-exhausted branch), R:recordControlOutcome.
- Ledger: R:runLedgerEffect's single guarded outcome write.
- Legacy: R:executeRow's failure path, the gate recheck that refuses a stale row, R:writeFailure, and the runProviderEffect tail that rejects NULL-process controls.
- Recovery: R:prepareProjectRecovery and R:prepareRecovery (project-startup.ts).
- Removed-project sweep: R:drain's sweep and R:refuseProjectCommand.
- Outcomes: endedRowOutcome (run-ledger-arm.ts).

Not covered:

- `send_turn` delivery, ambiguous delivery and the durable send outbox.
- The Stop fence and acceptance in provider-turn-service.ts / R:acceptedControls.
- The run-ledger decider and its fresh retry rows.
- `resolve_permission` / `resolve_question`.
- Crash and restart (daemon-wide recovery).
- More than one reactor. The daemon builds one, with drains that can overlap.
- Retry backoff timing.

Bounds: MaxAttempts 2 (5 in code), 2 fibers, 1 row.
