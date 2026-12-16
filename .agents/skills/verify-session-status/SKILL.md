---
name: verify-session-status
description: Model-check with TLA+ that every view of "is this session busy" agrees with the Run Ledger and settles - sessions.status and its writers, the retry overlay (session-retries.ts), the status poller's stale and stranded-child sweeps, busySessionIds parent propagation, and the browser's turn().working, which reads the session row alone (turn.svelte.ts, session-subscription.svelte.ts). Use before changing any of those, or when a session spins forever, flickers idle mid-turn, or shows "retrying" after its run ended.
---

# verify-session-status

`SessionStatus.tla` models one parent session S, one subagent child, and two sends, from the press to the browser settling. The truth is the Run Ledger: a run is open from `run.requested` until its terminal event (CONTRACT 8.1). Every other view is checked against it.

## When it applies

Run it when a change touches any file in the coverage table below, or when you are chasing a stuck spinner, a working-to-idle flicker, or a stale "retrying". A change elsewhere does not need it.

## How to run

```bash
pnpm verify:formal verify-session-status                                 # check.sh, then covered files changed since the sync commit
bash .agents/skills/verify-session-status/check.sh                       # the baseline and the findings configs
bash .agents/skills/verify-session-status/check.sh --breaks              # also every Broken variant below
bash .agents/skills/verify-session-status/check.sh Break=sendGuess       # one ad-hoc run
bash .agents/skills/verify-session-status/check.sh LegacyRetryRows=TRUE skip=StatusMatchesLedger
```

`check.sh` with no arguments runs one TLC check per row and compares each to this file: the baseline must hold, the findings configs below must fail as recorded, and `LegacyRetryRows=TRUE skip=StatusMatchesLedger` must hold. Exit 0: every row matched. 1: a guard or Break row did not match. 2: a finding no longer reproduces, so update this file. 3: TLC errored or is not installed. TLC 1.7.4 comes from `scripts/tlc.sh`, which says how to install it if it is missing. The baseline takes a few seconds (about 6K distinct states).

For an ad-hoc run, any constant in `SessionStatus.cfg` can be overridden as `KEY=VALUE`, and `skip=RULE` drops one rule. It exits 0 when every rule holds and 1 when one breaks, printing the rule and the counterexample's step names.

Read a full counterexample, or draw the state chart, with `/statechart`. `Chart.cfg` is the small bound that fits its chart budget (one send, no child), and `view.mjs` is the plain-words view module for it.

## Rules

1. **ViewMatchesLedger**: once every row is delivered, the browser shows S working exactly when its run is open. A send never shows working on its own: Stop appears when the row reports the run.
2. **RetryOnlyInRun**: "retrying", in the overlay or in the row the browser holds, never outlives the run.
3. **StatusMatchesLedger**: the stored `sessions.status` of S and of the child is busy or retry exactly when its run is open.
4. **EventuallyIdle** (liveness): the browser's working state and the parent's propagated busy both settle.

## Broken variants

Each must fail. If one passes, the model no longer reaches that code path: fix the model before trusting the baseline.

| Break | Real-code edit it mirrors | Fails |
|---|---|---|
| `sendGuess` | `turn.svelte.ts` `turn().working`: also count a send whose submit is in flight (the deleted send intent) | ViewMatchesLedger |
| `noProjectorGate` | `projectors-effect.ts` session gate (~L432-506): stop skipping reconciliation-loop status while a provider run is open | StatusMatchesLedger |
| `overlayKept` | `session-retries.ts` `observe`: never clear the overlay | RetryOnlyInRun |

## Findings configs

These are known behaviours, not failures of the baseline.

- `LegacyRetryRows=TRUE` starts with a stored `retry` row from an older store. StatusMatchesLedger fails at once, because no migration clears it and the stale sweep only corrects `busy`. Run with `skip=StatusMatchesLedger`: every other rule and EventuallyIdle hold, because no busy view reads the stored row.

