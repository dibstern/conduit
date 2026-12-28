---
name: verify-interactions
description: Model-check one permission prompt from a runner-backed Claude session with TLA+, from the ask to the provider's answer, raced by the browser's answer, the Run Ledger's permission timeout, the turn being stopped and a daemon restart. Use when changing PendingInteractionService (beginPermissionRequest, resolvePermissionRequest, cancelSessionInteractions), the Run Ledger's permission timeout (run-ledger-scheduler.ts answerTimedOutPermissions, run-ledger-store.ts ledgerTimedOutPermissions, run-ledger-decider.ts permissionTimeouts), the pending_approvals projector, ProviderRuntimeIngestion's redelivered check, the orchestration engine's resolve_permission admission, ProjectEventSink.requestPermission/resolvePermission, runner-sink-bindings requestPermission/resolvePermission/settle, the runner's cancel-interaction handling, or runner reattach replay. Also use when asked whether two answers can both win, whether a late answer can reach Claude, or whether a prompt survives a daemon restart.
---

# Verify permission prompts

One permission prompt from a Claude session whose provider runs in a runner process. Claude waits on a Deferred in the runner. The daemon records the prompt, shows a card, and holds its own waiter. Four things can settle the prompt: the user's answer (through the orchestration engine), the Run Ledger alarm at the permission timeout (one write that records Deny and queues its delivery), the turn being stopped (the runner withdraws the prompt and the daemon writes its own Deny), and a daemon restart in between. `PermissionAnswer.tla` explores every interleaving of those steps.

## Rules

| Rule | Plain sentence | Harm if broken |
|---|---|---|
| `OneAnswerWins` | Once the card is settled its decision never changes, and an answer the user was told was accepted is the one that stands. | The card and history say Deny after the user was told Allow, or the reverse. |
| `ProviderGetsWinningAnswer` | Claude acts only on the answer that won; a late answer after a timeout or a stop never reaches it. | Claude runs a tool the card says was denied. |
| `NoWaiterLeftHanging` | When the card is settled and nothing is in flight, no daemon waiter, runner waiter or memory entry is left open. | A fiber or Claude turn waits forever; a dead entry lingers in memory. |
| `PromptSurvivesRestart` | At rest, a card is shown exactly while Claude waits, and the daemon then holds a live entry for it. | After a restart a card asks for an answer nobody waits for, or Claude waits with no card. |

## Baseline at the sync commit

`TypeOK`, `ProviderGetsWinningAnswer` and `NoWaiterLeftHanging` hold. Two known findings break; they are not regressions.

**F1, `OneAnswerWins` (11 states).** The daemon's own Deny can overwrite the user's accepted Allow.
1. `runner-sink-bindings.ts` `requestPermission` emits permission-request; Claude waits.
2. The user stops the turn. The runner's `Effect.ensuring` emits cancel-interaction.
3. The daemon runs `ProjectEventSink.requestPermission` (`FiberMap.run`); `permission.asked` commits; `beginPermissionRequest` registers the entry.
4. cancel-interaction: `FiberMap.remove` interrupts the fiber. Its onExit resolves the entry with reject and calls `recordInteraction("permission.resolved", reject)`.
5. `ProviderRuntimeIngestion.ingestBatch` reads `pending_approvals.status` with plain SQL, outside `commitAndSignal.write`: `pending`, so not redelivered.
6. The user clicks Allow. The engine's admission (`status = 'pending'`) passes; `permission.resolved` allow and the outbox row commit; the browser is told accepted.
7. The ingestion write appends the reject. The projector's `UPDATE ... SET status='resolved', decision=...` has no `status = 'pending'` guard, so the card flips to Deny.

Claude never runs the tool (the turn was stopped), so the harm is a contradictory history and a card that changes after the user's answer was accepted. `runner-event-sink.ts` `withdrawInteraction` and `resolve-orphaned-claude-permissions.ts` read the same way outside the write lock. Replayed: **partly**. A scratch projector test showed the second `permission.resolved` overwrites `decision`; the interleaving of steps 5 to 7 was not driven in running code. `Fix = TRUE` sketches a fix (re-check `status = 'pending'` inside the write); with it every safety rule holds. Not implemented.

