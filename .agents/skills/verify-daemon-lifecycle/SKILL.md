---
name: verify-daemon-lifecycle
description: Model-check the foreground server's shutdown latch (SIGTERM, `conduit stop`, teardown, exit code 75 vs 0), the Keeper and its link to a Daemon Generation (fixed endpoints, held connections, warmed/takeOver/serving/listening, the server lease, a second Keeper), and the detached-project wake path (OpenCodeProjectStreams wakes, the ProjectServices wake loop and its global generation lock) with TLA+. Use when changing daemon-foreground.ts teardown or serverLease, ShutdownSignalTag or the Shutdown RPC, requestManagedOpenCodeShutdown or the managed OpenCode release, serverExitCode, src/lib/keeper or keeper-link.ts, opencode-project-streams.ts deliver/attach/wakes, or project-services-layer.ts generation/open/close/wake loop. Also use when asked whether `conduit stop` can be undone by the supervisor, whether two Daemon Generations can hold the store, whether a connection can be refused while the server serves, or whether a project with no tab can miss its wake.
---

# Verify daemon lifecycle

Three TLA+ models of real code, a script that checks every rule against the record below, and a /statechart view module per model.

- `ForegroundShutdown.tla`: one SIGTERM, one `conduit stop` (Shutdown RPC), and teardown until the process exits.
- `KeeperLink.tla`: the Keeper binding the CLI socket and main port, its Daemon Generation going warmed, takeOver, serving, listening, held connections, the server lease, and a second Keeper started while the first runs or after it was killed.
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

- `RestartKeepsChildren`: exit 75 (supervised restart) means no runner, PTY host or managed OpenCode was killed.
- `AnsweredStopStays`: once `conduit stop` printed "Server stopped.", the process exits 0.
- `EarlyStopIsFull`: a stop recorded before teardown reads the intent exits 0 and stops every child.
- `SignalAloneKeeps`: with no `conduit stop`, a signal shutdown keeps every child.

KeeperLink:

- `OneStoreHolder`: no two Daemon Generations hold the event store at once. The server lease is the only authority; it is needed once a killed Keeper's daemon is still stepping down when the service manager starts the next Keeper.
- `ListeningBeforeConnection`: a generation gets no connection before `listening`, so it knows its port before it serves a request.
- `NoRefusedWhileServing`: while a generation serves, neither the main port nor the CLI socket refuses a connection. A second Keeper finds the CLI socket live and exits 1 without touching it.

ProjectWakes:

- `WakeNotLost`: a project marked waking is queued or being opened.
- `QueueNoDuplicates`: a project is queued at most once.
- `NoCrossProjectWait`: a browser RPC for an open project never waits behind another project's build.

## Known findings (open at the sync commit)

**F1, `RestartKeepsChildren` and `AnsweredStopStays`.** `conduit stop` that lands during a signal shutdown kills every child and still exits 75, so the supervisor starts the server again.
1. SIGTERM: `SignalHandlerLayer` completes `ShutdownSignalTag` with "restart".
2. `teardown("restart")` reads `fullStopRequested`: false.
3. The Shutdown handler runs `requestManagedOpenCodeShutdown` (flag true) and replies `{ ok: true }`.
4. `onSuccessfulShutdownResponse` calls `Deferred.succeed(..., "stop")`: a no-op, the Deferred is already done.
5. `dispose()`: the managed OpenCode release and the `serverLease` finalizer re-read the flag and kill OpenCode, runners and the PTY host.
6. `settleStopped.resolve(shutdownMode)` gives "restart"; `serverExitCode` returns 75 under a supervisor.
Replayed at the sync commit: a unit test emitted SIGTERM and sent Shutdown 10 ms later, with a scratch 50 ms pause after the re-read. Result: RPC `{ok:true}`, `stopPtyHost({force:true})` called, `stopped` = "restart" (3 of 3 runs). Without the pause the window is a few event-loop turns: the RPC was either cut off or landed before the read in 40 runs.

**F2, `WakeNotLost`.** A wake open that fails before the pipeline attaches leaves `entry.waking` true, so no later event wakes that project. Its events pile up in `held` (capped at 1000) until a browser opens it.
1. An event arrives with no pipeline: `deliver` sets `waking` and offers the slug.
2. The wake loop takes it; `open` fails (missing folder, storage prep, generation build, or `startProject` before `sseStream.connectEffect`).
3. `catchCause` logs it. Only `attach` clears `waking`. Code read only, not replayed.
The same rule also fails when more distinct projects are pending than `wakes` holds (`Queue.sliding(64)` drops the oldest). That needs 65 or more projects waking while the loop is busy.

**F3, `NoCrossProjectWait`.** `generation()` takes the global `lock` even when the entry exists. It holds the lock across the whole generation build, `Layer.build` of persistence included. Every `forProject` waits while any one project builds. Code read only, not replayed.

## Coverage record

Sync commit: `13b0d16338714d3815858f65fc4c21fa3c923db1`.

