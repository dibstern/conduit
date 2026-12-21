---
name: verify-persistence-history
description: "Model-check that a head move with files (rewind, undo, edit-and-resend or branch with files) leaves folders, Restore Receipts and the head-move journal consistent across typed failures, browser disconnects and daemon crashes at every step. A TLA+ model of writeRestore, rollBack, recoverRestores, commitHeadMove and the startup roll-forward, plus a replay against the real FolderTimeline. Use when a change touches folder-timeline-layer.ts restore/rollBack/recoverRestores/undoReceipt/putBack, session-rewind.ts commitHeadMove/planHeadMove, head-move-files.ts restoreFiles, session-command.ts startHeadMove/admitSessionCommand/danglingHeadMoves, the recoverRestores call in daemon-orchestration-layer.ts, or commit-and-signal.ts write, or when asked whether a restore or rewind is crash-safe."
---

# Verify persistence history: head moves with files

## The promise

A head move with files is applied whole or not at all. When it is journalled (`head.move_started`), every folder holds the move's target and keeps a Restore Receipt for undo. When it is not, the folders end as the move found them and no receipt is left.

Harm when broken: the user's working files silently change under a Head that says otherwise. A restart can put back files a landed move replaced, or undo can restore a half-written folder.

## Coverage record

Sync commit: `64731b8cc`. At that commit, the model below describes the code. Move it forward only after you have confirmed that every row still matches the code at the new commit.

| Model (HeadMoveFiles.tla) | Code |
|---|---|
| `YouCommitTheMove` | `session-rewind.ts` `commitHeadMove` (re-plan, `admitOrRefuse`), `folder-timeline-layer.ts` `restore` (locks, guard), `checkRestore` |
| `MoveFor` | `session-rewind.ts` `planHeadMove` (move id hashes `folder-timeline-layer.ts` `plan` key) |
| `KeepReceipt` | `folder-timeline-layer.ts` `writeRestore` -> `keep` (one `update-ref`) |
| `DeleteF1`, `WriteF2` | `writeRestore` -> `remove(deletes)`, then `checkout(updates)` |
| `Journal` | `writeRestore` `return yield* journal` = `session-command.ts` `startHeadMove` -> `persistEvent` -> `commit-and-signal.ts` `write` (uninterruptible transaction) |
| `Land` | `commitHeadMove` -> `inbox.landHeadMove` -> `finishHeadMove` |
| `StepFails`, `RollBackFolder`, `RollBackDropReceipt`, `RollBackDone` | `writeRestore` `Effect.tapError(() => rollBack(...))`, `rollBack` (`putBack`, `update-ref -d`) |
| `TheBrowserDisconnects` | `src/lib/server/ws-rpc-handler.ts` `runRpcWebSocketConnection` scope closes; RpcServer interrupts the `CommitHeadMove` fiber (`src/lib/server/ws-rpc/sessions.ts`); `tapError` does not run on interruption |
| `TheDaemonDies`, `TheDaemonStarts` | process death; `daemon-orchestration-layer.ts` `DaemonOrchestrationLive` build runs `recoverRestores` before `start` forks the outbox drain and Background |
| `Owed`, `RecoverFolder`, `RecoverDropReceipt` | `folder-timeline-layer.ts` `recoverRestores` -> `recoverStoreRestores` (`journalled` = a `head.move_started` row) -> `undoReceipt` (`putBack`, `update-ref -d`) |
| `RollForward` | `session-inbox.ts` startup: `danglingHeadMoves` -> `landHeld` |
| `UndoReturnsToPreMoveFiles` | `head-move-files.ts` `undoTargets` restores `receipt.before` |
| `NoStuckHeadMove` | `session-command.ts` `admitSessionCommand` / `session-inbox.ts` `headMoving` hold sends |

Covered files:

- `src/lib/domain/daemon/Layers/folder-timeline-layer.ts`
- `src/lib/domain/project-services/Services/session-rewind.ts`
- `src/lib/domain/project-services/Services/head-move-files.ts`
- `src/lib/domain/project-services/Services/session-command.ts`
- `src/lib/domain/project-services/Services/session-inbox.ts`
- `src/lib/domain/daemon/Layers/daemon-orchestration-layer.ts`
- `src/lib/persistence/effect/commit-and-signal.ts`
- `src/lib/server/ws-rpc-handler.ts`
- `src/lib/server/ws-rpc/sessions.ts`

