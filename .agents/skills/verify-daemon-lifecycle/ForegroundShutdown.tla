---------------------------- MODULE ForegroundShutdown ----------------------------
(* How a Daemon Generation stops under its Keeper (ADR-0020): one OS signal to the
   Keeper, one `conduit stop` (the Shutdown RPC, relayed as ask{stop}), a second Ctrl-C,
   and the step-down that releases the server's services until the process exits.
   The Keeper makes the one stop-or-keep decision and owns the exit code; the daemon's
   step-down request carries keepChildren.
   Code: src/lib/keeper/keeper.ts, src/lib/domain/daemon/Services/keeper-link.ts,
   src/lib/domain/daemon/Layers/daemon-foreground.ts. *)
EXTENDS Naturals, Sequences

CONSTANTS
    FirstWins,            \* the Keeper decides once: a later signal or ask is not sent on. TRUE on HEAD
    AnswerAfterDecision,  \* the Shutdown handler answers once the step-down request is complete. TRUE on HEAD
    ReadsRequest          \* the release finalizers read keepChildren from the request. TRUE on HEAD

VARIABLES
    decided,    \* the Keeper's exit code: "none" | "keep" (75) | "stop" (0)
    msgs,       \* stepDown messages the Keeper sent and the daemon has not read
    request,    \* the daemon's step-down request (ShutdownSignalTag): "none" | "keep" | "stop"
    asking,     \* ask{stop} sent to the Keeper and not yet read
    signalled,  \* ghost: the one OS signal reached the Keeper
    phase,      \* where the step-down stands
    rpc,        \* the one `conduit stop`
    ocKilled,   \* managed OpenCode stopped by the instance-manager release
    kidsKilled, \* runners and PTY host stopped by the serverLease release
    killed,     \* a second Ctrl-C made the Keeper SIGKILL the daemon
    exit        \* the Keeper's exit: "none" | "0" | "75"

vars == <<decided, msgs, request, asking, signalled, phase, rpc, ocKilled, kidsKilled, killed, exit>>

Decisions == {"keep", "stop"}
Phases == {"serving", "steppingDown", "rpcClosed", "ocFinal", "disposed", "exited"}
\* Phases in which the RPC servers still accept requests: dispose closes them first.
RpcOpen == {"serving", "steppingDown"}
Code(d) == IF d = "keep" THEN "75" ELSE "0"
\* What a release finalizer does: stop its children only on a full stop.
Kills == IF ReadsRequest THEN request = "stop" ELSE TRUE

TypeOK ==
    /\ decided \in {"none"} \cup Decisions
    /\ msgs \in Seq(Decisions) /\ Len(msgs) <= 2
    /\ request \in {"none"} \cup Decisions
    /\ asking \in BOOLEAN /\ signalled \in BOOLEAN
    /\ phase \in Phases
    /\ rpc \in {"idle", "awaiting", "answered", "failed", "interrupted", "refused"}
    /\ ocKilled \in BOOLEAN /\ kidsKilled \in BOOLEAN /\ killed \in BOOLEAN
    /\ exit \in {"none", "0", "75"}

Init ==
    /\ decided = "none" /\ msgs = <<>> /\ request = "none"
    /\ asking = FALSE /\ signalled = FALSE
    /\ phase = "serving" /\ rpc = "idle"
    /\ ocKilled = FALSE /\ kidsKilled = FALSE /\ killed = FALSE
    /\ exit = "none"

\* keeper.ts stepDown: record the exit code and send stepDown{keepChildren}; once decided, no-op.
StepDown(d) ==
    IF decided = "none" \/ ~FirstWins
    THEN /\ decided' = d
         /\ msgs' = Append(msgs, d)
    ELSE UNCHANGED <<decided, msgs>>

\* SIGINT or SIGTERM to the Keeper (keeper.ts): step down keeping the children. A SIGINT
\* after the decision is SecondInterrupt.
Signal ==
    /\ ~signalled /\ exit = "none"
    /\ decided = "none" \/ ~FirstWins
    /\ signalled' = TRUE
    /\ StepDown("keep")
    /\ UNCHANGED <<request, asking, phase, rpc, ocKilled, kidsKilled, killed, exit>>

\* daemon-ws-rpc-layer.ts Shutdown: KeeperLink.ask("stop"), then await the request and answer
\* from its keepChildren. Without the await it would answer { ok: true } at once.
RpcAsks ==
    /\ rpc = "idle" /\ phase \in RpcOpen
    /\ asking' = TRUE
    /\ rpc' = IF AnswerAfterDecision THEN "awaiting" ELSE "answered"
    /\ UNCHANGED <<decided, msgs, request, signalled, phase, ocKilled, kidsKilled, killed, exit>>

\* keeper.ts answer: ask{stop} steps down for good. A Keeper that has exited reads nothing.
KeeperReadsAsk ==
    /\ asking /\ exit = "none"
    /\ asking' = FALSE
    /\ StepDown("stop")
    /\ UNCHANGED <<request, signalled, phase, rpc, ocKilled, kidsKilled, killed, exit>>

