---
name: verify-session-status
description: Model-check with TLA+ that every view of "is this session busy" agrees with the Run Ledger and settles - the session row's derived activity (session-activity.ts, session-activity-view.ts, session-rows.ts), the retry overlay (session-retries.ts), busySessionIds parent propagation fed by the status poller, dead-run settlement, and the browser's turn().working, which reads the session row alone (turn.svelte.ts, session-subscription.svelte.ts). Use before changing any of those, or when a session spins forever, flickers idle mid-turn, or shows "retrying" after its run ended.
---

# verify-session-status

`SessionStatus.tla` models one parent session S, one subagent child, and two sends, from the press to the browser settling. The truth is the Run Ledger: a run is open from `run.requested` until its terminal event (CONTRACT 8.1). Sessions store no status (5dwwx.38, migration `0124_sessions_drop_status`): every reader derives busy from the ledger's active Run, or a subagent child's own open `provider_runs` record. Every other view is checked against the ledger.

## When it applies

Run it when a change touches any file in the coverage table below, or when you are chasing a stuck spinner, a working-to-idle flicker, or a stale "retrying". A change elsewhere does not need it.

## How to run

```bash
pnpm verify:formal verify-session-status                                 # check.sh, then covered files changed since the sync commit
bash .agents/skills/verify-session-status/check.sh                       # the baseline
bash .agents/skills/verify-session-status/check.sh --breaks              # also every Broken variant below
bash .agents/skills/verify-session-status/check.sh Break=sendGuess       # one ad-hoc run
bash .agents/skills/verify-session-status/check.sh MaxRetries=0 skip=RetryOnlyInRun
```

`check.sh` with no arguments runs one TLC check per row and compares each to this file: the baseline must hold. Exit 0: every row matched. 1: a guard or Break row did not match. 2: a finding row no longer reproduces, so update this file (there are none today). 3: TLC errored or is not installed. TLC 1.7.4 comes from `scripts/tlc.sh`, which says how to install it if it is missing. The baseline takes a few seconds (about 4.7K distinct states).

For an ad-hoc run, any constant in `SessionStatus.cfg` can be overridden as `KEY=VALUE`, and `skip=RULE` drops one rule. It exits 0 when every rule holds and 1 when one breaks, printing the rule and the counterexample's step names.

Read a full counterexample, or draw the state chart, with `/statechart`. `Chart.cfg` is the small bound that fits its chart budget (one send, no child), and `view.mjs` is the plain-words view module for it.

## Rules

1. **ViewMatchesLedger**: once every row is delivered, the browser shows S working exactly when its run is open. A send never shows working on its own: Stop appears when the row reports the run.
2. **RetryOnlyInRun**: "retrying", in the overlay or in the row the browser holds, never outlives the run.
3. **EventuallyIdle** (liveness): the browser's working state and the parent's propagated busy both settle.

The rule StatusMatchesLedger (stored `sessions.status` busy or retry exactly when the run is open) left with the column: 5dwwx.38 (6116dad8f) drops it, and 5dwwx.36/.37 removed the stale sweep, the stranded-child sweep and conduit's own idle status that kept it in line. With them went the `noProjectorGate` break and the `LegacyRetryRows` finding.

## Broken variants

Each must fail. If one passes, the model no longer reaches that code path: fix the model before trusting the baseline.

| Break | Real-code edit it mirrors | Fails |
|---|---|---|
| `sendGuess` | `turn.svelte.ts` `turn().working`: also count a send whose submit is in flight (the deleted send intent) | ViewMatchesLedger |
| `overlayKept` | `session-retries.ts` `observe`: never clear the overlay | RetryOnlyInRun |
| `noRowSignal` | `projectors-effect.ts`: return `sessions: []` from the `run.requested` branch (~L2075-2083) and return `[]` from `makeInputProjector`'s `input.admitted` and `input.sent` branches (~L2709-2740), which commit with it; skip the session stamp for these facts in `run-ledger-arm.ts` (`stampSessionVersions` and its `sessions` touch, ~L1507-1522); and drop `ledger.active` from the hand-over's `shown` in `session-activity.ts` `publish` (~L248-258). All four are needed for opening a Run to re-send no row | ViewMatchesLedger |

## Coverage record

Sync commit: **64731b8cc**. Move it forward only after you have confirmed the model still describes the code at the new commit: re-read each row below and rerun `check.sh --breaks`.

