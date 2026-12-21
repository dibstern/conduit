---------------------------- MODULE ForegroundShutdown ----------------------------
(* The foreground server's shutdown latch: one OS signal, one `conduit stop`
   (Shutdown RPC), and the teardown that settles the process exit code.
   Code: src/lib/domain/daemon/Layers/daemon-foreground.ts (startForegroundDaemon). *)
EXTENDS TLC

CONSTANTS
    Supervised,    \* isServerSupervised() (src/lib/server/build-update.ts)
    ReRead,        \* teardown re-reads fullStopRequested (daemon-foreground.ts teardown). TRUE on HEAD
    LeaseChecks    \* serverLease finalizer gates on fullStopRequested. TRUE on HEAD

VARIABLES
    signal,     \* ShutdownSignalTag Deferred: "none" | "restart" | "stop" (daemon-layers.ts)
    flag,       \* InstanceManagerState.stopManagedProcesses (instance-manager-service.ts requestManagedOpenCodeShutdown)
    mode,       \* teardown's shutdownMode (daemon-foreground.ts)
    phase,      \* where teardown stands
    rpc,        \* the one `conduit stop` Shutdown RPC
    early,      \* ghost: the RPC set the flag before teardown read it
    ocKilled,   \* managed OpenCode stopped by the instance-manager release finalizer
    kidsKilled, \* runners and PTY host stopped by the serverLease finalizer
    exit        \* "none" | "0" | "75"

vars == <<signal, flag, mode, phase, rpc, early, ocKilled, kidsKilled, exit>>

Phases == {"running", "begun", "read", "requested", "rpcClosed", "ocFinal", "disposed", "exited"}
\* Phases in which the RPC servers still accept requests: dispose closes them first.
RpcOpen == {"running", "begun", "read", "requested"}

TypeOK ==
    /\ signal \in {"none", "restart", "stop"}
    /\ flag \in BOOLEAN
    /\ mode \in {"restart", "stop"}
    /\ phase \in Phases
    /\ rpc \in {"idle", "flagSet", "answered", "interrupted", "refused"}
    /\ early \in BOOLEAN
    /\ ocKilled \in BOOLEAN /\ kidsKilled \in BOOLEAN
    /\ exit \in {"none", "0", "75"}

Init ==
    /\ signal = "none" /\ flag = FALSE /\ mode = "restart" /\ phase = "running"
    /\ rpc = "idle" /\ early = FALSE /\ ocKilled = FALSE /\ kidsKilled = FALSE
    /\ exit = "none"

\* SIGTERM: daemon-layers.ts SignalHandlerLayer onShutdown, Deferred.doneUnsafe(succeed("restart")).
Sigterm ==
    /\ signal = "none"
    /\ signal' = "restart"
    /\ UNCHANGED <<flag, mode, phase, rpc, early, ocKilled, kidsKilled, exit>>

\* Shutdown handler (daemon-ws-rpc-layer.ts Shutdown): requestManagedOpenCodeShutdown is one Ref.update.
RpcSetsFlag ==
    /\ rpc = "idle" /\ phase \in RpcOpen
    /\ flag' = TRUE /\ rpc' = "flagSet"
    /\ early' = (phase \in {"running", "begun"})
    /\ UNCHANGED <<signal, mode, phase, ocKilled, kidsKilled, exit>>

\* settings.update then { ok: true }; the CLI prints "Server stopped." (cli-command-handlers.ts handleStop).
RpcAnswers ==
    /\ rpc = "flagSet" /\ phase \in RpcOpen
    /\ rpc' = "answered"
    /\ UNCHANGED <<signal, flag, mode, phase, early, ocKilled, kidsKilled, exit>>

\* daemon-rpc-server.ts forkDetach(onSuccessfulShutdownResponse): Deferred.succeed is a no-op once done.
RpcSignals ==
    /\ rpc = "answered" /\ signal = "none"
    /\ signal' = "stop"
    /\ UNCHANGED <<flag, mode, phase, rpc, early, ocKilled, kidsKilled, exit>>

\* A request after the RPC servers closed is refused; the CLI reports failure.
RpcRefused ==
    /\ rpc = "idle" /\ phase \notin RpcOpen
    /\ rpc' = "refused"
    /\ UNCHANGED <<signal, flag, mode, phase, early, ocKilled, kidsKilled, exit>>