\* keeper-link.ts receive: stepDown completes the request; a Deferred keeps its first value.
DaemonHears ==
    /\ msgs # <<>> /\ phase # "exited"
    /\ request' = IF request = "none" THEN Head(msgs) ELSE request
    /\ msgs' = Tail(msgs)
    /\ UNCHANGED <<decided, asking, signalled, phase, rpc, ocKilled, kidsKilled, killed, exit>>

\* The handler wakes on the request: { ok: true } for a full stop, an error for a restart.
\* handleStop prints "Server stopped." only on { ok: true }.
RpcAnswers ==
    /\ rpc = "awaiting" /\ request # "none" /\ phase \in RpcOpen
    /\ rpc' = IF request = "stop" THEN "answered" ELSE "failed"
    /\ UNCHANGED <<decided, msgs, request, asking, signalled, phase, ocKilled, kidsKilled, killed, exit>>

\* A request after the RPC servers closed is refused; the CLI reports failure.
RpcRefused ==
    /\ rpc = "idle" /\ phase \notin RpcOpen
    /\ rpc' = "refused"
    /\ UNCHANGED <<decided, msgs, request, asking, signalled, phase, ocKilled, kidsKilled, killed, exit>>

\* daemon-foreground.ts: Deferred.await(ShutdownSignalTag), then settings.update(shuttingDown).
StepDownBegins ==
    /\ phase = "serving" /\ request # "none"
    /\ phase' = "steppingDown"
    /\ UNCHANGED <<decided, msgs, request, asking, signalled, rpc, ocKilled, kidsKilled, killed, exit>>

\* runtime.dispose(): the RPC servers (built last) close first; an in-flight handler is interrupted.
DisposeClosesRpc ==
    /\ phase = "steppingDown"
    /\ phase' = "rpcClosed"
    /\ rpc' = IF rpc = "awaiting" THEN "interrupted" ELSE rpc
    /\ UNCHANGED <<decided, msgs, request, asking, signalled, ocKilled, kidsKilled, killed, exit>>

\* instance-manager-service.ts managed OpenCode release: keep it while childrenOutlive.
DisposeInstanceManager ==
    /\ phase = "rpcClosed"
    /\ ocKilled' = Kills
    /\ phase' = "ocFinal"
    /\ UNCHANGED <<decided, msgs, request, asking, signalled, rpc, kidsKilled, killed, exit>>

\* daemon-foreground.ts serverLease release. makeDaemonLive (daemon-layers.ts) provides it
\* below the shared store (storageStartup), so it releases after the instance manager; only
\* the Warm-up layers, which neither read childrenOutlive nor stop children, release after it.
\* Unless childrenOutlive, stopRegisteredRunners + stopPtyHost({ force: true }).
DisposeServerLease ==
    /\ phase = "ocFinal"
    /\ kidsKilled' = Kills
    /\ phase' = "disposed"
    /\ UNCHANGED <<decided, msgs, request, asking, signalled, rpc, ocKilled, killed, exit>>

\* The daemon exits; keeper.ts runGeneration resolves the Keeper's exit code.
Exits ==
    /\ phase = "disposed"
    /\ phase' = "exited"
    /\ exit' = Code(decided)
    /\ UNCHANGED <<decided, msgs, request, asking, signalled, rpc, ocKilled, kidsKilled, killed>>

\* keeper.ts: a SIGINT once the Keeper has decided SIGKILLs the daemon; the Keeper exits at
\* once with the decided code. Releases that have not run never run.
SecondInterrupt ==
    /\ decided # "none" /\ ~killed /\ exit = "none"
    /\ killed' = TRUE
    /\ phase' = "exited"
    /\ exit' = Code(decided)
    /\ rpc' = IF rpc = "awaiting" THEN "interrupted" ELSE rpc
    /\ UNCHANGED <<decided, msgs, request, asking, signalled, ocKilled, kidsKilled>>

Done ==
    /\ exit # "none"
    /\ UNCHANGED vars

Next ==
    \/ Signal \/ RpcAsks \/ KeeperReadsAsk \/ DaemonHears \/ RpcAnswers \/ RpcRefused
    \/ StepDownBegins \/ DisposeClosesRpc \/ DisposeInstanceManager \/ DisposeServerLease
    \/ Exits \/ SecondInterrupt \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* Exit 75 promises the next server adopts the live runners, PTY host and OpenCode, so
\* none of them may have been killed.
RestartKeepsChildren == exit = "75" => ~ocKilled /\ ~kidsKilled

\* `conduit stop` printed "Server stopped.", so the supervisor must not bring it back.
AnsweredStopStays == (rpc = "answered" /\ exit # "none") => exit = "0"

\* Exit 0 stays stopped, so it must take every child with it, unless a second Ctrl-C cut
\* the step-down short.
StopIsFull == (exit = "0" /\ ~killed) => ocKilled /\ kidsKilled

\* With no `conduit stop` at all, a signal restarts and keeps every child.
SignalAloneKeeps ==
    (rpc \in {"idle", "refused"} /\ exit # "none") => exit = "75" /\ ~ocKilled /\ ~kidsKilled
=============================================================================
