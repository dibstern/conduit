------------------------------- MODULE ProjectWakes -------------------------------
(* Waking a detached project when OpenCode events arrive with no pipeline
   attached, and routing browser RPCs through the global generation lock.
   Code: src/lib/domain/daemon/Services/opencode-project-streams.ts (deliver, attach, wakes)
         src/lib/domain/daemon/Layers/project-services-layer.ts (generation, open, close, wake loop) *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
    Projects,     \* registered projects
    K,            \* Queue.sliding capacity of `wakes` (64 in code)
    Failures,     \* open can fail before the pipeline attaches
    ResetOnFail   \* a failed wake open clears `waking` (not in code: FALSE on HEAD)

VARIABLES
    queue,    \* OpenCodeProjectStreams.wakes contents
    waking,   \* entry.waking per project
    held,     \* entry.held is non-empty
    attached, \* entry.send is set (an SSE pipeline is attached)
    built,    \* generations.has(projectId)
    lock,     \* project-services-layer generation `lock` (Semaphore 1): "free" or the holder
    loop,     \* wake loop: "idle" or the project it is opening
    stage,    \* wake loop's step within open: "check" | "gen" | "build" | "start"
    rpc       \* per project: a browser RPC through forProject -> generation: "idle" | "waiting"

vars == <<queue, waking, held, attached, built, lock, loop, stage, rpc>>

InQueue(p) == \E i \in 1..Len(queue) : queue[i] = p

TypeOK ==
    /\ queue \in Seq(Projects) /\ Len(queue) <= K
    /\ waking \in [Projects -> BOOLEAN] /\ held \in [Projects -> BOOLEAN]
    /\ attached \in [Projects -> BOOLEAN] /\ built \in [Projects -> BOOLEAN]
    /\ lock \in Projects \cup {"free"} /\ loop \in Projects \cup {"idle"}
    /\ stage \in {"check", "gen", "build", "start"}
    /\ rpc \in [Projects -> {"idle", "waiting"}]

Init ==
    /\ queue = <<>>
    /\ waking = [p \in Projects |-> FALSE] /\ held = [p \in Projects |-> FALSE]
    /\ attached = [p \in Projects |-> FALSE] /\ built = [p \in Projects |-> FALSE]
    /\ lock = "free" /\ loop = "idle" /\ stage = "check"
    /\ rpc = [p \in Projects |-> "idle"]

\* Queue.offerUnsafe on a sliding queue: when full, the oldest entry is dropped.
Offer(q, p) == IF Len(q) < K THEN Append(q, p) ELSE Append(Tail(q), p)

\* deliver(): one synchronous JS step. Attached -> send; else hold and wake once.
EventArrives(p) ==
    /\ ~attached[p]
    /\ held' = [held EXCEPT ![p] = TRUE]
    /\ IF ~waking[p]
         THEN /\ waking' = [waking EXCEPT ![p] = TRUE]
              /\ queue' = Offer(queue, p)
         ELSE UNCHANGED <<waking, queue>>
    /\ UNCHANGED <<attached, built, lock, loop, stage, rpc>>

\* Stream.runForEach over Stream.fromQueue(wakes): one open at a time.
LoopTakes ==
    /\ loop = "idle" /\ queue # <<>>
    /\ loop' = Head(queue) /\ queue' = Tail(queue) /\ stage' = "check"
    /\ UNCHANGED <<waking, held, attached, built, lock, rpc>>

\* A wake open that fails: missing folder / storage prep (open's refuse), a failed
\* generation build, or startProject failing before sseStream.connectEffect. The
\* wake loop's catchCause logs it; nothing resets entry.waking.
Fail ==
    /\ waking' = IF ResetOnFail THEN [waking EXCEPT ![loop] = FALSE] ELSE waking
    /\ loop' = "idle" /\ stage' = "check"
    /\ UNCHANGED <<queue, held, attached, built, rpc>>

OpenFailsEarly ==
    /\ Failures /\ loop # "idle" /\ stage \in {"check", "start"}
    /\ Fail /\ UNCHANGED lock

\* open passes its folder and storage checks and calls forProject -> generation.
LoopChecks ==
    /\ loop # "idle" /\ stage = "check"
    /\ stage' = "gen"
    /\ UNCHANGED <<queue, waking, held, attached, built, lock, loop, rpc>>

\* generation(): lock.withPermits(1) wraps even the existing-entry fast path.
LoopEntersGeneration ==
    /\ loop # "idle" /\ stage = "gen" /\ lock = "free"
    /\ IF built[loop]
         THEN stage' = "start" /\ UNCHANGED lock
         ELSE stage' = "build" /\ lock' = loop
    /\ UNCHANGED <<queue, waking, held, attached, built, loop, rpc>>

\* scope.acquire(Layer.build(persistence), ...) finishes; generations.set; lock released.
BuildFinishes ==
    /\ loop # "idle" /\ stage = "build"
    /\ built' = [built EXCEPT ![loop] = TRUE] /\ lock' = "free" /\ stage' = "start"
    /\ UNCHANGED <<queue, waking, held, attached, loop, rpc>>

BuildFails ==
    /\ Failures /\ loop # "idle" /\ stage = "build"
    /\ lock' = "free" /\ Fail

\* startProject -> sseStream.connectEffect -> streams.attach: waking = false, held flushed.
StartAttaches ==
    /\ loop # "idle" /\ stage = "start"
    /\ attached' = [attached EXCEPT ![loop] = TRUE]
    /\ waking' = [waking EXCEPT ![loop] = FALSE]
    /\ held' = [held EXCEPT ![loop] = FALSE]
    /\ loop' = "idle" /\ stage' = "check"
    /\ UNCHANGED <<queue, built, lock, rpc>>

\* close(), or a start failing after connect: the start scope's finalizer detaches.
Detaches(p) ==
    /\ attached[p]
    /\ attached' = [attached EXCEPT ![p] = FALSE]
    /\ UNCHANGED <<queue, waking, held, built, lock, loop, stage, rpc>>

\* A browser RPC for an already-open project calls forProject -> generation.
RpcArrives(p) ==
    /\ built[p] /\ rpc[p] = "idle"
    /\ rpc' = [rpc EXCEPT ![p] = "waiting"]
    /\ UNCHANGED <<queue, waking, held, attached, built, lock, loop, stage>>

RpcServed(p) ==
    /\ rpc[p] = "waiting" /\ lock = "free"
    /\ rpc' = [rpc EXCEPT ![p] = "idle"]
    /\ UNCHANGED <<queue, waking, held, attached, built, lock, loop, stage>>

Next ==
    \/ \E p \in Projects : EventArrives(p) \/ Detaches(p) \/ RpcArrives(p) \/ RpcServed(p)
    \/ LoopTakes \/ LoopChecks \/ LoopEntersGeneration \/ BuildFinishes \/ StartAttaches
    \/ OpenFailsEarly \/ BuildFails

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* A project marked waking is queued or being opened; otherwise no later event
\* wakes it again and its held events sit until a browser opens it.
WakeNotLost == \A p \in Projects : waking[p] => InQueue(p) \/ loop = p


\* Each project is queued at most once (the `waking` dedupe).
QueueNoDuplicates == \A i, j \in 1..Len(queue) : i # j => queue[i] # queue[j]

\* A browser RPC for an open project never waits behind another project's build.
NoCrossProjectWait ==
    \A p \in Projects : rpc[p] = "waiting" => lock \in {"free", p}
=============================================================================