**F2, `PromptSurvivesRestart` (8 states).** A stopped turn's card can outlive a daemon restart with nothing waiting.
1. Claude asks; the user stops the turn; the runner queues cancel-interaction behind the request.
2. The daemon commits `permission.asked`. The commit's receipt acknowledges the request frame (`runner-connection.ts`).
3. The daemon restarts before it handles the cancel.
4. On reattach, `runner-spool.ts` `attach` resends the unacknowledged cancel. The request is not resent: the spool dropped it from `pendingInteractions` on cancel, and `runner-starter.ts` resends only `hello.pendingOutputs`.
5. cancel-interaction carries no `kind`, so `runner-provider-instance.ts` only runs `FiberMap.remove` on an empty map. Nothing writes a resolution.
6. `resolveOrphanedClaudePermissions` skips the row because the runner process is alive. The card stays, with nothing waiting on it, until someone answers it or its Run Ledger timeout (`CONDUIT_PERMISSION_TIMEOUT_MS`, 5 minutes by default) records Deny. The model treats that timeout as a clock step, not an internal one, so the minutes before it count as at rest.

Replayed: **no** (needs a runner and a daemon restart). Each step was read in the code at the sync commit.

## Does my change touch this?

Yes if the diff touches a symbol in the coverage record, or changes: what reads `pending_approvals.status` and whether it does so inside the write; the projector's resolve UPDATE; what the engine's admission checks; when the Run Ledger alarm answers a permission (its `status = 'pending'` read, the deadline that any answer closes, the one write that records Deny and enqueues it); how ProjectEventSink settles its waiter; what the runner emits on cancel or release; what reattach resends.

## Run

```bash
pnpm verify:formal verify-interactions
```

It runs `check.sh`, then lists the covered files that changed since the sync commit. `bash .agents/skills/verify-interactions/check.sh` runs the check alone. TLC 1.7.4 comes from `scripts/tlc.sh`, which says how to install it if it is missing. It takes a few seconds and does three things:
1. **Anchors.** Greps each guard the model relies on. `ANCHOR GONE [name]` means the code moved or a guard was dropped. Read the diff there, then run `check.sh break name` to see what the dropped guard allows (names: `admission`, `timeout-pending`, `ingest-redelivered`, `delete-only`). For `timeout-one-write`, `runner-late-answer` or `finding-F1`, read the change and update the model by hand.
2. **Gate.** With `Fix = TRUE`, the three safety rules must hold (478 states).
3. **Known findings.** F1 and F2 must still break, with the paths above.

Exit 0 is the baseline. 1: an anchor is gone or the gate broke. 2: a known finding no longer breaks, so update this file. 3: TLC errored or is not installed.

Then read the model with the pstack `/statechart` skill, on copies in a scratch folder outside the repo: `PermissionAnswer.tla` with `PermissionAnswer.cfg` and the view `view.mjs`. That run reaches 480 states and draws the whole chart (15 states, 22 arrows). Expect exactly F1 and F2 above. Read every TLC result through it, including a `Fix = TRUE` or `Break` run.

## Real bug or modeling error

- The model breaks a rule. Map each step of the path to its code through the action comments. If a step that the model splits is atomic in the code (one write transaction, one `Ref.modify`), or a guard the code has is missing from the action, the model is wrong: fix the action.
- An anchor is gone but `check.sh break` holds every rule. The guard may be redundant in this topology. Check the code before deleting the anchor.
- Both the path and the code agree: a real bug. Report the numbered path in code terms, as above, and try to replay it with a test.

## Update when the change is intended

1. Edit the action that stands for the changed code. Keep one model step per code step that other fibers can interleave with: a plain SQL read, a write transaction, a `Ref.modify`, a `Deferred` completion, one runner frame.
2. Never weaken a rule to make a run pass. If a fix closes F1, fold `Fix` into `ExitCommits`, set the baseline to all safety rules holding, and drop F1 from `check.sh`. Same for F2.
3. Update the anchors in `check.sh` to the new guard text.
4. Rerun `check.sh` and `/statechart`. Move the sync commit forward only after confirming that the model matches the code at the new commit.