## Coverage record

Sync commit: **13b0d1633**. Move it forward only after you have confirmed the model still describes the code at the new commit: re-read each row below and rerun `check.sh --breaks`.

Covered files: `src/lib/frontend/stores/turn.svelte.ts`, `src/lib/frontend/transport/session-subscription.svelte.ts`, `src/lib/domain/project-services/Services/session-inbox.ts`, `src/lib/persistence/effect/projectors-effect.ts`, `src/lib/provider/project-event-sink.ts`, `src/lib/domain/project-services/Services/provider-runtime-ingestion-service.ts`, `src/lib/session/session-retries.ts`, `src/lib/provider/session-run-settlement.ts`, `src/lib/domain/project-services/Services/session-status-poller.ts`, `src/lib/domain/project-services/Layers/status-poller-layer.ts`, `src/lib/domain/daemon/Services/session-rows.ts`, `src/lib/session/session-activity-view.ts`, `src/lib/session-busy.ts`.

| Model action | Real code |
|---|---|
| `YouSend` | `turn.svelte.ts` `send` (working untouched; `predictsHandoff` only picks the optimistic message) |
| `DaemonAccepts`, `DaemonRefuses` | `session-inbox.ts` `decideInbox` Submit (L248-364), submit `handedOff` (~L1151) |
| `QueueDrains` | `session-inbox.ts` `decideInbox` Drain |
| `ProviderRetries`, `ProviderProgresses` | retry filtered from persistence in `project-event-sink.ts` (~L186, ~L299) and `provider-runtime-ingestion-service.ts` (~L759); `session-retries.ts` `observe` |
| `RunEnds` | `projectors-effect.ts` run terminal branch (~L2236-2259) |
| `ProviderDies`, `ConduitSettlesDeadRuns` | `session-run-settlement.ts` `settleSessionRuns`, `settleToolChildRuns` |
| `ChildStarts`, `ChildEnds` | child session runs under the parent's run |
| `StaleSweep` | `session-status-poller.ts` `runReconciliation` stale check; `status-poller-layer.ts` `injectCorrectiveEvent`; projector session gate |
| `StrandedChildSweep` | `session-status-poller.ts` `strandedChildren` |
| `RowArrives` | `session-rows.ts`, `session-activity-view.ts` `deriveSessionActivity`, `session-subscription.svelte.ts` upsert; `turn.svelte.ts` `turn().working` reads `getSessionPhase` |
| `YouReconnect` | `session-subscription.svelte.ts` snapshot path |
| `ParentBusy` | `session-busy.ts` `busySessionIds`, fed by `session-status-poller.ts` `readProjectedStatuses` |

Bounds: 2 sends, 1 provider death, 1 child run, 1 reconnect, 1 retry. Weak fairness on every daemon, conduit and delivery step. The model assumes conduit settlement eventually runs after a provider death.

## Real bug or modeling error

Replay the counterexample against the code, step by step, through the rows above. It is a real bug only if every step is something the code allows, in that order. If a step does something the code forbids, or skips a guard the code has, the model is wrong: fix the action and cite the line. A counterexample that needs a reconnect, a death or a retry at an exact moment is still real; say how likely it is.

## Updating the model

When you change covered code, change the matching action in the same commit and cite the new line. Add a `Break` value for any new guard and a row for it in `check.sh`, check that it fails, then check that the baseline passes. Keep every model element tied to a file and symbol.

## Not covered

- OpenCode's own monitoring reducer and its done dedupe (`monitoring-reducer.ts`, the second `busySessionIds` caller).
- The Stop path, side threads (the family feed) and background children.
- A draft before its CreateSession returns (`turn.svelte.ts` `creatingDrafts`): it has no row yet.
- Ledger vs `provider_runs` divergence while awaiting a permission or question.
- The 1s activity throttle, several sessions per client, and `canStop` on retained steers.
- A provider that dies and is never settled by conduit (the retry overlay would then stay).