| Model element | Code |
|---|---|
| `signal`, `Sigterm` | `src/lib/domain/daemon/Layers/daemon-layers.ts` `ShutdownSignalTag`, `SignalHandlerLayer` onShutdown |
| `RpcSetsFlag`, `RpcAnswers` | `src/lib/domain/daemon/Layers/daemon-ws-rpc-layer.ts` handler `Shutdown`; `src/bin/cli-command-handlers.ts` `handleStop` |
| `RpcSignals` | `src/lib/daemon/daemon-rpc-server.ts` `onSuccessfulShutdownResponse` (forkDetach); `daemon-layers.ts` `DaemonRpcServerLive`; `src/lib/domain/server/Layers/ws-routing-layer.ts` same Deferred |
| `flag` | `src/lib/domain/daemon/Services/instance-manager-service.ts` `requestManagedOpenCodeShutdown`, `stopManagedProcesses` |
| `mode`, `TeardownBegins`..`TeardownRequests`, `Exits` | `src/lib/domain/daemon/Layers/daemon-foreground.ts` `teardown`, `fullStopRequested`, `settleStopped`; `src/lib/server/build-update.ts` `serverExitCode` |
| `DisposeClosesRpc` | RPC server layers released first by `ManagedRuntime.dispose` (assumed order, see bounds) |
| `DisposeInstanceManager` | `instance-manager-service.ts` managed OpenCode release finalizer (`stopRecordedManagedOpenCode`) |
| `DisposeServerLease` | `daemon-foreground.ts` `serverLease` release: `stopRegisteredRunners`, `stopPtyHost({ force: true })` |
| KeeperLink `keeper`, `owner`, `held`, `KeeperStarts`, `TakesOver`, `Listens`, `Connects`, `Flushes`, `KeeperExits` | `src/lib/keeper/keeper.ts` |
| KeeperLink `Warms`, `Serves`, `heard`, `StepsDown` on a closed channel | `src/lib/domain/daemon/Services/keeper-link.ts` `fromKeeper`; `selfListen` is the in-process stand-in |
| KeeperLink `TakesLease`, `store`, `Exits` | `daemon-foreground.ts` `serverLease` (lease file `server.lock.sqlite`, `timeout: 0`) |
| ProjectWakes `queue`, `waking`, `held`, `EventArrives`, `Offer` | `src/lib/domain/daemon/Services/opencode-project-streams.ts` `wakes` (`Queue.sliding(64)`), `deliver`, `BUFFER_LIMIT` |
| `StartAttaches`, `Detaches` | `opencode-project-streams.ts` `attach` and its detach; `src/lib/domain/project-services/Services/sse-stream-service.ts` `connectEffect`/`disconnectEffect`; `src/lib/domain/daemon/Layers/project-startup.ts` connect in `startProject` |
| `loop`, `LoopTakes`, `OpenFailsEarly`, `BuildFails` | `src/lib/domain/daemon/Layers/project-services-layer.ts` wake loop (`Stream.runForEach` over `wakes` and `unserved`), `open`, `refuse` |
| `lock`, `built`, `LoopEntersGeneration`, `BuildFinishes`, `RpcArrives`, `RpcServed` | `project-services-layer.ts` `generation` (`lock.withPermits(1)`), `generations`, `forProject` |

Switches that model one code line each: `ReRead` (the `fullStopRequested` re-read in `teardown`), `LeaseChecks` (the `if (yield* fullStopRequested)` in `serverLease`), `ResetOnFail` (not in code; a candidate fix for F2). In KeeperLink: `LeaseGuards` (the lease's `BEGIN IMMEDIATE`), `ListenFirst` (the Keeper answers `listening` before it passes held connections), `ProbeSocket` (the Keeper's live-socket check before it unlinks the CLI socket), `KeeperDies` (lets the first Keeper be SIGKILLed).

## Bounds and assumptions

- ForegroundShutdown: one signal, one Shutdown RPC, one teardown. `handle.stop()` and a second SIGINT (which exits with the stale mode too) are left out. Assumes the RPC servers close before the instance manager and `serverLease` release; if they close later, F1 has a wider window.
- KeeperLink: two Keepers with one Daemon Generation each, one abstract connection at a time per endpoint, and the interim stop paths (the daemon keeps its own signal handling, so a signal, a failure and a closed IPC channel are all one `StepsDown`). A port change, the onboarding port (bound with the main port) and the Replace are left out; the Replace adds a second generation under one Keeper.
- ProjectWakes: two projects, wake queue of 2 (1 for the overflow variant), events abstracted to "something held". `unserved` (held sends) wakes, `close()` racing `open`, and start-scope details are left out.
- Not modeled: OpenCode instance stop racing an in-flight `use` (`opencode-instances-layer.ts` `ensureStream` does not check `stopping`), overlapping account-switch holds (`provider-turn-service.ts` `holdUserTurnsForAccountSwitch`), project registry, subprocess and session git.
