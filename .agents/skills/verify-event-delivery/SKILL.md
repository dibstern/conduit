---
name: verify-event-delivery
description: Formally check server-to-browser event delivery and client sync with three small TLA+ models plus replays against the real code - per-socket EventDelivery grants vs ViewSession, transcript history paging during a live run, and run-end delivery over the sliding SessionEventBus. Use when changing event-audiences.ts (`EventDelivery`, `allowed`, `setClientSession`, `covers`), event-delivery.ts (`deliverEventStream`, `sessionAudience`), session-activity.ts `selectSession`, the ViewSession path (ws-rpc.ts `projectSlugFor`/`resolveContext`, handlers/session.ts `switchClientToSession`, selection.svelte.ts), shared-client.ts `makeSubscriptions` socket routing, supervise.ts restart/back-off, transcript.svelte.ts `loadOlder` or HistoryLoader.svelte, session-event-bus.ts (`publish`, capacity, `publishAdvance`), or a `runEnded` consumer such as handoff-receipts.ts. Also use when asked whether a feed can stay empty, whether older history can fail to load, or whether a run end can be missed.
---

# Verify event delivery and client sync

Three independent questions, one model each. Each model has a replay that runs the same steps against the real code.

1. **FeedGrants** (`FeedGrants.tla`). One page's control socket has one `EventDelivery`. `ViewSession` narrows what it grants. Feeds subscribe, get refused or opened, and `supervise` restarts them. Does the feed you are looking at end up live?
2. **HistoryPaging** (`HistoryPaging.tla`). `loadOlder` asks for an older page while the run streams envelopes. Does history load? Can a page bring back a row a rewind removed?
3. **RunEndedBus** (`RunEndedBus.tla`). `SessionEventBus.publish` feeds every subscriber through a sliding queue. Does each `runEnded` reach the handoff receipt writer?

## Rules

| Rule | Model | Plain sentence | Harm if broken |
|---|---|---|---|
| `SelectedFeedSettles` | FeedGrants | The open session's control feed ends up live once you stop switching. | Todos, recaps, diff and input draft for the open session never update. |
| `DrawerFeedSettles` | FeedGrants | A subagent shown in the Task Drawer gets its control feed, or doesn't ask. | The drawer's recaps and diff never arrive; the page retries every ~10s forever. |
| `HistoryLoads` | HistoryPaging | Every older page eventually loads. | You can't scroll back while a run streams. |
| `NoResurrectedRow` | HistoryPaging | A page never brings back a row a newer envelope removed. | A rewound message reappears. |
| `NoRunEndLost` | RunEndedBus | No run end leaves the subscriber's queue unhandled. | No `session.handoff_delivered` receipt, so the next turn repeats the context handoff. |
| `EveryRunReceipted` | RunEndedBus | Every published run end is eventually receipted. | Same. |

## Baseline at the sync commit

**Guard (must hold):** `SelectedFeedSettles` holds when ViewSessions land in order. A feed that subscribes before its ViewSession is refused (`Stream.empty`), ends cleanly, and `supervise` restarts it 100ms later (its first back-off), when the grant exists.

**Findings (known, not regressions):**

F1 `DrawerFeedSettles` breaks (`FeedGrants-drawer.cfg`, 6 steps), replayed: **yes**.
1. ViewSession(parent) lands: `selectSession` → `setClientSession` sets `hasSelection` and selects the parent.
2. The Task Drawer opens a child. `makeSubscriptions` routes `SubscribeRecaps`/`SubscribeSessionDiff` for the child over `sockets.control`.
3. `deliverEventStream` → `sessionAudience(child)`; `allowed` filters to the selected parent; `covers` is false → `Stream.empty`.
4. `supervise` logs "feed ended; restarting", backs off, resubscribes. Step 3 again, forever.