`anchors.mjs` checks the code shapes this table relies on (step order in `writeRestore`, `tapError` rollback, the journal check in recovery, the startup roll-forward in `session-inbox.ts`, and others).

## Does a change touch this?

It does when the diff changes a symbol in the table, the `CONDUIT_TEST_RESTORE_PAUSE_AT` steps, or how an RPC fiber is interrupted. Also run the check when a covered file changed since the sync commit in a way you have not yet reviewed; `pnpm verify:formal verify-persistence-history` lists those files.

## Run the check

From the repo root:

```bash
pnpm verify:formal verify-persistence-history   # check.sh, then the covered files changed since the sync commit
bash .agents/skills/verify-persistence-history/check.sh   # the check alone
```

It takes about 40 s and needs `pnpm install` (for the replay) and TLC (`scripts/tlc.sh` names the pinned version and how to install it). It runs, and compares with the tables below:

1. `anchors.mjs`: the code shapes the model's actions stand for. A `DRIFT` line names the code and the action it backs. Re-read that code and update `HeadMoveFiles.tla` so the action does what the code now does, before you trust any result.
2. TLC on each rule separately, so one violation cannot hide another: both configs, then every `Break` below.
3. `replay-interrupt-retry.test.ts`, copied into `test/unit/` for the run and removed after. It must fail on its `RecoveredFilesMatchHead` assertion (finding 2).

Each line reads `ok` or `MISMATCH`. Exit codes:

| Exit | Meaning |
|---|---|
| 0 | Every row matched: the guards hold and the four findings still reproduce. |
| 1 | An anchor, a guard or a `Break` row broke: the code moved under the model, or a change broke a rule. |
| 2 | A finding no longer reproduces. If a fix landed, move that row to `PASS` and update "Findings at the sync commit". |
| 3 | TLC, node or the replay harness errored, or TLC is not installed. The output's tail says which. |

To read a counterexample, or to draw the chart of a passing config, run the config through `/statechart` with `view.mjs` as the view.

Expected at the sync commit:

| Config | What it explores | Expected |
|---|---|---|
| `HeadMoveFiles.cfg` | typed failures and daemon deaths at every step, up to 3 commits and 2 crashes (304 states) | every rule holds |
| `Interrupt.cfg` | the same, plus the browser disconnecting mid-commit, up to 2 commits and 1 crash (535 states, bug paths only) | `SettledFilesMatchHead`, `NoStuckHeadMove`, `UndoReturnsToPreMoveFiles`, `RecoveredFilesMatchHead` break, and these are the findings below. `JournalledMoveKeepsReceipts` and `NoStrandedReceiptAfterStartup` hold. |

Any other outcome is news: a rule that newly breaks, or a finding that no longer breaks.

`check.sh` also confirms that the check can still fail, by setting `Break` on `HeadMoveFiles.cfg`. Each value mirrors a real code break:

| `Break` | Code break it mirrors | Rules that break |
|---|---|---|
| `recoverAll` | `recoverStoreRestores` ignores `journalled` | JournalledMoveKeepsReceipts, RecoveredFilesMatchHead, SettledFilesMatchHead |
| `noRecovery` | startup skips `recoverRestores` | NoStrandedReceiptAfterStartup, RecoveredFilesMatchHead, SettledFilesMatchHead, UndoReturnsToPreMoveFiles |
| `journalFirst` | `writeRestore` journals before deletes and writes | JournalledMoveKeepsReceipts, SettledFilesMatchHead, NoStuckHeadMove, RecoveredFilesMatchHead |
| `noRollBack` | `writeRestore` without `tapError(rollBack)` | SettledFilesMatchHead, UndoReturnsToPreMoveFiles, RecoveredFilesMatchHead |

## The rules

- `RecoveredFilesMatchHead`: after startup recovery, the folders hold the Head's files.
- `SettledFilesMatchHead`: whenever the daemon is up and no head move is running, the folders hold the Head's files.
- `JournalledMoveKeepsReceipts`: a journalled move keeps a receipt for every folder, so it can be undone.
- `UndoReturnsToPreMoveFiles`: undoing a journalled move returns its folders to the files from before the move.
- `NoStrandedReceiptAfterStartup`: after startup, no receipt is left for a move the journal never started.
- `NoStuckHeadMove`: whenever no head move is running, every started move has landed, so sends are not held and commands are not refused with `head_move_in_progress`.

## Real bug or modeling error

