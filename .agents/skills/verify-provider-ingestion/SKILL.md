---
name: verify-provider-ingestion
description: Model-check the order in which an OpenCode session's events reach the event store, across SSE drops, reconnects and the REST history repair, with TLA+, and replay the known findings against the real code. Use when changing sse-stream.ts (connected flag, AbortError path, reconnect loop), sse-wiring.ts handleEvent or onConnected, or the ingress's historyRevisions, reconnectGenerations, backfill/applyBackfill/startBackfill, shouldStartBackfill or onReconnect. Also use when asked whether a reconnect can lose or reorder OpenCode events, or whether a stale REST snapshot can overwrite live writes.
---

# verify-provider-ingestion

One OpenCode session on one instance. OpenCode emits events; the SSE stream can drop and reopen; conduit handles each event on a per-session chain, and after a reconnect repairs the gap from OpenCode's REST history. The model (`OpenCodeIngestion.tla`) asks four questions:

| Rule | Plain words |
|---|---|
| `LiveInOrder` | Live events commit in the order OpenCode sent them. |
| `NoLiveWriteLost` | A REST snapshot never erases a live event that already committed. |
| `HealthHonest` | While the stream is backing off, `isConnected()` does not say connected. |
| `GapRecovered` | Once everything settles, the store holds every event, including those sent while the stream was down. |

## Run

```bash
pnpm verify:formal verify-provider-ingestion                      # check.sh, then covered files changed since the sync commit
bash .agents/skills/verify-provider-ingestion/check.sh            # baseline, known findings, replays
bash .agents/skills/verify-provider-ingestion/check.sh --breaks   # also proves each rule can fail
```

Needs `node_modules` (run `pnpm install` in a fresh worktree). TLC 1.7.4 comes from `scripts/tlc.sh`, which says how to install it if it is missing. Exit 0 means: the baseline passes, both known findings fail exactly as recorded, and both replays reproduce them. 1: the baseline or a break row did not match. 2: a known finding no longer reproduces. 3: TLC or a replay harness errored. On anything but 0 the script prints its scratch work dir; each `<name>.cfg` and `<name>.out` there is the TLC config and output of that run.

`check.sh` does not trust the model's switches blindly. Before every run it reads the real code for four guards and sets each switch from what it finds:

| Switch | Anchor in the code |
|---|---|
| `ChainAwaitsPrevious` | `sse-wiring.ts` `wireSSEConsumerEffect` handleEvent: `Effect.andThen(Fiber.await(previous), handle)` |
| `BackfillChecksRevision` | ingress `onSSEEventEffect`: `historyRevisions.set(sessionId, … + 1)` right before `sessionGate`, and `applyBackfill`'s `stale()`: `historyRevision !== (this.historyRevisions.get(sessionId) ?? 0)` |
| `EndClearsConnected` | `sse-stream.ts` `singleConnection`: `// Stream ended` … `if (this.running) { this.connected = false;` |
| `AbortClearsConnected` | `sse-stream.ts` `run().catch`: the `AbortError && !this.staleTeardown` branch sets `this.connected = false` |

A guard that disappears flips its switch, and the baseline then fails with a trace.

Read every TLC result, passing or failing, with the `/statechart` skill: give it `OpenCodeIngestion.tla`, the `.cfg` from the work dir, and `view.mjs` as the view. Use `Chart.cfg` (N = 2, one drop) to redraw the passing chart; larger runs exceed the chart budget and draw only bug paths.

## Real bug or modeling error

A failing baseline means one of two things. Decide which before touching anything:

- **A switch flipped** (the `anchors:` line shows a FALSE that was TRUE). Open the anchor's code. If the guard is really gone, it is a real regression: the trace is the path to the bug. If the code still guards the same thing in a new shape, the anchor is stale: update the regex in `check.sh` and the table above.
- **All switches as recorded, but a rule fails.** Replay the trace against the real code (a scratch script in the style of `replay-*.ts`). If the real code does it too, it is a real bug. If not, the model is wrong: find the action whose code changed and fix the action, not the rule.

Never weaken a rule or shrink a bound to make a run pass. A replay exiting 2 means a known finding no longer reproduces: good news if a fix landed, so update the expectations below.

## Known findings (at the sync commit)

1. **Foreign AbortError leaves `connected` true** (`ForeignAbort` config fails `HealthHonest`, then `GapRecovered`). Path: the stream's iterator throws an `AbortError` that the stale watchdog did not raise; `run().catch` resumes `Effect.void` without clearing `connected`; the loop backs off; the next connection's first frame sees `connected` already true and never notifies `"connected"`; `sse-wiring` never calls `onReconnect`; the synced session is never repaired. `replay-foreign-abort.ts` reproduces it on the real `SSEStream`. The OpenCode SDK swallows its own errors, so reaching it needs a throw from `subscribe()` or the iterator itself; the baseline assumes it does not happen (`ForeignAbort = FALSE`).
2. **The background repair gives up** (`RepairBudget` config, N = 4, fails `GapRecovered`). Path: the settling event falls in the gap; after `onReconnect`, each backfill races a live event for the same session, which bumps `historyRevisions`; `applyBackfill` dies as stale and counts a pending attempt; after `BACKFILL_PENDING_MAX_ATTEMPTS` (3) nothing restarts it, because the terminal recheck needs a settling event that already went missing. `replay-repair-budget.ts` reproduces it on the real ingress and SQLite store. Opening the session (`session-detail-subscription` → `reconcileSession`) repairs it, because `reconcileSession` skips only a session with `history_complete = 1` that this process has synced, and this one is not synced; a viewer already on the page sees the gap until it resubscribes. Since `b326e567d` a snapshot that committed can also count as a stale attempt: a live event that bumps `historyRevisions` between the commit and the history-check write (`BfCheck`) marks it incomplete.

