---
name: verify-daemon-lifecycle
description: Model-check the foreground server's shutdown latch (SIGTERM, `conduit stop`, teardown, exit code 75 vs 0) and the detached-project wake path (OpenCodeProjectStreams wakes, the ProjectServices wake loop and its global generation lock) with TLA+. Use when changing daemon-foreground.ts teardown or serverLease, ShutdownSignalTag or the Shutdown RPC, requestManagedOpenCodeShutdown or the managed OpenCode release, serverExitCode, opencode-project-streams.ts deliver/attach/wakes, or project-services-layer.ts generation/open/close/wake loop. Also use when asked whether `conduit stop` can be undone by the supervisor, or whether a project with no tab can miss its wake.
---

# Verify daemon lifecycle

Two TLA+ models of real code, a script that checks every rule against the record below, and a /statechart view module per model.

- `ForegroundShutdown.tla`: one SIGTERM, one `conduit stop` (Shutdown RPC), and teardown until the process exits.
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
Replayed at `13b0d1633`; the code on that path (teardown, the Shutdown handler, `onSuccessfulShutdownResponse`, the lease's flag check) is unchanged at the sync commit: a unit test emitted SIGTERM and sent Shutdown 10 ms later, with a scratch 50 ms pause after the re-read. Result: RPC `{ok:true}`, `stopPtyHost({force:true})` called, `stopped` = "restart" (3 of 3 runs). Without the pause the window is a few event-loop turns: the RPC was either cut off or landed before the read in 40 runs.

**F2, `WakeNotLost`.** A wake open that fails before the pipeline attaches leaves `entry.waking` true, so no later event wakes that project. Its events pile up in `held` (capped at 1000) until a browser opens it.
1. An event arrives with no pipeline: `deliver` sets `waking` and offers the slug.
2. The wake loop takes it; `open` fails (missing folder, storage prep, generation build, or `startProject` before `sseStream.connectEffect`).
3. `catchCause` logs it. Only `attach` clears `waking`. Code read only, not replayed.
The same rule also fails when more distinct projects are pending than `wakes` holds (`Queue.sliding(64)` drops the oldest). That needs 65 or more projects waking while the loop is busy.

**F3, `NoCrossProjectWait`.** `generation()` takes the global `lock` even when the entry exists. It holds the lock across the whole generation build, `Layer.build` of persistence included. Every `forProject` waits while any one project builds. Code read only, not replayed.

## Coverage record

Sync commit: `64731b8ccce0c9cc874dd9359d0067a2591c22e9`.

| Model element | Code |
|---|---|
| `signal`, `Sigterm` | `src/lib/domain/daemon/Layers/daemon-layers.ts` `ShutdownSignalTag`, `SignalHandlerLayer` onShutdown |
| `RpcSetsFlag`, `RpcAnswers` | `src/lib/domain/daemon/Layers/daemon-ws-rpc-layer.ts` handler `Shutdown`; `src/bin/cli-command-handlers.ts` `handleStop` |
| `RpcSignals` | `src/lib/daemon/daemon-rpc-server.ts` `onSuccessfulShutdownResponse` (forkDetach); `daemon-layers.ts` `DaemonRpcServerLive`; `src/lib/domain/server/Layers/ws-routing-layer.ts` same Deferred through `withRpcShutdownResponse` in `src/lib/server/ws-rpc-handler.ts` |
| `flag` | `src/lib/domain/daemon/Services/instance-manager-service.ts` `requestManagedOpenCodeShutdown`, `stopManagedProcesses` |
| `mode`, `TeardownBegins`..`TeardownRequests`, `Exits` | `src/lib/domain/daemon/Layers/daemon-foreground.ts` `teardown`, `fullStopRequested`, `settleStopped`; `src/lib/server/build-update.ts` `serverExitCode` |
| `DisposeClosesRpc` | RPC server layers released first by `ManagedRuntime.dispose` (assumed order, see bounds) |
| `DisposeInstanceManager` | `instance-manager-service.ts` managed OpenCode release finalizer (`stopRecordedManagedOpenCode`) |
| `DisposeServerLease` | `src/lib/domain/daemon/Layers/daemon-foreground.ts` `serverLease` release: `stopRegisteredRunners`, `stopPtyHost({ force: true })`; passed as `DaemonLiveOptions.serverLease` and provided below the shared store (`storageStartup`) in `src/lib/domain/daemon/Layers/daemon-layers.ts` `makeDaemonLive` |
| `queue`, `waking`, `held`, `EventArrives`, `Offer` | `src/lib/domain/daemon/Services/opencode-project-streams.ts` `wakes` (`Queue.sliding(64)`), `deliver`, `BUFFER_LIMIT` |
| `StartAttaches`, `Detaches` | `opencode-project-streams.ts` `attach` and its detach; `src/lib/domain/project-services/Services/sse-stream-service.ts` `connectEffect`/`disconnectEffect`; `src/lib/domain/daemon/Layers/project-startup.ts` connect in `startProject` |
| `loop`, `LoopTakes`, `OpenFailsEarly`, `BuildFails` | `src/lib/domain/daemon/Layers/project-services-layer.ts` wake loop (`Stream.runForEach` over `wakes` and `unserved`), `open`, `refuse` |
| `lock`, `built`, `LoopEntersGeneration`, `BuildFinishes`, `RpcArrives`, `RpcServed` | `project-services-layer.ts` `generation` (`lock.withPermits(1)`), `generations`, `forProject`; RPC callers: `src/lib/domain/server/Layers/ws-routing-layer.ts` `ProjectRpcContextsLive` (browser /rpc, and MCP session commands through `BrowserCommandsLive` in the same file) |

Switches that model one code line each: `ReRead` (the `fullStopRequested` re-read in `teardown`), `LeaseChecks` (the `if (yield* fullStopRequested)` in `serverLease`), `ResetOnFail` (not in code; a candidate fix for F2).

## Bounds and assumptions

- ForegroundShutdown: one signal, one Shutdown RPC, one teardown. `handle.stop()` and a second SIGINT (which exits with the stale mode too) are left out. Assumes the RPC servers close before the instance manager and `serverLease` release; if they close later, F1 has a wider window. Since `a9a7a1298` the lease is taken first at Takeover, below the shared store, not below all of `makeDaemonLive`: the Warm-up layers (`makeDaemonWarmUpLive`) now release after it, and none of them reads the flag or stops a child. Other dispose finalizers (`LaunchRecoveryLive`, project scopes) neither read nor write the flag, so they are left out.
- ProjectWakes: two projects, wake queue of 2 (1 for the overflow variant), events abstracted to "something held". `unserved` (held sends) wakes, `close()` racing `open`, and start-scope details are left out. Only an `event` message wakes: a `processLost` or managed-stop `connection` message for a project with no pipeline is held and waits for the next event or a browser open.
- Not modeled: OpenCode instance stop racing an in-flight `use` (`opencode-instances-layer.ts` `ensureStream` does not check `stopping`), overlapping account-switch holds (`provider-turn-service.ts` `holdUserTurnsForAccountSwitch`), project registry, subprocess and session git.
