---------------------------- MODULE PermissionAnswer ----------------------------
(***************************************************************************)
(* One permission prompt from a runner-backed Claude session, from the ask *)
(* to the provider's answer. Who can settle it: the browser (through the   *)
(* orchestration engine), the permission timeout loop, and the daemon's    *)
(* own interaction fiber when it exits. The runner process survives a      *)
(* daemon restart and reattaches.                                          *)
(*                                                                         *)
(* Every action names the code it models. Paths are under src/lib/.        *)
(* Fix = TRUE models a candidate fix for the ingestion finding: the        *)
(* resolution commit re-checks status = 'pending' inside its write.        *)
(* Break names a scratch break of one real guard; "none" is the code.      *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS MaxRestarts, Fix, Break

Decisions == {"allow", "reject"}

VARIABLES
    row,          \* pending_approvals row (persistence/effect/projectors-effect.ts makeApprovalProjector): "none" | "pending" | "allow" | "reject"
    first,        \* decision of the first committed permission.resolved: "none" | "allow" | "reject"
    outbox,       \* resolve_permission control outbox row: "empty" | "allow" | "reject" | "done"
    browser,      \* handlers/permissions.ts handlePermissionResponse outcome: "idle" | "accepted" | "refused"
    mem,          \* PendingInteractionService `permissions` Ref entry: "absent" | "live"
    gen,          \* identity of the live entry (the object takeTimedOutPermissions compares with ===)
    waiter,       \* the entry's daemon-side Deferred: "none" | "open" | "allow" | "reject" | "failed"
    fiber,        \* daemon interaction fiber running ProjectEventSink.requestPermission
    exitDecision, \* decision the fiber's onExit records
    exitSaw,      \* pending_approvals status that ingestion read before its write
    exitFailed,   \* the fiber failed (not interrupted), so FiberMap onExit sends interaction-failed
    timeout,      \* takeTimedOutPermissions phase: "idle" | "snapped" | "committed" | "removed"
    snapGen,      \* entry identity captured by the timeout snapshot
    runner,       \* runner-side Deferred = what the provider received: "none" | "open" | "allow" | "reject" | "failed" | "aborted"
    runnerEntry,  \* runner-sink-bindings.ts `permissions` map still holds the request
    toDaemon,     \* ordered runner output frames: "request" | "resolve-allow" | "resolve-reject" | "cancel"
    failToRunner, \* interaction-failed command in flight to the runner
    restarts

vars == << row, first, outbox, browser, mem, gen, waiter, fiber, exitDecision,
           exitSaw, exitFailed, timeout, snapGen, runner, runnerEntry, toDaemon,
           failToRunner, restarts >>

Init ==
    /\ row = "none" /\ first = "none" /\ outbox = "empty" /\ browser = "idle"
    /\ mem = "absent" /\ gen = 0 /\ waiter = "none" /\ fiber = "none"
    /\ exitDecision = "none" /\ exitSaw = "none" /\ exitFailed = FALSE
    /\ timeout = "idle" /\ snapGen = 0
    /\ runner = "none" /\ runnerEntry = FALSE /\ toDaemon = << >>
    /\ failToRunner = FALSE /\ restarts = 0

\* A committed permission.resolved: the projector UPDATE sets status and decision unguarded.
Resolve(d) == /\ row' = d
              /\ first' = IF first = "none" THEN d ELSE first

-----------------------------------------------------------------------------
(* Runner process *)

\* provider/runner/runner-sink-bindings.ts sink.requestPermission:
\* Deferred.make, permissions.set, emit "permission-request", Deferred.await
RunnerAsks ==
    /\ runner = "none"
    /\ runner' = "open" /\ runnerEntry' = TRUE
    /\ toDaemon' = Append(toDaemon, "request")
    /\ UNCHANGED << row, first, outbox, browser, mem, gen, waiter, fiber, exitDecision,
                    exitSaw, exitFailed, timeout, snapGen, failToRunner, restarts >>

\* The turn is stopped: Claude's abort (claude/claude-permission-service.ts) interrupts the runner's await
ProviderAborts ==
    /\ runner = "open"
    /\ runner' = "aborted"
    /\ UNCHANGED << row, first, outbox, browser, mem, gen, waiter, fiber, exitDecision,
                    exitSaw, exitFailed, timeout, snapGen, runnerEntry, toDaemon, failToRunner, restarts >>

\* sink.requestPermission Effect.ensuring: permissions.delete, emit "cancel-interaction"
RunnerReleases ==
    /\ runnerEntry /\ runner \notin {"none", "open"}
    /\ runnerEntry' = FALSE
    /\ toDaemon' = Append(toDaemon, "cancel")
    /\ UNCHANGED << row, first, outbox, browser, mem, gen, waiter, fiber, exitDecision,
                    exitSaw, exitFailed, timeout, snapGen, runner, failToRunner, restarts >>

\* RunnerSinkBindings.settle "interaction-failed": Deferred.fail if the request is still held
RunnerSettlesFailure ==
    /\ failToRunner
    /\ failToRunner' = FALSE
    /\ runner' = IF runnerEntry /\ runner = "open" THEN "failed" ELSE runner
    /\ UNCHANGED << row, first, outbox, browser, mem, gen, waiter, fiber, exitDecision,
                    exitSaw, exitFailed, timeout, snapGen, runnerEntry, toDaemon, restarts >>

\* Control outbox reactor -> runner-provider-instance.ts resolvePermissionEffect -> runner
\* RunnerSinkBindings.resolvePermission: if permissions.has(id), emit "resolve-permission" then
\* Deferred.succeed; otherwise return false (a late answer is dropped).
OutboxDelivers ==
    /\ outbox \in Decisions
    /\ outbox' = "done"
    /\ IF runnerEntry
         THEN /\ toDaemon' = Append(toDaemon, "resolve-" \o outbox)
              /\ runner' = IF runner = "open" THEN outbox ELSE runner
         ELSE UNCHANGED << toDaemon, runner >>
    /\ UNCHANGED << row, first, browser, mem, gen, waiter, fiber, exitDecision,
                    exitSaw, exitFailed, timeout, snapGen, runnerEntry, failToRunner, restarts >>

-----------------------------------------------------------------------------
(* Daemon: runner output handling and the interaction fiber *)

\* runner-provider-instance.ts output "permission-request": FiberMap.run(interactionFibers, sink.requestPermission)
DaemonStartsAsk ==
    /\ toDaemon # << >> /\ Head(toDaemon) = "request" /\ fiber = "none"
    /\ toDaemon' = Tail(toDaemon)
    /\ fiber' = "asking"
    /\ UNCHANGED << row, first, outbox, browser, mem, gen, waiter, exitDecision,
                    exitSaw, exitFailed, timeout, snapGen, runner, runnerEntry, failToRunner, restarts >>

\* project-event-sink.ts recordInteraction("permission.asked") -> ProviderRuntimeIngestion commit.
\* A redelivered ask (the row already exists) appends nothing.
AskCommits ==
    /\ fiber = "asking"
    /\ row' = IF row = "none" THEN "pending" ELSE row
    /\ fiber' = "registering"
    /\ UNCHANGED << first, outbox, browser, mem, gen, waiter, exitDecision, exitSaw, exitFailed,
                    timeout, snapGen, runner, runnerEntry, toDaemon, failToRunner, restarts >>

\* ingestion afterCommit -> onPrompt -> PendingInteractionService.beginPermissionRequest
\* (stores a new entry with a waiter). Runs after the write lock is released.
AskRegisters ==
    /\ fiber = "registering"
    /\ mem' = "live" /\ gen' = gen + 1 /\ waiter' = "open"
    /\ fiber' = "awaiting"
    /\ UNCHANGED << row, first, outbox, browser, exitDecision, exitSaw, exitFailed,
                    timeout, snapGen, runner, runnerEntry, toDaemon, failToRunner, restarts >>

\* Deferred.await returns in ProjectEventSink.requestPermission; its onExit begins
DaemonFiberWakes ==
    /\ fiber = "awaiting" /\ waiter \in {"allow", "reject", "failed"}
    /\ fiber' = "exitRead"
    /\ exitDecision' = IF waiter = "failed" THEN "reject" ELSE waiter
    /\ exitFailed' = (waiter = "failed")
    /\ UNCHANGED << row, first, outbox, browser, mem, gen, waiter, exitSaw,
                    timeout, snapGen, runner, runnerEntry, toDaemon, failToRunner, restarts >>

\* output "resolve-permission" -> ProjectEventSink.resolvePermission -> resolvePermissionRequest
\* (Ref.modify take-and-delete, then Deferred.succeed). Break "delete-only" stands for
\* markPermissionReplied here: it deletes the entry and never completes its waiter.
DaemonGetsResolve ==
    /\ toDaemon # << >> /\ Head(toDaemon) \in {"resolve-allow", "resolve-reject"}
    /\ LET d == IF Head(toDaemon) = "resolve-allow" THEN "allow" ELSE "reject" IN
       /\ toDaemon' = Tail(toDaemon)
       /\ mem' = "absent"
       /\ waiter' = IF mem = "live" /\ waiter = "open" /\ Break # "delete-only" THEN d ELSE waiter
    /\ UNCHANGED << row, first, outbox, browser, gen, fiber, exitDecision, exitSaw, exitFailed,
                    timeout, snapGen, runner, runnerEntry, failToRunner, restarts >>

\* output "cancel-interaction" -> FiberMap.remove(interactionFibers) interrupts the fiber and waits
\* for it. An uninterruptible commit/afterCommit ("registering") or a running onExit finishes first.
\* onExit on failure: resolvePermissionRequest(conduitId, reject) succeeds the waiter.
DaemonGetsCancel ==
    /\ toDaemon # << >> /\ Head(toDaemon) = "cancel"
    /\ fiber \notin {"registering", "exitRead", "exitCommit"}
    /\ toDaemon' = Tail(toDaemon)
    /\ CASE fiber = "awaiting" ->
              /\ fiber' = "exitRead" /\ exitDecision' = "reject" /\ exitFailed' = FALSE
              /\ mem' = "absent"
              /\ waiter' = IF mem = "live" /\ waiter = "open" THEN "reject" ELSE waiter
         [] fiber = "asking" ->
              \* interrupted before the ask committed: no conduitId, nothing durable to resolve
              /\ fiber' = "done"
              /\ UNCHANGED << exitDecision, exitFailed, mem, waiter >>
         [] OTHER -> UNCHANGED << fiber, exitDecision, exitFailed, mem, waiter >>
    /\ UNCHANGED << row, first, outbox, browser, gen, exitSaw, timeout, snapGen,
                    runner, runnerEntry, failToRunner, restarts >>

\* onExit recordInteraction("permission.resolved") -> ProviderRuntimeIngestion.ingestBatch reads
\* `stored.status` with plain sql, outside commitAndSignal.write
\* (domain/project-services/Services/provider-runtime-ingestion-service.ts).
ExitReads ==
    /\ fiber = "exitRead"
    /\ exitSaw' = row
    /\ fiber' = "exitCommit"
    /\ UNCHANGED << row, first, outbox, browser, mem, gen, waiter, exitDecision, exitFailed,
                    timeout, snapGen, runner, runnerEntry, toDaemon, failToRunner, restarts >>

\* commitAndSignal.write appends permission.resolved unless that read saw the row resolved
\* (`redelivered`); the projector UPDATE has no status = 'pending' guard. Then the FiberMap onExit
\* sends interaction-failed for a non-interrupt failure.
ExitCommits ==
    /\ fiber = "exitCommit"
    /\ IF \/ exitSaw = "pending" /\ (~Fix \/ row = "pending")
          \/ Break = "ingest-redelivered" /\ exitSaw # "none"
         THEN Resolve(exitDecision)
         ELSE UNCHANGED << row, first >>
    /\ failToRunner' = (failToRunner \/ exitFailed)
    /\ fiber' = "done"
    /\ UNCHANGED << outbox, browser, mem, gen, waiter, exitDecision, exitSaw, exitFailed,
                    timeout, snapGen, runner, runnerEntry, toDaemon, restarts >>

-----------------------------------------------------------------------------
(* Browser answer through the orchestration engine *)

\* handlePermissionResponse -> engine.dispatchEffect(resolve_permission). Admission
\* (provider/orchestration-engine.ts) runs in one write transaction: SELECT ... status = 'pending'
\* AND provider_process_id = ...; commitControl writes the outbox row and the receipt, and
\* orchestration-command-commit.ts appends permission.resolved.
BrowserAnswers ==
    /\ browser = "idle" /\ row # "none"
    /\ IF row = "pending" \/ Break = "admission"
         THEN /\ Resolve("allow") /\ outbox' = "allow" /\ browser' = "accepted"
         ELSE /\ browser' = "refused" /\ UNCHANGED << row, first, outbox >>
    /\ UNCHANGED << mem, gen, waiter, fiber, exitDecision, exitSaw, exitFailed,
                    timeout, snapGen, runner, runnerEntry, toDaemon, failToRunner, restarts >>

-----------------------------------------------------------------------------
(* Permission timeout loop: domain/daemon/Layers/permission-timeout-layer.ts ->
   PendingInteractionService.takeTimedOutPermissions *)

\* T1: Ref.get snapshot, filter by age (any live entry may be old enough)
TimeoutSnapshots ==
    /\ timeout = "idle" /\ mem = "live"
    /\ timeout' = "snapped" /\ snapGen' = gen
    /\ UNCHANGED << row, first, outbox, browser, mem, gen, waiter, fiber, exitDecision, exitSaw,
                    exitFailed, runner, runnerEntry, toDaemon, failToRunner, restarts >>

\* T2: commit.write { SELECT status = 'pending'; current.get(id) === entry; append
\* permission.resolved reject (source permission-timeout); enqueueCommittedControlAnswers }
TimeoutCommits ==
    /\ timeout = "snapped"
    /\ IF (row = "pending" \/ (Break = "timeout-pending" /\ row # "none")) /\ mem = "live" /\ gen = snapGen
         THEN /\ Resolve("reject") /\ outbox' = "reject" /\ timeout' = "committed"
         ELSE /\ timeout' = "idle" /\ UNCHANGED << row, first, outbox >>
    /\ UNCHANGED << browser, mem, gen, waiter, fiber, exitDecision, exitSaw, exitFailed,
                    snapGen, runner, runnerEntry, toDaemon, failToRunner, restarts >>

\* T3: Ref.modify deletes the entry only if current.get(id) === entry
TimeoutRemoves ==
    /\ timeout = "committed"
    /\ IF mem = "live" /\ gen = snapGen
         THEN /\ mem' = "absent" /\ timeout' = "removed"
         ELSE /\ timeout' = "idle" /\ UNCHANGED mem
    /\ UNCHANGED << row, first, outbox, browser, gen, waiter, fiber, exitDecision, exitSaw,
                    exitFailed, snapGen, runner, runnerEntry, toDaemon, failToRunner, restarts >>

\* T4: Deferred.fail(entry.waiter, PendingInteractionCancelled)
TimeoutFailsWaiter ==
    /\ timeout = "removed"
    /\ waiter' = IF waiter = "open" THEN "failed" ELSE waiter
    /\ timeout' = "idle"
    /\ UNCHANGED << row, first, outbox, browser, mem, gen, fiber, exitDecision, exitSaw,
                    exitFailed, snapGen, runner, runnerEntry, toDaemon, failToRunner, restarts >>

-----------------------------------------------------------------------------
(* Daemon restart. The event store, the outbox and the runner survive; memory does not.
   domain/daemon/Layers/project-startup.ts restores questions only, so no permission entry
   returns until the reattached runner replays its open request.
   - A request frame is acknowledged by the receipt its ask commits with (runner-connection.ts).
   - runner-spool.ts `attach` resends unacknowledged frames, so a queued "cancel" survives.
   - runner-spool.ts drops a request from `pendingInteractions` on cancel-interaction, and
     runner-starter.ts resends only `hello.pendingOutputs`: an open request is asked again
     (through runner-event-sink.ts makeRecoveredEventSink), a withdrawn one is not. *)
DaemonRestarts ==
    /\ restarts < MaxRestarts
    /\ restarts' = restarts + 1
    /\ mem' = "absent" /\ waiter' = "none" /\ fiber' = "none" /\ timeout' = "idle"
    /\ exitDecision' = "none" /\ exitSaw' = "none" /\ exitFailed' = FALSE /\ failToRunner' = FALSE
    /\ LET kept == SelectSeq(toDaemon, LAMBDA f : f # "request") IN
       toDaemon' = IF runnerEntry /\ runner = "open" THEN << "request" >> \o kept ELSE kept
    /\ UNCHANGED << row, first, outbox, browser, gen, snapGen, runner, runnerEntry >>

-----------------------------------------------------------------------------

Internal ==
    \/ RunnerReleases \/ RunnerSettlesFailure \/ OutboxDelivers
    \/ DaemonStartsAsk \/ AskCommits \/ AskRegisters \/ DaemonFiberWakes
    \/ DaemonGetsResolve \/ DaemonGetsCancel \/ ExitReads \/ ExitCommits
    \/ TimeoutSnapshots \/ TimeoutCommits \/ TimeoutRemoves \/ TimeoutFailsWaiter

\* Nothing is left to happen but people: the user answering or the turn being stopped.
Quiet == ~ENABLED Internal

Done == Quiet /\ UNCHANGED vars

Next ==
    \/ RunnerAsks \/ ProviderAborts \/ RunnerReleases \/ RunnerSettlesFailure \/ OutboxDelivers
    \/ DaemonStartsAsk \/ AskCommits \/ AskRegisters \/ DaemonFiberWakes
    \/ DaemonGetsResolve \/ DaemonGetsCancel \/ ExitReads \/ ExitCommits
    \/ BrowserAnswers
    \/ TimeoutSnapshots \/ TimeoutCommits \/ TimeoutRemoves \/ TimeoutFailsWaiter
    \/ DaemonRestarts
    \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Rules *)

TypeOK ==
    /\ row \in {"none", "pending"} \cup Decisions
    /\ first \in {"none"} \cup Decisions
    /\ outbox \in {"empty", "done"} \cup Decisions
    /\ browser \in {"idle", "accepted", "refused"}
    /\ mem \in {"absent", "live"}
    /\ waiter \in {"none", "open", "failed"} \cup Decisions
    /\ fiber \in {"none", "asking", "registering", "awaiting", "exitRead", "exitCommit", "done"}
    /\ timeout \in {"idle", "snapped", "committed", "removed"}
    /\ runner \in {"none", "open", "failed", "aborted"} \cup Decisions

\* Exactly one answer wins: once the card is settled its decision never changes,
\* and an answer the browser was told was accepted is the one that stands.
OneAnswerWins ==
    /\ row \in Decisions => row = first
    /\ browser = "accepted" => first = "allow"

\* The provider never acts on an answer other than the one that won; a late answer
\* after a timeout or a stop never reaches it as a second answer.
ProviderGetsWinningAnswer ==
    /\ runner \in Decisions => runner = first
    /\ runner = "failed" => first # "allow"

\* Once the prompt is settled and nothing else is in flight, no waiter is left open:
\* not the daemon's, not the provider's, and no live entry lingers in memory.
NoWaiterLeftHanging ==
    (Quiet /\ row \in Decisions) =>
        /\ waiter # "open"
        /\ runner # "open"
        /\ mem = "absent"

\* At rest, including after a daemon restart, a card is shown exactly while the provider
\* waits, and the daemon holds a live entry for it (so the timeout loop can expire it).
PromptSurvivesRestart ==
    Quiet =>
        /\ (row = "pending") <=> (runner = "open")
        /\ (row = "pending") => (mem = "live" /\ fiber = "awaiting")
=============================================================================
