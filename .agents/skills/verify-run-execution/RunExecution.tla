---------------------------- MODULE RunExecution ----------------------------
(***************************************************************************)
(* One non-send row of provider_command_outbox, its command_receipts row,  *)
(* and the evidence.effect_outcome events written for it, while two        *)
(* reactor fibers, the removed-project sweep and a project's startup       *)
(* recovery race over it inside ONE daemon (no crash).                     *)
(*                                                                         *)
(* R == src/lib/provider/orchestration-side-effect-reactor.ts              *)
(* Every action below is one SQL write inside this.options.write(...) (the *)
(* serialized commit permit) or one in-memory step between writes.         *)
(*                                                                         *)
(* Kind picks which executor the row reaches:                              *)
(*   "control" R:executeControlRow + R:recordControlOutcome. Every new     *)
(*             interrupt_turn / end_session / native_command row (it has a *)
(*             provider_process_id, orchestration-command-commit.ts).      *)
(*   "ledger"  R:runLedgerEffect. probe / stop_task / cancel_request rows  *)
(*             that run-ledger-arm.ts inserts (LEDGER_EFFECT_TYPES).       *)
(*   "legacy"  R:executeRow generic path + R:writeFailure.                 *)
(*             end_session / native_command rows whose                     *)
(*             provider_process_id is NULL (rows from before migration     *)
(*             0078_provider_control_process.sql, or imported).            *)
(*                                                                         *)
(* Guards names each WHERE clause or in-memory check the model relies on.  *)
(* sync-guards.mjs reads them from R and writes the cfg, so deleting one   *)
(* in the code deletes it here.                                            *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Kind,         \* "control" | "ledger" | "legacy"
    Guards,       \* subset of AllGuards present in the code
    MaxAttempts,  \* R:maxControlAttempts (5 in code, 2 here)
    Execs,        \* reactor fibers that can run the row
    LaneExec      \* the fiber that runs it inside R:drainSessionLane (legacy only)

AllGuards == {
    "ClaimStatus",      \* R:markRunning  AND (status = 'pending' OR (status = 'retryable_failed' AND next_attempt_at <= ...))
    "ClaimCas",         \* R:markRunning  AND attempt_count = ${row.attempt_count}
    "ControlOutcome",   \* R:recordControlOutcome  AND (status = 'running' OR ...) AND attempt_count = ${row.attempt_count}
    "LedgerOutcome",    \* R:runLedgerEffect  AND status = 'running' AND attempt_count = ${claimed.attempt_count}
    "RecoverySkipsRun", \* R:prepareRecovery  command_id NOT IN (...this.executingControls)
    "SweepReceipt"      \* R:refuseProjectCommand  UPDATE command_receipts SET status = 'side_effect_failed'
}

ASSUME Kind \in {"control", "ledger", "legacy"} /\ Guards \subseteq AllGuards
ASSUME LaneExec \in Execs

Has(g) == g \in Guards
Terminal == {"completed", "failed", "cancelled"}
OpenRow == {"pending", "running", "retryable_failed"}
HasReceipt == Kind # "ledger"   \* run-ledger-arm.ts inserts ledger rows with no receipt

VARIABLES
    status,     \* provider_command_outbox.status
    attempt,    \* provider_command_outbox.attempt_count
    receipt,    \* command_receipts.status: "requested" | "completed" | "failed" | "none"
    outcomes,   \* evidence.effect_outcome events: <<[n, tag]>>, n = attempt_count (endedRowOutcome)
    ended,      \* history: first terminal status the row reached, or "none"
    delivered,  \* history: provider calls made for this command
    pc,         \* per fiber: idle | picked | calling | returned | exhausting
    snap,       \* per fiber: attempt_count it read (R:nextPendingRequests row)
    mine,       \* per fiber: attempt_count its claim set (R:markRunning RETURNING)
    result,     \* per fiber: provider reply
    held,       \* R:executingControls entry for this command_id: a fiber or "none"
    removed,    \* projectGate(project_key) = "removed"
    sweep,      \* removed-project sweep in R:drain: idle | read
    sweepSnap,  \* attempt_count the sweep's SELECT read
    recovered   \* R:prepareProjectRecovery ran (project-startup.ts)

vars == <<status, attempt, receipt, outcomes, ended, delivered, pc, snap, mine,
          result, held, removed, sweep, sweepSnap, recovered>>
fiber == <<pc, snap, mine, result>>

SetStatus(s) ==
    /\ status' = s
    /\ ended' = IF ended = "none" /\ s \in Terminal THEN s ELSE ended

Outcome(n, tag) == outcomes' = Append(outcomes, [n |-> n, tag |-> tag])

Release(e) == held' = IF held = e THEN "none" ELSE held

Init ==
    /\ status = "pending" /\ attempt = 0
    /\ receipt = IF HasReceipt THEN "requested" ELSE "none"
    /\ outcomes = <<>> /\ ended = "none" /\ delivered = 0
    /\ pc = [e \in Execs |-> "idle"]
    /\ snap = [e \in Execs |-> 0] /\ mine = [e \in Execs |-> 0]
    /\ result = [e \in Execs |-> "none"]
    /\ held = "none" /\ removed = FALSE
    /\ sweep = "idle" /\ sweepSnap = 0 /\ recovered = FALSE

\* R:nextPendingRequests. A ledger row's retry is the decider's new row, so it
\* keeps next_attempt_at NULL and is never due again (R:runLedgerEffect doc).
Due == status = "pending" \/ (status = "retryable_failed" /\ Kind = "legacy")
Exhausted == Kind = "control" /\ status = "running" /\ attempt >= MaxAttempts /\ held = "none"
\* R:withDrainSession: the sweep and LaneExec share the session's lane, and
\* R:nextPendingRequests drops a legacy row whose session is in drainingSessions,
\* so no fiber picks it while the lane is held. The other fiber (R:drain's
\* heldStarts end_session path) runs it without taking the lane.
LaneFree(e) == Kind = "legacy" => sweep = "idle" /\ pc[LaneExec] = "idle"

(* A fiber reads the row as a head and, for a control row, reserves it in
   R:executeControlRow's acquire (returns early when already reserved). *)
FiberPicksRow(e) ==
    /\ pc[e] = "idle" /\ (Due \/ Exhausted) /\ LaneFree(e)
    /\ IF Kind = "control" THEN held = "none" /\ held' = e ELSE UNCHANGED held
    /\ snap' = [snap EXCEPT ![e] = attempt]
    /\ pc' = [pc EXCEPT ![e] = IF Kind = "control" /\ attempt >= MaxAttempts
                                THEN "exhausting" ELSE "picked"]
    /\ UNCHANGED <<status, attempt, receipt, outcomes, ended, delivered, mine,
                   result, removed, sweep, sweepSnap, recovered>>

(* R:markRunning: one UPDATE ... RETURNING; on success the provider call starts. *)
FiberClaimsRow(e) ==
    /\ pc[e] = "picked"
    /\ IF /\ Has("ClaimStatus") => Due
          /\ Has("ClaimCas") => attempt = snap[e]
          /\ attempt < MaxAttempts
       THEN /\ SetStatus("running")
            /\ attempt' = attempt + 1
            /\ mine' = [mine EXCEPT ![e] = attempt + 1]
            /\ delivered' = IF Kind = "legacy" THEN delivered ELSE delivered + 1
            /\ pc' = [pc EXCEPT ![e] = "calling"]
            /\ UNCHANGED held
       ELSE /\ pc' = [pc EXCEPT ![e] = "idle"]
            /\ Release(e)
            /\ UNCHANGED <<status, ended, attempt, mine, delivered>>
    /\ UNCHANGED <<receipt, outcomes, snap, result, removed, sweep, sweepSnap, recovered>>

(* R:runProviderEffect / the ledger instance call returns. A control row's
   failure is never retryable outside resolve_permission/resolve_question.
   A legacy row never reaches the provider: R:runProviderEffect's tail fails
   interrupt_turn with provider_process_gone and every other non-send type
   with UnknownProviderCommandEffect, neither retryable (send-settlement.ts
   classify), so its claim counts no delivery and its reply is always "fail". *)
ProviderReplies(e) ==
    /\ pc[e] = "calling"
    /\ \E r \in CASE Kind = "control" -> {"ok", "fail"}
                  [] Kind = "ledger" -> {"ok", "retry", "fail"}
                  [] OTHER -> {"fail"} :
         result' = [result EXCEPT ![e] = r]
    /\ pc' = [pc EXCEPT ![e] = "returned"]
    /\ UNCHANGED <<status, attempt, receipt, outcomes, ended, delivered, snap,
                   mine, held, removed, sweep, sweepSnap, recovered>>

(* R:recordControlOutcome, one write: guarded row UPDATE, then (only if it
   changed) the receipt UPDATE ... AND status = 'side_effect_requested' and
   endedRowOutcome. Then R:executeControlRow's release. *)
ControlWritesOutcome(e) ==
    /\ Kind = "control" /\ pc[e] = "returned"
    /\ LET ok == result[e] = "ok"
           hit == ~Has("ControlOutcome") \/ (status = "running" /\ attempt = mine[e])
       IN IF hit
          THEN /\ SetStatus(IF ok THEN "completed" ELSE "failed")
               /\ receipt' = IF receipt = "requested"
                             THEN (IF ok THEN "completed" ELSE "failed") ELSE receipt
               /\ Outcome(attempt, IF ok THEN "ok" ELSE "fail")
          ELSE UNCHANGED <<status, ended, receipt, outcomes>>
    /\ pc' = [pc EXCEPT ![e] = "idle"] /\ Release(e)
    /\ UNCHANGED <<attempt, delivered, snap, mine, result, removed, sweep, sweepSnap, recovered>>

(* R:executeControlRow's attempt_count >= maxControlAttempts branch:
   R:recordControlOutcome(exhausted) with no provider call. *)
ControlGivesUp(e) ==
    /\ pc[e] = "exhausting"
    /\ IF ~Has("ControlOutcome") \/
          ((status = "running" \/ status \in {"pending", "retryable_failed"}) /\ attempt = snap[e])
       THEN /\ SetStatus("failed")
            /\ receipt' = IF receipt = "requested" THEN "failed" ELSE receipt
            /\ Outcome(attempt, "fail")
       ELSE UNCHANGED <<status, ended, receipt, outcomes>>
    /\ pc' = [pc EXCEPT ![e] = "idle"] /\ Release(e)
    /\ UNCHANGED <<attempt, delivered, snap, mine, result, removed, sweep, sweepSnap, recovered>>

(* R:runLedgerEffect's single outcome write. *)
LedgerWritesOutcome(e) ==
    /\ Kind = "ledger" /\ pc[e] = "returned"
    /\ IF ~Has("LedgerOutcome") \/ (status = "running" /\ attempt = mine[e])
       THEN /\ SetStatus(CASE result[e] = "ok" -> "completed"
                           [] result[e] = "retry" -> "retryable_failed"
                           [] OTHER -> "failed")
            /\ Outcome(mine[e], result[e])
       ELSE UNCHANGED <<status, ended, outcomes>>
    /\ pc' = [pc EXCEPT ![e] = "idle"]
    /\ UNCHANGED <<attempt, receipt, delivered, snap, mine, result, held, removed,
                   sweep, sweepSnap, recovered>>

(* R:executeRow generic path. Success: R:markCompleted. Failure: if the gate
   now reads removed, R:refuseProjectCommand(row) with the PRE-claim row, whose
   attempt_count guard cannot match, so nothing is written; else R:writeFailure.
   writeFailure matches only request_sequence/project_key and names the row's
   current attempt_count (RETURNING) in its effect_outcome. *)
LegacyWritesOutcome(e) ==
    /\ Kind = "legacy" /\ pc[e] = "returned"
    /\ IF removed
       THEN UNCHANGED <<status, ended, receipt, outcomes>>
       ELSE /\ SetStatus("failed") /\ receipt' = "failed" /\ Outcome(attempt, "fail")
    /\ pc' = [pc EXCEPT ![e] = "idle"]
    /\ UNCHANGED <<attempt, delivered, snap, mine, result, held, removed, sweep,
                   sweepSnap, recovered>>

(* project-registry-service.ts remove: projectGate starts reading "removed". *)
ProjectRemoved ==
    /\ ~removed /\ removed' = TRUE
    /\ UNCHANGED <<status, attempt, receipt, outcomes, ended, delivered, pc, snap,
                   mine, result, held, sweep, sweepSnap, recovered>>

(* R:drain's sweep SELECT (no write), then R:withDrainSession takes the lane. *)
SweepReadsRow ==
    /\ removed /\ sweep = "idle" /\ status \in OpenRow
    /\ Kind = "legacy" => pc[LaneExec] = "idle"
    /\ sweep' = "read" /\ sweepSnap' = attempt
    /\ UNCHANGED <<status, attempt, receipt, outcomes, ended, delivered, pc, snap,
                   mine, result, held, removed, recovered>>

(* R:refuseProjectCommand's write: guarded cancel, effect_outcome, receipt. *)
SweepCancelsRow ==
    /\ sweep = "read" /\ sweep' = "idle"
    /\ IF status \in OpenRow /\ attempt = sweepSnap
       THEN /\ SetStatus("cancelled")
            /\ Outcome(attempt, "cancel")
            /\ receipt' = IF Has("SweepReceipt") /\ receipt \in {"requested", "failed"}
                          THEN "failed" ELSE receipt
       ELSE UNCHANGED <<status, ended, outcomes, receipt>>
    /\ UNCHANGED <<attempt, delivered, pc, snap, mine, result, held, removed,
                   sweepSnap, recovered>>

(* R:prepareProjectRecovery -> R:prepareRecovery, run by project-startup.ts
   when a project's services start after the daemon's first drain. *)
ProjectStartupRecovers ==
    /\ ~recovered /\ recovered' = TRUE
    /\ IF /\ status = "running" /\ attempt < MaxAttempts
          /\ ~(Has("RecoverySkipsRun") /\ Kind = "control" /\ held # "none")
       THEN SetStatus("pending")
       ELSE UNCHANGED <<status, ended>>
    /\ UNCHANGED <<attempt, receipt, outcomes, delivered, pc, snap, mine, result,
                   held, removed, sweep, sweepSnap>>

Done ==
    /\ \A e \in Execs : pc[e] = "idle"
    /\ sweep = "idle"
    /\ UNCHANGED vars

Next ==
    \/ \E e \in Execs : FiberPicksRow(e)
    \/ \E e \in Execs : FiberClaimsRow(e)
    \/ \E e \in Execs : ProviderReplies(e)
    \/ \E e \in Execs : ControlWritesOutcome(e)
    \/ \E e \in Execs : ControlGivesUp(e)
    \/ \E e \in Execs : LedgerWritesOutcome(e)
    \/ \E e \in Execs : LegacyWritesOutcome(e)
    \/ ProjectRemoved
    \/ SweepReadsRow
    \/ SweepCancelsRow
    \/ ProjectStartupRecovers
    \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Rules *)

\* No two fibers have the same command at the provider at once. A legacy
\* claim makes no provider call (see ProviderReplies), so it cannot break this.
OneDeliveryAtATime ==
    Kind # "legacy" => Cardinality({e \in Execs : pc[e] = "calling"}) <= 1

\* Inside one daemon life, the provider sees the command again only after a
\* recorded retryable outcome asked for it.
NoUnaskedRedelivery ==
    delivered <= 1 + Cardinality({i \in DOMAIN outcomes : outcomes[i].tag = "retry"})

\* CONTRACT.md 3.12 (~line 465): a transmission (commandId, n) gets one final
\* effect_outcome. A retryable outcome is not final (transport Retrying{at}), so a
\* later writer that ends the row may name the same n once more.
OneOutcomePerAttempt ==
    \A i, j \in DOMAIN outcomes :
        (i < j /\ outcomes[i].n = outcomes[j].n) => outcomes[i].tag = "retry"

\* A completed, failed or cancelled row is never rewritten to another status.
TerminalStays == ended # "none" => status = ended

\* The receipt a waiter polls (R:durableOutcome) agrees with the row.
ReceiptAgrees ==
    HasReceipt =>
        /\ status = "completed" => receipt = "completed"
        /\ status \in {"failed", "cancelled"} => receipt = "failed"
        /\ status \in OpenRow => receipt = "requested"

TypeOK ==
    /\ status \in OpenRow \cup Terminal
    /\ attempt \in 0..MaxAttempts
    /\ held \in Execs \cup {"none"}
=============================================================================