Replay the `report.md` path against the code, one step per action, using the table. `replay-interrupt-retry.test.ts` is a worked replay at the `FolderTimeline` seam, and `check.sh` runs it. To replay another path, copy it to `test/unit/` under a new name, run `NODE_ENV=test pnpm exec vitest run --project unit test/unit/<name>.test.ts`, and delete the copy. `CONDUIT_TEST_RESTORE_PAUSE_AT` (receipt, deleted, written) holds a restore at a step, and `Fiber.interrupt` stops it there. For journal-to-land windows, `CONDUIT_TEST_HEAD_MOVE_DELAY_MS` with the process harness in `test/integration/daemon/head-moves.test.ts` holds the move after its journal. If a path does not replay, treat the model as wrong until you can show otherwise. Fix the model and keep the rule as it is.

When a change is intended (a fix, a new step), update the matching action and its code comment in `HeadMoveFiles.tla`. Update the coverage table, `anchors.mjs`, the expected outcomes and the matching rows in `check.sh`. Then rerun `check.sh`. Never weaken a rule to make it pass.

## Findings at the sync commit

All four come from one cause: the browser disconnecting interrupts `CommitHeadMove`, and `Effect.tapError` skips interruption, so `rollBack` never runs. Startup recovery is the only cleanup.

1. **Half-moved folder while the daemon runs** (`SettledFilesMatchHead`). Path: commit m1, keep both receipts, run the deletes, then the browser disconnects. The folder stays half moved with a receipt and no journal until the next restart, and a new run can start on it (`folder-timeline-restore.test.ts` "makes a run's start wait for an apply in its folder" asserts this state). Replayed: yes.
2. **A restart reverts a landed move's files** (`RecoveredFilesMatchHead`). Path: m1 is interrupted after its deletes. The user commits again, and `planHeadMove` gives a new id m2 because the plan key changed. m2 journals and lands, and the files reach the target. The daemon restarts, and `recoverStoreRestores` finds m1's receipt unjournalled. `undoReceipt` moves every path still at the target back to m1's "before". The Head says m2 moved, but the folder holds the pre-move files and m2's receipt remains. Replayed: yes, with `replay-interrupt-retry.test.ts`.
3. **Undo restores a half-moved folder** (`UndoReturnsToPreMoveFiles`). In the same path, m2's receipt `before` is the half-moved folder, so undoing m2 brings the half state back. This follows from the replayed receipt and has not been replayed through undo.
4. **Sends held until restart** (`NoStuckHeadMove`). Path: the journal commits (uninterruptible), then the browser disconnects before `inbox.landHeadMove`. `head.move_started` has no `head.moved`, so the inbox holds every send and `admitSessionCommand` refuses other commands with `head_move_in_progress`, until a restart rolls the move forward. Replayed: yes, with the process harness, a 3 s `CONDUIT_TEST_HEAD_MOVE_DELAY_MS`, and `browser.close()` after the start. 8 s later there is still no `head.moved` and a send from a second browser never reaches the SDK. The same run without the disconnect lands. A typed failure of `landHeadMove` has the same effect.

## Bounds and assumptions

- There are two folders. F1's planned change is one delete and F2's is one write, and each path is "before" or "target". `remove` and `checkout` of one path count as one step. Real `checkout-index` writes file by file.
- Every move has the same target. The model does not cover undo moves or chains of moves. `MoveFor` gives every non-original plan the same id m2, which is exact up to 2 commits; `Interrupt.cfg` keeps that bound.
- One daemon owns the store at a time: the server lease (`daemon-foreground.ts` `serverLease`) excludes concurrent owners, and under a Keeper a new generation takes over only after the old one exits (ADR-0020). The model has no overlapping generations.
- No external writer touches the folders. The gap between `classify` and the write is not covered.
- A second `CommitHeadMove` with a journalled move's id skips the re-plan and lands it (`commitHeadMove` `if (journalled)`). The model lets the user commit only while nothing is started, so it does not cover this way out of finding 4.
- `own`, `rollBack` and `undoReceipt` errors are logged and skipped, which leaves a receipt. The model does not cover them.
- The `journalled` query maps a SQL error to `true`, which would keep an unjournalled move's files. The model does not cover it.
- Not covered: projection recovery and replay equality, `commit-and-signal.ts` beyond the atomicity of the journal write, retention, eviction, import, `materialize` and fork worktrees (`recoverHeld`), and native transcript realignment.

To bring this skill back in line after changes that skipped this check, use `/maintain-formal-verification-skill`.