Covered files: `src/lib/frontend/stores/turn.svelte.ts`, `src/lib/frontend/transport/session-subscription.svelte.ts`, `src/lib/domain/project-services/Services/session-inbox.ts`, `src/lib/persistence/effect/projectors-effect.ts`, `src/lib/provider/project-event-sink.ts`, `src/lib/domain/project-services/Services/provider-runtime-ingestion-service.ts`, `src/lib/session/session-retries.ts`, `src/lib/provider/session-run-settlement.ts`, `src/lib/domain/project-services/Services/session-status-poller.ts`, `src/lib/domain/project-services/Layers/status-poller-layer.ts`, `src/lib/domain/daemon/Services/session-rows.ts`, `src/lib/domain/daemon/Services/session-activity.ts`, `src/lib/session/session-activity-view.ts`, `src/lib/session-busy.ts`, `src/lib/persistence/effect/run-ledger-arm.ts`.

| Model action | Real code |
|---|---|
| `YouSend` | `turn.svelte.ts` `send` (working untouched; `predictsHandoff` only picks the optimistic message) |
| `DaemonAccepts`, `DaemonRefuses` | `session-inbox.ts` `decideInbox` Submit (~L281-312), submit `handedOff` (~L1296-1308); the commit re-sends the row via the `run.requested` projection (`projectors-effect.ts` ~L2075-2083) and, independently, `makeInputProjector`'s `input.admitted`/`input.sent` stamp (~L2709-2740, 2821) and the Run Ledger arm's stamp of every folded fact (`run-ledger-arm.ts` ~L1507-1522) |
| `QueueDrains` | `session-inbox.ts` `decideInbox` Drain (~L352-367) |
| `ProviderRetries`, `ProviderProgresses` | retry filtered from persistence in `provider-runtime-ingestion-service.ts` `persistentEvents` (~L694-706; `project-event-sink.ts` writes only through it since 819ve.34); `session-retries.ts` `observe`, called after the commit (~L802) |
| `RunEnds` | `projectors-effect.ts` run terminal branch (~L2428-2440); the Run Ledger arm ends the active Run |
| `ProviderDies`, `ConduitSettlesDeadRuns` | `session-run-settlement.ts` `settleSessionRuns` (one `turn.interrupted`/`turn.error` per open run, no `session.status` since 5dwwx.37), `settleToolChildRuns` |
| `ChildStarts`, `ChildEnds` | the child's own `provider_runs` record under the parent's run; `session-activity.ts` `openRuns` (~L360) reads it as the child's busy |
| `RowArrives` | `session-rows.ts` `makeSessionRows` (`rowStatus`, `overlayFacts` `retrying`), `openRuns` alone says the session's own Run is active; its tasks travel in the root message, unmodelled), `session-subscription.svelte.ts` upsert; `turn.svelte.ts` `turn().working` reads `getSessionPhase`, the row's own Run |
| `YouReconnect` | `session-subscription.svelte.ts` snapshot path |
| `ParentBusy` | `session-busy.ts` `busySessionIds`, fed by `status-poller-layer.ts` `readProjectedStatuses` (~L124: `activityOf(...).foreground`) |

Bounds: 2 sends, 1 provider death, 1 child run, 1 reconnect, 1 retry. Weak fairness on every daemon, conduit and delivery step. The model assumes conduit settlement eventually runs after a provider death, and treats the ledger's in-memory hand-over and its stored `active_run_id` as one value (`activityOf` reads either; the hand-over announces a moved active Run).

## Real bug or modeling error

Replay the counterexample against the code, step by step, through the rows above. It is a real bug only if every step is something the code allows, in that order. If a step does something the code forbids, or skips a guard the code has, the model is wrong: fix the action and cite the line. A counterexample that needs a reconnect, a death or a retry at an exact moment is still real; say how likely it is.

## Updating the model

When you change covered code, change the matching action in the same commit and cite the new line. Add a `Break` value for any new guard and a row for it in `check.sh`, check that it fails, then check that the baseline passes. Keep every model element tied to a file and symbol.

## Not covered

- OpenCode's own monitoring reducer and its done dedupe (`monitoring-reducer.ts`, the second `busySessionIds` caller).
- The Stop path, side threads (the family feed) and background children.
- A draft before its CreateSession returns (`turn.svelte.ts` `creatingDrafts`): it has no row yet. Nor a launch's first input, admitted in the create commit (`session-inbox.ts` `admit`), or the `preparing` fence that holds it until the ready commit.
- A wake Run (`origin: "wake"`, 5dwwx.11): a background task opening a Run with no send. Every view derives from the same ledger Run, so it is the same agreement, unchecked.
- The status poller reads only the ledger hand-over (`activityOf` without `openRuns`), so a child busy only through its `provider_runs` record does not propagate to the parent through `busySessionIds`; the model's `ParentBusy` counts it anyway.
- The status word a row shows for its tasks (`root-tasks.ts` `sessionIndicator`, joined from the root message), which can land before or after the row; `listed-roots.test.ts` checks it.
- Ledger vs `provider_runs` divergence while awaiting a permission or question.
- The 1s activity throttle, several sessions per client, and `canStop` on retained steers.
- A provider that dies and is never settled by conduit (the retry overlay would then stay).