## Coverage record

Sync commit: `64731b8cc` (model and anchors confirmed against this commit). The resync from `943eeaa8d` read 629437eb6 (the projector's `UNPROJECTED` map swaps launch events for Session Workspace events; `makeApprovalProjector` is unchanged) and 169c4378c (runner upgrades wait for `startUpgrades` instead of Retirement's `inRecovery` hold; `RunnerProviderInstance.startUpgradesEffect` added). Neither changes the cancel-interaction handling, the spool's `pendingInteractions`, the `hello.pendingOutputs` resend or the reattach order, so the model is unchanged. The resync before it, from `298f0e7f3`, read 5dwwx.48 (PendingInteractionService cut to answer resolvers) and also found no model change.

At `64731b8cc`, appending `AND status = 'pending'` to the `permission.resolved` UPDATE kept the old F1 anchor (a substring of the line) and the check exited 0 on a stale description. `check.sh` now also fails with `ANCHOR GONE [finding-F1]` when that UPDATE checks `status = 'pending'`; with the same break it exited 1, and after the revert 0.

Proven on a scratch break: removing `AND status = 'pending'` from the engine's resolve admission made the check exit 1 with `ANCHOR GONE [admission]`, and `break admission` broke `OneAnswerWins` (6 states: the timeout denies, then the user's Allow is admitted) and `ProviderGetsWinningAnswer` (7 states: Claude gets Allow after Deny won). After the revert the check exited 0. At `943eeaa8d`, deleting `Deferred.succeed(handle.waiter, response)` from `resolvePermissionRequest` (leaving the entry deleted and the waiter open) made the check exit 1 with `ANCHOR GONE [delete-only]`; after the revert it exited 0. In the model alone, `timeout-pending` breaks `OneAnswerWins` and `ProviderGetsWinningAnswer` (6 and 7 states: the user's Allow is admitted, then the alarm denies), `ingest-redelivered` breaks `OneAnswerWins`, and `delete-only` breaks `NoWaiterLeftHanging` (the daemon's waiter is never completed; only the runner's later cancel frees the fiber).

`timeout-pending` stands for two guards in the code, either of which keeps the alarm off a prompt the user already answered: `ledgerTimedOutPermissions` reads `status = 'pending'` inside the alarm's write, and `permissionTimeouts` drops a deadline once its interaction is resolved or delivered. Replayed: **partly**. Dropping `interaction.resolved ||` from `permissionTimeouts` fails `RL-064` in `test/unit/persistence/run-ledger.test.ts`. Dropping the SQL `status = 'pending'` fails no unit test; read from the code, on its own it would only let a later alarm in the same session record a second Deny, since `timedOutPermissionIds` keeps every prompt the ledger ever timed out. The interleaving with the user's Allow was not driven in running code.

Covered files (the table's paths are under `src/lib/`):
`src/lib/provider/runner/runner-sink-bindings.ts`, `src/lib/provider/runner/runner-provider-instance.ts`, `src/lib/provider/project-event-sink.ts`, `src/lib/domain/project-services/Services/provider-runtime-ingestion-service.ts`, `src/lib/persistence/effect/projectors-effect.ts`, `src/lib/handlers/permissions.ts`, `src/lib/provider/orchestration-engine.ts`, `src/lib/domain/persistence/Services/run-ledger-scheduler.ts`, `src/lib/persistence/effect/run-ledger-store.ts`, `src/lib/provider/run-ledger/run-ledger-decider.ts`, `src/lib/domain/project-services/Services/pending-interaction-service.ts`, `src/lib/provider/runner/runner-spool.ts`, `src/lib/provider/runner/runner-starter.ts`, `src/lib/provider/runner/runner-connection.ts`, `src/lib/provider/runner/runner-event-sink.ts`, `src/lib/domain/project-services/Services/resolve-orphaned-claude-permissions.ts`, `src/lib/provider/orchestration-command-commit.ts`.

| Model element | Code |
|---|---|
| `RunnerAsks`, `RunnerReleases` | `provider/runner/runner-sink-bindings.ts` `requestPermission` (Deferred, `permissions.set`, emit, await; `ensuring` deletes and emits cancel-interaction) |
| `OutboxDelivers` | control outbox → `runner-sink-bindings.ts` `resolvePermission` (`binding.permissions.has`, else false) |
| `ProviderAborts` | Claude's abort of the turn |
| `DaemonStartsAsk`, `DaemonGetsCancel` | `provider/runner/runner-provider-instance.ts` "permission-request" (`FiberMap.run`) and "cancel-interaction" (`FiberMap.remove`, `withdrawInteraction` only with `kind`) |
| `AskCommits`, `AskRegisters` | `provider/project-event-sink.ts` `requestPermission` → `recordInteraction` → ingestion commit → `onPrompt` → `PendingInteractionService.beginPermissionRequest` (registers a `handles` entry: kind, sessionId, waiter) |
| `DaemonGetsResolve` | `ProjectEventSink.resolvePermission` → `domain/project-services/Services/pending-interaction-service.ts` `resolvePermissionRequest` (`take`, then `Deferred.succeed`) |
| `DaemonFiberWakes`, `ExitReads`, `ExitCommits` | `requestPermission` onExit → `recordInteraction("permission.resolved")` → `domain/project-services/Services/provider-runtime-ingestion-service.ts` `ingestBatch` (plain read, then `commitAndSignal.write`); `persistence/effect/projectors-effect.ts` `makeApprovalProjector` |
| `BrowserAnswers` | `handlers/permissions.ts` `handlePermissionResponse` (needs the `pending_approvals` row; returns early when it reads `resolved`) → `provider/orchestration-engine.ts` resolve_permission admission → `provider/orchestration-command-commit.ts` |
| `AlarmAnswers` | `domain/persistence/Services/run-ledger-scheduler.ts` alarm `commit.write` → `answerTimedOutPermissions`: `persistence/effect/run-ledger-store.ts` `ledgerTimedOutPermissions` (`status = 'pending'`, read in the write), `permission.resolved` reject (`source: permission-timeout`), `enqueueCommittedControlAnswers`; deadline from `provider/run-ledger/run-ledger-decider.ts` `permissionTimeouts`. It reads no daemon memory; the delivered answer settles both waiters through `OutboxDelivers` and `DaemonGetsResolve`. |
| `DaemonRestarts` | memory loss; `runner-spool.ts` `attach`/`pendingInteractions`, `runner-starter.ts` `hello.pendingOutputs`, `runner-connection.ts` acknowledgement |

## Not covered

- Questions (`resolveQuestionRequest`, `readPendingQuestions`, `completeRecoveredQuestion`, async questions), the frontend answering store and `QuestionCard`, and conduit approvals (checked by reading only).
- OpenCode (`permission.replied`; since 5dwwx.48 it touches no daemon entry), Codex, and non-runner Claude.
- `withdrawInteraction` and `resolveOrphanedClaudePermissions` as racing actors; they share F1's unlocked read.
- `cancelSessionInteractions` (retired prompts, turn dispatch, runner recovery), which fails the daemon's waiter so the fiber's onExit records Deny and sends interaction-failed to the runner (`runner-sink-bindings.ts` `settle`). The model has no failed waiter since the timeout stopped failing it.
- More than one prompt, more than one restart, the Always scope and permission rule persistence.
- A second delivery of the same outbox row (an expired executor lease, 5dwwx.41). The model delivers once; a repeat reaches `binding.permissions.has` and, read from the code, carries the same decision.
- `handlePermissionResponse` returning without an error when it reads the row `resolved` before dispatch (unchanged since `298f0e7f3`): the model counts that as refused; what the browser shows for that silent return is not modeled.
- How often F1's and F2's windows open in practice.
