---------------------------- MODULE PermissionAnswer ----------------------------
(***************************************************************************)
(* One permission prompt from a runner-backed Claude session, from the ask *)
(* to the provider's answer. Who can settle it: the browser (through the   *)
(* orchestration engine), the Run Ledger alarm at the permission timeout,  *)
(* and the daemon's own interaction fiber when it exits. The runner        *)
(* process survives a daemon restart and reattaches.                       *)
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
    mem,          \* PendingInteractionService `handles` Ref entry: "absent" | "live"
    waiter,       \* the entry's daemon-side Deferred: "none" | "open" | "allow" | "reject"
    fiber,        \* daemon interaction fiber running ProjectEventSink.requestPermission
    exitDecision, \* decision the fiber's onExit records
    exitSaw,      \* pending_approvals status that ingestion read before its write
    runner,       \* runner-side Deferred = what the provider received: "none" | "open" | "allow" | "reject" | "aborted"
    runnerEntry,  \* runner-sink-bindings.ts `permissions` map still holds the request
    toDaemon,     \* ordered runner output frames: "request" | "resolve-allow" | "resolve-reject" | "cancel"
    restarts,
    alarm         \* the prompt's Run Ledger timeout deadline: "armed" | "fired" (it fires once)

vars == << row, first, outbox, browser, mem, waiter, fiber, exitDecision, exitSaw,
           runner, runnerEntry, toDaemon, restarts, alarm >>

Init ==
    /\ row = "none" /\ first = "none" /\ outbox = "empty" /\ browser = "idle"
    /\ mem = "absent" /\ waiter = "none" /\ fiber = "none"
    /\ exitDecision = "none" /\ exitSaw = "none"
    /\ runner = "none" /\ runnerEntry = FALSE /\ toDaemon = << >> /\ restarts = 0
    /\ alarm = "armed"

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
    /\ UNCHANGED << row, first, outbox, browser, mem, waiter, fiber, exitDecision,
                    exitSaw, restarts, alarm >>

\* The turn is stopped: Claude's abort (claude/claude-permission-service.ts) interrupts the runner's await
ProviderAborts ==
    /\ runner = "open"
    /\ runner' = "aborted"
    /\ UNCHANGED << row, first, outbox, browser, mem, waiter, fiber, exitDecision,
                    exitSaw, runnerEntry, toDaemon, restarts, alarm >>

\* sink.requestPermission Effect.ensuring: permissions.delete, emit "cancel-interaction"
RunnerReleases ==
    /\ runnerEntry /\ runner \notin {"none", "open"}
    /\ runnerEntry' = FALSE
    /\ toDaemon' = Append(toDaemon, "cancel")
    /\ UNCHANGED << row, first, outbox, browser, mem, waiter, fiber, exitDecision,
                    exitSaw, runner, restarts, alarm >>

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
    /\ UNCHANGED << row, first, browser, mem, waiter, fiber, exitDecision,
                    exitSaw, runnerEntry, restarts, alarm >>

-----------------------------------------------------------------------------
(* Daemon: runner output handling and the interaction fiber *)

\* runner-provider-instance.ts output "permission-request": FiberMap.run(interactionFibers, sink.requestPermission)
DaemonStartsAsk ==
    /\ toDaemon # << >> /\ Head(toDaemon) = "request" /\ fiber = "none"
    /\ toDaemon' = Tail(toDaemon)
    /\ fiber' = "asking"
    /\ UNCHANGED << row, first, outbox, browser, mem, waiter, exitDecision,
                    exitSaw, runner, runnerEntry, restarts, alarm >>

\* project-event-sink.ts recordInteraction("permission.asked") -> ProviderRuntimeIngestion commit.
\* A redelivered ask (the row already exists) appends nothing.
AskCommits ==
    /\ fiber = "asking"
    /\ row' = IF row = "none" THEN "pending" ELSE row
    /\ fiber' = "registering"
    /\ UNCHANGED << first, outbox, browser, mem, waiter, exitDecision, exitSaw,
                    runner, runnerEntry, toDaemon, restarts, alarm >>

\* ingestion afterCommit -> onPrompt -> PendingInteractionService.beginPermissionRequest
\* (registers a handle: kind, sessionId and its waiter). Runs after the write lock is released.
AskRegisters ==
    /\ fiber = "registering"
    /\ mem' = "live" /\ waiter' = "open"
    /\ fiber' = "awaiting"
    /\ UNCHANGED << row, first, outbox, browser, exitDecision, exitSaw,
                    runner, runnerEntry, toDaemon, restarts, alarm >>

\* Deferred.await returns in ProjectEventSink.requestPermission; its onExit begins
DaemonFiberWakes ==
    /\ fiber = "awaiting" /\ waiter \in Decisions
    /\ fiber' = "exitRead"
    /\ exitDecision' = waiter
    /\ UNCHANGED << row, first, outbox, browser, mem, waiter, exitSaw,
                    runner, runnerEntry, toDaemon, restarts, alarm >>

\* output "resolve-permission" -> ProjectEventSink.resolvePermission -> resolvePermissionRequest
\* (`take`, a Ref.modify that deletes the entry, then Deferred.succeed). Break "delete-only"
\* drops that Deferred.succeed: the entry goes and its waiter is never completed. No code path
\* deletes a permission entry without completing it since markPermissionReplied went (5dwwx.48).
DaemonGetsResolve ==
    /\ toDaemon # << >> /\ Head(toDaemon) \in {"resolve-allow", "resolve-reject"}
    /\ LET d == IF Head(toDaemon) = "resolve-allow" THEN "allow" ELSE "reject" IN
       /\ toDaemon' = Tail(toDaemon)
       /\ mem' = "absent"
       /\ waiter' = IF mem = "live" /\ waiter = "open" /\ Break # "delete-only" THEN d ELSE waiter
    /\ UNCHANGED << row, first, outbox, browser, fiber, exitDecision, exitSaw,
                    runner, runnerEntry, restarts, alarm >>

\* output "cancel-interaction" -> FiberMap.remove(interactionFibers) interrupts the fiber and waits
\* for it. An uninterruptible commit/afterCommit ("registering") or a running onExit finishes first.
\* onExit on interrupt: resolvePermissionRequest(conduitId, reject) succeeds the waiter.
DaemonGetsCancel ==
    /\ toDaemon # << >> /\ Head(toDaemon) = "cancel"
    /\ fiber \notin {"registering", "exitRead", "exitCommit"}
    /\ toDaemon' = Tail(toDaemon)
    /\ CASE fiber = "awaiting" ->
              /\ fiber' = "exitRead" /\ exitDecision' = "reject"
              /\ mem' = "absent"
              /\ waiter' = IF mem = "live" /\ waiter = "open" THEN "reject" ELSE waiter
         [] fiber = "asking" ->
              \* interrupted before the ask committed: no conduitId, nothing durable to resolve
              /\ fiber' = "done"
              /\ UNCHANGED << exitDecision, mem, waiter >>
         [] OTHER -> UNCHANGED << fiber, exitDecision, mem, waiter >>
    /\ UNCHANGED << row, first, outbox, browser, exitSaw, runner, runnerEntry, restarts, alarm >>

\* onExit recordInteraction("permission.resolved") -> ProviderRuntimeIngestion.ingestBatch reads
\* `stored.status` with plain sql, outside commitAndSignal.write
\* (domain/project-services/Services/provider-runtime-ingestion-service.ts).
ExitReads ==
    /\ fiber = "exitRead"
    /\ exitSaw' = row
    /\ fiber' = "exitCommit"
    /\ UNCHANGED << row, first, outbox, browser, mem, waiter, exitDecision,
                    runner, runnerEntry, toDaemon, restarts, alarm >>

\* commitAndSignal.write appends permission.resolved unless that read saw the row resolved
\* (`redelivered`); the projector UPDATE has no status = 'pending' guard.
ExitCommits ==
    /\ fiber = "exitCommit"
    /\ IF \/ exitSaw = "pending" /\ (~Fix \/ row = "pending")
          \/ Break = "ingest-redelivered" /\ exitSaw # "none"
         THEN Resolve(exitDecision)
         ELSE UNCHANGED << row, first >>
    /\ fiber' = "done"
    /\ UNCHANGED << outbox, browser, mem, waiter, exitDecision, exitSaw,
                    runner, runnerEntry, toDaemon, restarts, alarm >>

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
    /\ UNCHANGED << mem, waiter, fiber, exitDecision, exitSaw,
                    runner, runnerEntry, toDaemon, restarts, alarm >>

-----------------------------------------------------------------------------
(* Permission timeout: the Run Ledger alarm, domain/persistence/Services/run-ledger-scheduler.ts *)

\* At the prompt's deadline (provider/run-ledger/run-ledger-decider.ts permissionTimeouts; any
\* answer closes it) the scheduler's one commit.write appends evidence.alarm_fired, then
\* answerTimedOutPermissions: ledgerTimedOutPermissions (persistence/effect/run-ledger-store.ts)
\* reads pending_approvals status = 'pending' in that write, appends permission.resolved reject
\* (source permission-timeout), and enqueueCommittedControlAnswers writes the outbox row.
\* It reads no daemon memory and fails no waiter: the delivered answer settles both waiters.
\* A clock step, like a person's answer: the deadline is minutes after the ask, so it is not
\* in Internal, and a state waiting only on it is at rest. Break "timeout-pending" drops both
\* guards that keep it off a settled prompt: the SQL status read and the deadline closing.
AlarmAnswers ==
    /\ alarm = "armed"
    /\ row = "pending" \/ (Break = "timeout-pending" /\ row # "none")
    /\ alarm' = "fired"
    /\ Resolve("reject") /\ outbox' = "reject"
    /\ UNCHANGED << browser, mem, waiter, fiber, exitDecision, exitSaw,
                    runner, runnerEntry, toDaemon, restarts >>

-----------------------------------------------------------------------------
(* Daemon restart. The event store, the outbox, the Run Ledger and its alarm, and the runner
   survive; memory does not. domain/daemon/Layers/project-startup.ts restores no interaction
   (5dwwx.48 removed the question restores), so no permission entry returns until the reattached runner replays its open request.
   - A request frame is acknowledged by the receipt its ask commits with (runner-connection.ts).
   - runner-spool.ts `attach` resends unacknowledged frames, so a queued "cancel" survives.
   - runner-spool.ts drops a request from `pendingInteractions` on cancel-interaction, and
     runner-starter.ts resends only `hello.pendingOutputs`: an open request is asked again
     (through runner-event-sink.ts makeRecoveredEventSink), a withdrawn one is not. *)
DaemonRestarts ==
    /\ restarts < MaxRestarts
    /\ restarts' = restarts + 1
    /\ mem' = "absent" /\ waiter' = "none" /\ fiber' = "none"
    /\ exitDecision' = "none" /\ exitSaw' = "none"
    /\ LET kept == SelectSeq(toDaemon, LAMBDA f : f # "request") IN
       toDaemon' = IF runnerEntry /\ runner = "open" THEN << "request" >> \o kept ELSE kept
    /\ UNCHANGED << row, first, outbox, browser, runner, runnerEntry, alarm >>

-----------------------------------------------------------------------------

Internal ==
    \/ RunnerReleases \/ OutboxDelivers
    \/ DaemonStartsAsk \/ AskCommits \/ AskRegisters \/ DaemonFiberWakes
    \/ DaemonGetsResolve \/ DaemonGetsCancel \/ ExitReads \/ ExitCommits

\* Nothing is left to happen but people and the clock: the user answering, the turn being
\* stopped, or the permission timeout.
Quiet == ~ENABLED Internal

Done == Quiet /\ UNCHANGED vars

Next ==
    \/ RunnerAsks \/ ProviderAborts \/ RunnerReleases \/ OutboxDelivers
    \/ DaemonStartsAsk \/ AskCommits \/ AskRegisters \/ DaemonFiberWakes
    \/ DaemonGetsResolve \/ DaemonGetsCancel \/ ExitReads \/ ExitCommits
    \/ BrowserAnswers
    \/ AlarmAnswers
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
    /\ waiter \in {"none", "open"} \cup Decisions
    /\ fiber \in {"none", "asking", "registering", "awaiting", "exitRead", "exitCommit", "done"}
    /\ runner \in {"none", "open", "aborted"} \cup Decisions
    /\ alarm \in {"armed", "fired"}

\* Exactly one answer wins: once the card is settled its decision never changes,
\* and an answer the browser was told was accepted is the one that stands.
OneAnswerWins ==
    /\ row \in Decisions => row = first
    /\ browser = "accepted" => first = "allow"

\* The provider never acts on an answer other than the one that won; a late answer
\* after a timeout or a stop never reaches it as a second answer.
ProviderGetsWinningAnswer ==
    runner \in Decisions => runner = first

\* Once the prompt is settled and nothing else is in flight, no waiter is left open:
\* not the daemon's, not the provider's, and no live entry lingers in memory.
NoWaiterLeftHanging ==
    (Quiet /\ row \in Decisions) =>
        /\ waiter # "open"
        /\ runner # "open"
        /\ mem = "absent"

\* At rest, including after a daemon restart, a card is shown exactly while the provider
\* waits, and the daemon holds a live entry for it (so the delivered answer settles its waiter).
PromptSurvivesRestart ==
    Quiet =>
        /\ (row = "pending") <=> (runner = "open")
        /\ (row = "pending") => (mem = "live" /\ fiber = "awaiting")
=============================================================================