F2 `SelectedFeedSettles` breaks when ViewSessions reorder (`FeedGrants-reorder.cfg`, 6 steps), replayed at the server seam: **yes**. Reaching the order over a live socket is not shown.
1. You open S1, then S2. `selection.svelte.ts` fires both `ViewSession`s without awaiting.
2. Each runs `projectSlugFor` and `resolveContext` (async) concurrently (`RPC_CONNECTION_CONCURRENCY = 32`); S2's lands first and its feed opens.
3. S1's lands last. `selectSession` has no stale-request guard, so the server selects S1 and the watcher ends S2's feed (`takeWhile(covered)`).
4. Every restart of S2's feed is refused until the page reconnects.

F3 `HistoryLoads` breaks (`HistoryPaging.cfg`, loop after 7 steps), replayed: **yes**.
1. `loadOlder` captures `entry = messages.transcript` and calls `LoadMoreHistory`.
2. A live envelope replaces `messages.transcript`.
3. The reply hits `if (target.messages.transcript !== entry) return;`: the page is dropped, no `pageError`; `finally` clears `historyLoading` and `paging`.
4. HistoryLoader's `canPage` is true again and asks again. Steps 1-4 repeat while the run streams.

`HistoryPaging-removal.cfg` (discard only when a held row was removed) satisfies both rules. It is a sketch, not code. `HistoryPaging-nodiscard.cfg` shows why some discard is needed: `NoResurrectedRow` breaks in 3 steps.

F4 `NoRunEndLost` breaks (`RunEndedBus.cfg`, 3 steps), replayed: **yes** (capacity 2 with a busy writer; real capacity 256 with a burst of 256 later events).
1. Run A's terminal event commits; `publish` stamps `runEnded` and `PubSub.publishAll`s it.
2. Run B ends the same way while `HandoffReceiptsLive`'s `runForEach` is still awaiting SQL and `persistHandoffDelivered` for an earlier event.
3. Another commit publishes. The sliding queue is full and drops its oldest element, run A's end. Nothing marks the drop.

How often 256 events pile up behind one writer in practice is unproven. `RunEndedBus-dropsignal.cfg` sketches a fix (mark the drop and re-read ended runs, as `publishAdvance` does): both rules hold.

Lead "a feed that beats ViewSession stays empty" is refuted: the guard covers it. It does fail if `supervise` stops restarting (`FeedGrants-norestart.cfg`).

## Does my change touch this?

Yes if the diff touches a symbol in the coverage record, or changes: which socket a feed uses; when `hasSelection` or `selected` change; whether `deliverEventStream` refuses with `Stream.empty` or fails; ViewSession ordering or awaiting; `supervise`'s restart on a clean end; `loadOlder`'s discard check or `revision`; the bus's capacity, strategy or drop marking; or how a `runEnded` consumer handles its stream. Advance ordinals and `dropped` handling (read-model resync) are not modeled.

## Run

One command, from the repo root of a checkout with dependencies installed (about 15 s):

```bash
pnpm verify:formal verify-event-delivery 2>&1 | tail -c 4000
```

It runs `check.sh` and then lists the covered files that changed since the sync commit (see `scripts/verify-formal.sh`). To run the check alone: `bash .agents/skills/verify-event-delivery/check.sh`.

`check.sh` model-checks every config below with TLC 1.7.4 (through `scripts/tlc.sh`) and runs every replay against the real code, one `ok` or `MISMATCH` line per row. It copies the replays into `test/unit` as `zz-verify-event-delivery-*` and deletes them on exit.