\* daemon-foreground.ts: Deferred.await(ShutdownSignalTag).then(teardown); teardown sets stopped and shutdownMode = mode.
TeardownBegins ==
    /\ phase = "running" /\ signal # "none"
    /\ phase' = "begun" /\ mode' = signal
    /\ UNCHANGED <<signal, flag, rpc, early, ocKilled, kidsKilled, exit>>

\* teardown: `if (await runRuntimeEffect(currentRuntime, fullStopRequested)) shutdownMode = "stop"`.
TeardownReads ==
    /\ phase = "begun"
    /\ mode' = IF ReRead /\ flag THEN "stop" ELSE mode
    /\ phase' = "read"
    /\ UNCHANGED <<signal, flag, rpc, early, ocKilled, kidsKilled, exit>>

\* teardown: requestManagedOpenCodeShutdown when shutdownMode is "stop", then settings.update.
TeardownRequests ==
    /\ phase = "read"
    /\ flag' = (flag \/ mode = "stop")
    /\ phase' = "requested"
    /\ UNCHANGED <<signal, mode, rpc, early, ocKilled, kidsKilled, exit>>

\* currentRuntime.dispose(): the RPC servers (built last) close first; an in-flight handler is interrupted.
DisposeClosesRpc ==
    /\ phase = "requested"
    /\ phase' = "rpcClosed"
    /\ rpc' = IF rpc = "flagSet" THEN "interrupted" ELSE rpc
    /\ UNCHANGED <<signal, flag, mode, early, ocKilled, kidsKilled, exit>>

\* instance-manager-service.ts managed OpenCode release: stopRecordedManagedOpenCode unless kept.
DisposeInstanceManager ==
    /\ phase = "rpcClosed"
    /\ ocKilled' = flag
    /\ phase' = "ocFinal"
    /\ UNCHANGED <<signal, flag, mode, rpc, early, kidsKilled, exit>>

\* daemon-foreground.ts serverLease release. makeDaemonLive (daemon-layers.ts) provides it
\* below the shared store (storageStartup), so it releases after the instance manager; only
\* the Warm-up layers, which neither read the flag nor stop children, release after it.
\* `if (yield* fullStopRequested)` stopRegisteredRunners + stopPtyHost({ force: true }).
DisposeServerLease ==
    /\ phase = "ocFinal"
    /\ kidsKilled' = (IF LeaseChecks THEN flag ELSE TRUE)
    /\ phase' = "disposed"
    /\ UNCHANGED <<signal, flag, mode, rpc, early, ocKilled, exit>>

\* teardown: settleStopped.resolve(shutdownMode); cli-command-handlers.ts exit(serverExitCode(await daemon.stopped)).
Exits ==
    /\ phase = "disposed"
    /\ exit' = IF mode = "restart" /\ Supervised THEN "75" ELSE "0"
    /\ phase' = "exited"
    /\ UNCHANGED <<signal, flag, mode, rpc, early, ocKilled, kidsKilled>>

Done ==
    /\ phase = "exited" /\ rpc \notin {"idle", "flagSet"}
    /\ (rpc = "answered" => signal # "none")
    /\ UNCHANGED vars

Next ==
    \/ Sigterm \/ RpcSetsFlag \/ RpcAnswers \/ RpcSignals \/ RpcRefused
    \/ TeardownBegins \/ TeardownReads \/ TeardownRequests
    \/ DisposeClosesRpc \/ DisposeInstanceManager \/ DisposeServerLease \/ Exits \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* A supervised restart (exit 75) promises the next server adopts the live
\* runners, PTY host and OpenCode, so none of them may have been killed.
RestartKeepsChildren == exit = "75" => ~ocKilled /\ ~kidsKilled

\* `conduit stop` printed "Server stopped.", so the supervisor must not bring it back.
AnsweredStopStays == (rpc = "answered" /\ exit # "none") => exit = "0"

\* A stop requested before teardown read the intent is a full stop.
EarlyStopIsFull == (early /\ exit # "none") => exit = "0" /\ ocKilled /\ kidsKilled

\* With no `conduit stop` at all, a signal restart keeps every child.
SignalAloneKeeps == (rpc \in {"idle", "refused"} /\ exit # "none") => ~ocKilled /\ ~kidsKilled
=============================================================================