When a fix lands: flip the matching expectation in `check.sh`, flip the replay's exit codes so the fixed behaviour exits 0, and move the finding out of this list.

## When the code changes on purpose

Update the action that stands for the changed code (table below), keep atomic steps atomic in both, rerun `check.sh --breaks`, redraw the chart with `/statechart`, and move the sync commit. For larger drift use `/maintain-formal-verification-skill`.

## Coverage record

Sync commit: `64731b8cc`. No covered file changed between `943eeaa8d` and `64731b8cc` (main). Every action and rule was checked against this commit; `check.sh --breaks` passes there, and a scratch break that dropped the `historyRevision` comparison from `applyBackfill`'s `stale()` was caught (`BackfillChecksRevision=FALSE`, baseline failed `NoLiveWriteLost`) and reverted. Resync from `13b0d1633`: `applyBackfill` now records its history check in a second write after the snapshot commit, so `BfSettle` became `BfApply` + `BfCheck`.

Covered files: `src/lib/provider/opencode/sse-stream.ts`, `src/lib/provider/opencode/sse-wiring.ts`, `src/lib/domain/project-services/Services/opencode-runtime-ingress-service.ts` ("ingress" below), `src/lib/domain/daemon/Layers/opencode-instances-layer.ts`.

| Model action | Code |
|---|---|
| `Emit` | OpenCode server; `opencode-instances-layer.ts` `broadcast` → subscriber `send` (`Queue.offerUnsafe`) |
| `Drop` | `sse-stream.ts` `SSEStream.consumeLoop` `singleConnection`, stream-ended branch |
| `ForeignDrop` | `sse-stream.ts` `run().catch`, `AbortError && !staleTeardown` branch; then the loop's success-result backoff |
| `Reopen` | `sse-stream.ts` first frame: `if (!this.connected) { … notify("connected") }` |
| `DeliverConn` | `sse-wiring.ts` `wireSSEConsumerWithCallbacks` `onConnected` → `opencodeRuntimeIngress.onReconnect` synchronous prefix (generation++, synced/retries/attempts/rechecks cleared) |
| `Sweep` | ingress `onReconnect` per-session step under `sessionGate`: `hasProjectedSession`, `invalidateHistory`, `startBackfill` |
| `DeliverEvent` | `sse-wiring.ts` `wireSSEConsumerEffect` handleEvent: `runFork` chained on `sessionTails` |
| `LiveStart` | ingress `onSSEEventEffect`: `historyRevisions` + 1 before `sessionGate` |
| `LiveApply` | ingress `ingestSessionEvent` under `sessionGate`, then `shouldStartBackfill` / `startBackfill` |
| `BfBegin` | ingress `startBackfill` fork → `backfill`: reads generation, captures `historyRevision` |
| `BfFetch` | ingress `backfill`: `fetchSessionMessages` |
| `BfApply` | ingress `backfill` post-fetch generation check, then under `sessionGate` `applyBackfill`'s `stale()` checks and the snapshot commit; a stale snapshot goes on to `catchCause` (`pendingAttempts`, `deferBackfill`) and the `ensuring` restart branches; a committed one keeps the gate |
| `BfCheck` | `applyBackfill`'s history-check write (`ingestion.ingestBatch` with `session.history_reconciled`, `complete &&= !stale() && …`), still under the gate; then `syncedSessions.add` or `pendingAttempts` + `deferBackfill`, and the `ensuring` restart branches |

Bounds: baseline N = 3 events, 2 drops, `MaxAttempts` = 3 (the real constant); findings use the same, `RepairBudget` N = 4. Abstractions: event k is the k-th change to the session's history; a snapshot fetched at version v rewrites history to exactly 1..v (worst case for staleness); REST fetches succeed; retry delays and the stale watchdog's timing are not modeled; one session, one instance.

Not covered: other sessions and instances sharing a stream; the translator's announcement epochs; `message.part.removed` and fork-copy handling; projector rules for live events on rows with `rest_digest`; `MessagePoller`; the Claude, Codex and Cursor runners. Also not covered: `history_complete` itself (`session.history_reconciled` events, `invalidateHistory` on every busy status, `reconcileSession`'s skip); `BfCheck`'s `lastSequence` comparison, through which any event write for the session that skips `sessionGate` (conduit's own prompt or run events, for example) also marks a committed snapshot incomplete and counts an attempt; `onProcessLost` (`recordLostProcess` after `sessionTails`, under the gate, no history writes); the observed-listener `confirmListener` wrapper around `subscribe()`, whose failures take `run().catch`'s non-abort branch, which clears `connected` like `Drop`.