- Exit 0: baseline. The guard holds, every finding reproduces, the broken variants still break and the fix sketches still hold.
- Exit 1: the guard, a broken variant or a fix sketch no longer matches. In the real code that is a regression; in a model it means the model changed.
- Exit 2: a finding no longer reproduces. Update this skill if a fix landed.
- Exit 3: TLC errored or is missing, or a replay could not run. The usual cause is that `transcript-interface.test.ts` changed shape, so the history replay (which reuses that file's harness) could not be inserted.

Read every model result, and any trace a `MISMATCH` points at, with the pstack `/statechart` skill. Copy the skill folder to a scratch folder outside the repo first. Views: `feed-grants.view.mjs` for `FeedGrants.cfg` and `-drawer`; `feed-grants-findings.view.mjs` for `-reorder` and `-norestart`; `history-paging.view.mjs`; `run-ended-bus.view.mjs`.

The states column is for orientation only. When a config breaks an invariant, TLC stops at the first violation, so its count varies with worker scheduling. `check.sh` compares only which rule breaks.

| Config | States | Expected |
|---|---|---|
| `FeedGrants.cfg` (draws the main chart) | 40 | all hold |
| `FeedGrants-drawer.cfg` | 24 | `DrawerFeedSettles` breaks, 6 steps (F1) |
| `FeedGrants-reorder.cfg` | 30 | `SelectedFeedSettles` breaks, 6 steps (F2) |
| `FeedGrants-norestart.cfg` | 22 | `SelectedFeedSettles` breaks, 4 steps (broken variant) |
| `HistoryPaging.cfg` | 44 | `HistoryLoads` breaks, 7 steps (F3) |
| `HistoryPaging-nodiscard.cfg` | 52 | `NoResurrectedRow` breaks, 3 steps (broken variant) |
| `HistoryPaging-removal.cfg` | 44 | all hold (fix sketch) |
| `RunEndedBus.cfg` | 154 | `NoRunEndLost` breaks, 3 steps (F4) |
| `RunEndedBus-dropsignal.cfg` | 266 | all hold (fix sketch) |

Any other result means the model or the code changed.

## Real bug or modeling error

- The model breaks and the replay passes where it should fail: walk the model's path in the replay. If the code still behaves, an action is not atomic in the code or a guard is missing. Fix the model.
- The replay disagrees with a passing model: the code moved. Update the action that stands for it.
- Both fail: a real bug. Report the model's numbered path in code terms, as above.

## Update when the change is intended

1. Edit the action whose comment names the changed code. Keep one step per point other work can interleave: an async `projectOf`, an RPC reply, a SQL await. `ServerSelects` stays atomic because `setClientSession` re-filters and runs `changed()` synchronously.
2. Never weaken a rule to make a run pass. When a fix closes a finding, make the fixed behaviour the plain action, set its config to all-hold, flip its replay to assert the fixed behaviour, and change its row in `check.sh` to a guard.
3. Rerun `check.sh`; redraw the chart with `/statechart` if states changed.
4. Move the sync commit only after `check.sh` matches the code at the new commit.

## Coverage record

Sync commit: `64731b8cc`.

Covered files:

- `src/lib/frontend/stores/selection.svelte.ts`
- `src/lib/server/ws-rpc.ts`
- `src/lib/handlers/session.ts`
- `src/lib/domain/daemon/Services/session-activity.ts`
- `src/lib/server/event-audiences.ts`
- `src/lib/server/event-delivery.ts`
- `src/lib/frontend/transport/supervise.ts`
- `src/lib/frontend/transport/shared-client.ts`
- `src/lib/frontend/stores/transcript.svelte.ts`
- `src/lib/frontend/components/chat/HistoryLoader.svelte`
- `src/lib/persistence/effect/commit-and-signal.ts`
- `src/lib/domain/project-services/Services/session-event-bus.ts`
- `src/lib/domain/project-services/Services/handoff-receipts.ts`

Proven on a scratch break: replacing `Stream.forever(attempt)` with `attempt` in `supervise` makes the guard replay (now run by `check.sh`) fail, exit 1: the guard's feed is asked for once, never again. The model equivalent, `FeedGrants-norestart.cfg`, breaks `SelectedFeedSettles`. After the revert the check exits 0. Re-run at `943eeaa8d`: same result. At `64731b8cc`, making the bus `PubSub.unbounded` in `session-event-bus.ts` turns both F4 replays into `MISMATCH`, exit 2; passing an empty run-end set from `commit-and-signal.ts`'s `publish` call is not caught (see Not covered).

| Model element | Code |
|---|---|
| `UserSelects` | `selection.svelte.ts` `void rpc("ViewSession", ...)`; feed resubscribe for the new session |
| `ServerSelects` (`InOrder`) | `src/lib/server/ws-rpc.ts` `projectSlugFor` → `resolveContext`; `src/lib/handlers/session.ts` `switchClientToSession`; `session-activity.ts` `selectSession` → `EventDelivery.setClientSession` (re-filter + `changed()`). ViewSession is `selectSession`'s only caller: session creation stopped selecting on the server in `d6a124b17` |
| `Allowed`, `Covers`, `grant` | `src/lib/server/event-audiences.ts` `allowed`, `covers`, `hasSelection`, `selected` |
| `FeedSubscribes` | `src/lib/server/event-delivery.ts` `deliverEventStream`: `sessionAudience`, `Stream.empty` when not covered, `interruptWhen`/`takeWhile(covered)` |
| `SuperviseRestarts` (`RestartOnEnd`) | `src/lib/frontend/transport/supervise.ts` `Stream.forever(attempt)`, `backOff("The feed ended")`, `retryDelay` |
| `UserOpensDrawer`, feed `"child"` | `shared-client.ts` `makeSubscriptions`: recaps and session diff on `sockets.control` |
| `LoaderRequestsPage` | `transcript.svelte.ts` `loadOlder` (`entry`, `rpc("LoadMoreHistory")`); `HistoryLoader.svelte` `canPage` + `IntersectionObserver` |
| `StreamEnvelope`, `RemoveEnvelope` | live envelopes replacing `messages.transcript`; rewind/revert removals |
| `PageReturns` (`Policy`) | `loadOlder`'s `.then` (`transcript !== entry` discard) and `.finally` as one step |
| `RunEndPublished`, `OtherEventPublished` | `src/lib/persistence/effect/commit-and-signal.ts` → `session-event-bus.ts` `publish` (`PubSub.publishAll`, `sliding`, `SESSION_EVENT_BUS_CAPACITY`) |
| `SubscriberTakes`, `SubscriberRecords` | `handoff-receipts.ts` `bus.subscribe()` + `runForEach`, SQL, `persistHandoffDelivered` |
| `SubscriberRecovers` (`DropSignal`) | No code. Fix sketch only |

Replays: `replays/feed-grants-guard.test.ts` runs real `supervise` over real `deliverEventStream` and `EventDelivery`. `feed-grants-findings.test.ts` and `run-ended-bus.test.ts` drive the real server seam and bus. `history-paging.block.ts` drives the real transcript store through `transcript-interface.test.ts`'s wire harness.

## Not covered

- The live socket and network: F2's reorder is shown at the server seam only.
- `commit-and-signal.ts` itself: the replays call `SessionEventBus.publish` directly, so a change to which events it stamps as `runEnded` (`endedRunEvents`) or whether it publishes passes `check.sh`. Re-read that call by hand when the file changes.
- Other `runEnded` consumers (`recap-service.ts`, `daemon-orchestration-layer.ts`), which fork per event and stall less; `session-git-layer.ts`, which awaits `attach` per event; `mcp-webhooks-layer.ts`, a sliding-bus subscriber that awaits SQL per chunk and documents its webhooks as hints the bus may drop; the advance bus, ordinals and `dropped` resync; the read-model subscription; `resumeStream` and subscription-state; unary RPCs.
- The stream socket (`SubscribeSessionDetail`, PromptIndex, Ptys) grants; several tabs or pages; reconnect.
- Bounds: two sessions plus one child, up to two switches; two pages and one removal; two runs, capacity 2, two other events.
