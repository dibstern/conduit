---
name: verify-daemon-lifecycle
description: Model-check how the server stops under its Keeper (a signal to the Keeper, `conduit stop` relayed as ask{stop}, a second Ctrl-C, the step-down request's keepChildren, exit code 75 vs 0), the Keeper and its link to a Daemon Generation (fixed endpoints, held connections, warmed/takeOver/serving/listening, the server lease, a second Keeper), the Replace (a candidate generation warming while the old one serves, warm-up and step-down deadlines, a port change, coalesced replaces, a stop mid-Replace, a crash after takeover and its backoff restart, the hold cap, a self-update exiting 75), and the detached-project wake path (OpenCodeProjectStreams wakes, the ProjectServices wake loop and its global generation lock) with TLA+. Use when changing daemon-foreground.ts step-down or serverLease, ShutdownSignalTag or the Shutdown RPC, childrenOutlive or the managed OpenCode release, the Keeper's exit codes, src/lib/keeper or keeper-link.ts, opencode-project-streams.ts deliver/attach/wakes, or project-services-layer.ts generation/open/close/wake loop. Also use when asked whether `conduit stop` can be undone by the supervisor, whether two Daemon Generations can hold the store, whether a connection can be refused while the server serves or replaces itself, or whether a project with no tab can miss its wake.
---

# Verify daemon lifecycle

Four TLA+ models of real code, a script that checks every rule against the record below, and a /statechart view module per model.

- `ForegroundShutdown.tla`: one signal to the Keeper, one `conduit stop` (the Shutdown RPC, relayed as ask{stop}), a second Ctrl-C, and the step-down until the Keeper exits.
- `KeeperLink.tla`: the Keeper binding the CLI socket and main port, its Daemon Generation going warmed, takeOver, serving, listening, held connections, the server lease, and a second Keeper started while the first runs or after it was killed.
- `KeeperReplace.tla`: one Keeper running Daemon Generations in turn: the first boot, then each Replace (spawn a candidate, warmed, hold connections, step the old one down, takeOver, serving, a port change, listening), with warm crashes and hangs, a slow step-down, a failed port change, coalesced replaces, and a signal or ask{stop} at any point. A serving generation lost unasked is restarted after a backoff while connections are held (the hold cap may close them), and a Replace that finds the Keeper's own files changed exits 75 keeping the children (self-update).
- `ProjectWakes.tla`: OpenCode events reaching a project with no pipeline attached, the wake loop that opens it, and browser RPCs routed through the generation lock.

## Run

```sh
pnpm verify:formal verify-daemon-lifecycle
```

It runs `check.sh`, which runs TLC once per rule and variant and prints `ok` or `MISMATCH` per row, then lists the covered files that changed since the sync commit. Known findings are rows that are expected to FAIL; they print `ok` while the bug stands. `bash .agents/skills/verify-daemon-lifecycle/check.sh` runs the rows alone. TLC 1.7.4 comes from `scripts/tlc.sh`, which says how to install it if it is missing.

Exit codes: 0 every row matched the record; 1 a guard or teeth row broke; 2 a known finding no longer reproduces; 3 TLC errored or is not installed.

To read a result or draw the chart, run /statechart on `<Model>.tla` with `<Model>.cfg` and `<Model>View.mjs`, with its output in a scratch folder outside the repo. Read every bug path in its report.

## When the code changes

1. `pnpm verify:formal verify-daemon-lifecycle` lists the covered files that changed since the sync commit. Diff them; no change in a mapped symbol means nothing to do.
2. Mirror each change into the model action that cites that symbol. Keep one model step per code step that can interleave (an `await`, a fiber yield, an I/O turn); a run of synchronous JS is one step.
3. Run `check.sh` (exit 1 or 2 points at the rows below).
   - A guard row that flips to FAIL is a regression. Read the bug path with /statechart, then replay it in real code (below). Fix the code, not the rule.
   - A finding row that flips to PASS means the bug may be fixed. Confirm in code, then change that row's expected result and the record.
   - Never weaken a rule to make it pass.
4. Update the coverage record and the sync commit.

A bug path that does not occur in real code means the model is wrong until shown otherwise. Replay it one step per action: a unit test that drives the real layer, with a scratch pause where the race window is too short to hit (revert it).

## Rules

ForegroundShutdown:

- `RestartKeepsChildren`: exit 75 (restart) means no runner, PTY host or managed OpenCode was killed.
- `AnsweredStopStays`: once `conduit stop` printed "Server stopped.", the Keeper exits 0.
- `StopIsFull`: exit 0 stops every child, unless a second Ctrl-C SIGKILLed the daemon first.
- `SignalAloneKeeps`: with no `conduit stop`, a signal exits 75 and keeps every child.

KeeperLink:

- `OneStoreHolder`: no two Daemon Generations hold the event store at once. The server lease is the only authority; it is needed once a killed Keeper's daemon is still stepping down when the service manager starts the next Keeper.
- `ListeningBeforeConnection`: a generation gets no connection before `listening`, so it knows its port before it serves a request.
- `NoRefusedWhileServing`: while a generation serves, neither the main port nor the CLI socket refuses a connection. A second Keeper finds the CLI socket live and exits 1 without touching it.

KeeperReplace:

- `OneStoreHolder`: a Replace never has two generations in the store. Either half excludes alone: takeOver goes out only after the old generation exited (or was SIGKILLed at the step-down deadline), and the server lease fails a second holder fast.
- `NoRefused`: once the main port is bound, no connection is refused while the Keeper runs, through a Replace, its failures, a port change that fails (the old port stays bound), and a crash and its backoff. A held connection is closed only by the hold cap or the Keeper's exit.
- `HeldForNext`: once the candidate warms, new connections are held for it; none goes to the generation stepping down.
- `OneCandidate`: a replace asked for during a Replace sets the replace-queued flag; it never spawns a second candidate.
- `StopIsFull`: exit 0 stops every child even when the stop comes mid-Replace. The Keeper takes ask{stop} only from the generation it routes to; the one stepping down for a Replace answers "restarting, not stopping".
- `NeverEmpty`: a running Keeper always has a live generation or waits out a backoff to restart one; when its last one exits with no Replace in flight, it restarts it or exits.
- `CrashRestarts`: once a generation said it started (its startup ran, after it began serving), the Keeper never exits 1; a first generation that fails before then is a failed start, and the Keeper exits 1. A generation lost unasked (a crash, or a Replace that fails after the old one stepped down) is restarted after a backoff; only a stop decision ends the Keeper.
- `OnlyStopKills`: only `conduit stop` stops the runners. A crash, its restart, a Replace, a signal and a self-update keep them.

ProjectWakes:

- `WakeNotLost`: a project marked waking is queued or being opened.
- `QueueNoDuplicates`: a project is queued at most once.
- `NoCrossProjectWait`: a browser RPC for an open project never waits behind another project's build.

## Known findings (open at the sync commit)

F1 (`conduit stop` during a signal shutdown killed every child and still exited 75) was fixed in conduit-test-sxfe9.7: the Keeper makes the one stop-or-keep decision, and the Shutdown handler answers from it.

**F2, `WakeNotLost`.** A wake open that fails before the pipeline attaches leaves `entry.waking` true, so no later event wakes that project. Its events pile up in `held` (capped at 1000) until a browser opens it.
1. An event arrives with no pipeline: `deliver` sets `waking` and offers the slug.
2. The wake loop takes it; `open` fails (missing folder, storage prep, generation build, or `startProject` before `sseStream.connectEffect`).
3. `catchCause` logs it. Only `attach` clears `waking`. Code read only, not replayed.
The same rule also fails when more distinct projects are pending than `wakes` holds (`Queue.sliding(64)` drops the oldest). That needs 65 or more projects waking while the loop is busy.

**F3, `NoCrossProjectWait`.** `generation()` takes the global `lock` even when the entry exists. It holds the lock across the whole generation build, `Layer.build` of persistence included. Every `forProject` waits while any one project builds. Code read only, not replayed.

## Coverage record

Sync commit: `72ed49e0a29cea450a0874f50e43aa5848d6b78a`.

| Model element | Code |
|---|---|
| `decided`, `StepDown`, `Signal`, `KeeperReadsAsk`, `SecondInterrupt`, `Exits` | `src/lib/keeper/keeper.ts` `stepDown`, `exitCode`, signal listeners, `answer`, `runGeneration` |
| `msgs`, `request`, `DaemonHears` | `src/lib/domain/daemon/Services/keeper-link.ts` `ShutdownSignalTag`, `fromKeeper` `receive`; `selfListen` decides in process |
| `RpcAsks`, `RpcAnswers` | `src/lib/domain/daemon/Layers/daemon-ws-rpc-layer.ts` handler `Shutdown`; `src/bin/cli-command-handlers.ts` `handleStop` |
| `StepDownBegins` | `src/lib/domain/daemon/Layers/daemon-foreground.ts` the step-down after `Deferred.await(ShutdownSignalTag)` |
| `DisposeClosesRpc` | RPC server layers released first by `ManagedRuntime.dispose` (assumed order, see bounds) |
| `DisposeInstanceManager` | `src/lib/domain/daemon/Services/instance-manager-service.ts` managed OpenCode release (`childrenOutlive`, `stopRecordedManagedOpenCode`) |
| `DisposeServerLease` | `daemon-foreground.ts` `serverLease` release: unless `childrenOutlive`, `stopRegisteredRunners`, `stopPtyHost({ force: true })`; passed as `DaemonLiveOptions.serverLease` and provided below the shared store (`storageStartup`) in `src/lib/domain/daemon/Layers/daemon-layers.ts` `makeDaemonLive` |
| KeeperLink `keeper`, `owner`, `held`, `KeeperStarts`, `TakesOver`, `Listens`, `Connects`, `Flushes`, `KeeperExits` | `src/lib/keeper/keeper.ts` |
| KeeperLink `Warms`, `Serves`, `heard`, `StepsDown` on a closed channel | `src/lib/domain/daemon/Services/keeper-link.ts` `fromKeeper`; `selfListen` is the in-process stand-in |
| KeeperLink `TakesLease`, `store`, `Exits` | `daemon-foreground.ts` `serverLease` (lease file `server.lock.sqlite`, `timeout: 0`) |
| KeeperReplace `serving`, `candidate`, `warmed`, `started`, `queued`, `backoff`, `decision`, `Decide`, `StartsReplace`, `KeeperHearsWarmed`, `KeeperSendsTakeOver`, `WarmUpDeadline`, `StepDownDeadline`, `Listens`, `ReplaceEnds`, `RunsQueued`, `ServingGone`, `Recovers`, `Restarts`, `HoldCap`, `Connects` | `src/lib/keeper/keeper.ts` `Keeper`, `decide`, `stopGenerations`, `replace` (its self-update check), `endReplace`, `settle`, `recover`, `hold`, `bindPorts`, `routeTo`; deadlines `CONDUIT_WARM_UP_MS`, `CONDUIT_STEP_DOWN_MS`, `CONDUIT_BACKOFF_MS`, `CONDUIT_HOLD_MS` |
| KeeperReplace `Warms`, `Serves`, `Starts`, `AsksReplace`, `AsksStop` | `src/lib/domain/daemon/Services/keeper-link.ts` `fromKeeper` (`started` is sent once `daemon-foreground.ts` startup ends); `src/lib/domain/daemon/Layers/daemon-ws-rpc-layer.ts` `RestartWithConfig`, `Shutdown` |
| KeeperReplace `TakesLease`, `StepsDown`, `Exits`, `orphans` | `src/lib/domain/daemon/Layers/daemon-foreground.ts` `serverLease`, the step-down; `src/lib/domain/daemon/Layers/daemon-layers.ts` `recordBindings` |
| ProjectWakes `queue`, `waking`, `held`, `EventArrives`, `Offer` | `src/lib/domain/daemon/Services/opencode-project-streams.ts` `wakes` (`Queue.sliding(64)`), `deliver`, `BUFFER_LIMIT` |
| `StartAttaches`, `Detaches` | `opencode-project-streams.ts` `attach` and its detach; `src/lib/domain/project-services/Services/sse-stream-service.ts` `connectEffect`/`disconnectEffect`; `src/lib/domain/daemon/Layers/project-startup.ts` connect in `startProject` |
| `loop`, `LoopTakes`, `OpenFailsEarly`, `BuildFails` | `src/lib/domain/daemon/Layers/project-services-layer.ts` wake loop (`Stream.runForEach` over `wakes` and `unserved`), `open`, `refuse` |
| `lock`, `built`, `LoopEntersGeneration`, `BuildFinishes`, `RpcArrives`, `RpcServed` | `project-services-layer.ts` `generation` (`lock.withPermits(1)`), `generations`, `forProject`; RPC callers: `src/lib/domain/server/Layers/ws-routing-layer.ts` `ProjectRpcContextsLive` (browser /rpc, and MCP session commands through `BrowserCommandsLive` in the same file) |

Switches that model one code line each: `FirstWins` (`stepDown` returns once `exitCode` is set), `AnswerAfterDecision` (the Shutdown handler awaits the request before it answers), `ReadsRequest` (the `childrenOutlive` checks in both releases), `ResetOnFail` (not in code; a candidate fix for F2). In KeeperLink: `LeaseGuards` (the lease's `BEGIN IMMEDIATE`), `ListenFirst` (the Keeper answers `listening` before it passes held connections), `ProbeSocket` (the Keeper's live-socket check before it unlinks the CLI socket), `KeeperDies` (lets the first Keeper be SIGKILLed). In KeeperReplace: `HoldFirst` (`candidate.warmed` is set before the old generation gets stepDown, and `routeTo` reads it), `WaitForExit` (`replace` awaits the old generation's exit before takeOver), `LeaseGuards` (as in KeeperLink), `KeepOldPort` (`bindPorts` closes the old listener only after the new one is bound), `Coalesce` (an ask{replace} during a Replace sets `replaceQueued`), `RoutedStops` (ask{stop} counts only from `routeTo`), `SettlesOnExit` (the child exit handler recovers when no candidate is left), `RestartsLost` (`recover` waits out a backoff and restarts once the main port is bound, instead of exiting), `UpdateKeeps` (the self-update in `replace` decides with keepChildren true).

## Bounds and assumptions

- ForegroundShutdown: one signal, one Shutdown RPC, one second Ctrl-C and one step-down, with the Keeper alive throughout (a killed Keeper is KeeperLink's `StepsDown`). `handle.stop()` asks for a stop the same way the RPC does. Assumes the RPC servers close before the instance manager and `serverLease` release. The lease is taken first at Takeover, below the shared store: the Warm-up layers (`makeDaemonWarmUpLive`) release after it, and none of them reads `childrenOutlive` or stops a child. A Shutdown answer can lose the race with that close; the CLI then reports a failure, never a wrong "Server stopped.".
- KeeperLink: two Keepers with one Daemon Generation each, one abstract connection at a time per endpoint, and the stop paths as one `StepsDown` (a stepDown, a failure or a closed IPC channel; ForegroundShutdown covers which children survive). A port change, the onboarding port (bound with the main port) and the Replace are left out; KeeperReplace covers the Replace.
- KeeperReplace: one Keeper, three generations (the first boot and two Replaces), one abstract main port that is bound or not (a successful port change moves it; clients of the old port are refused by design), and the CLI socket bound for the Keeper's life (KeeperLink covers it). Deadlines are nondeterministic steps; a SIGKILL and the exit it causes are one step. A crash while a generation stops its children for a stop and a second Ctrl-C (ForegroundShutdown covers it) are left out. The backoff's length (it doubles from 1s to 30s and resets once a generation serves) and the hold cap's 30s are timing, so `Restarts` and `HoldCap` are nondeterministic steps; `test/unit/daemon/keeper.test.ts` checks the times. A crash and its exit are one step because `routeTo` stops routing to a generation once its IPC channel closes. A self-update is a nondeterministic choice at each Replace's first step, as the Keeper's files may change between any two.
- ProjectWakes: two projects, wake queue of 2 (1 for the overflow variant), events abstracted to "something held". `unserved` (held sends) wakes, `close()` racing `open`, and start-scope details are left out. Only an `event` message wakes: a `processLost` or managed-stop `connection` message for a project with no pipeline is held and waits for the next event or a browser open.
- Not modeled: OpenCode instance stop racing an in-flight `use` (`opencode-instances-layer.ts` `ensureStream` does not check `stopping`), overlapping account-switch holds (`provider-turn-service.ts` `holdUserTurnsForAccountSwitch`), project registry, subprocess and session git.
