---------------------------- MODULE RunExecution ----------------------------
(***************************************************************************)
(* One non-send row of provider_command_outbox, its command_receipts row,  *)
(* and the evidence.effect_outcome events written for it, while two        *)
(* reactor fibers and the removed-project sweep race over it inside ONE    *)
(* daemon (no crash).                                                      *)
(*                                                                         *)
(* R == src/lib/provider/orchestration-side-effect-reactor.ts              *)
(* A == src/lib/persistence/effect/run-ledger-arm.ts                       *)
(* Every action below is one write inside this.options.write(...) (the     *)
(* serialized commit permit) or one in-memory step between writes.         *)
(*                                                                         *)
(* Since 5dwwx.39-.42 the reactor never writes the row's status. A claim   *)
(* (R:markRunning) writes attempt_count + 1 and this reactor's lease; a    *)
(* reporter appends an effect_outcome naming its transmission, and the     *)
(* arm folds it in the same write with A:settleOutboxRow, which alone      *)
(* writes recorded_status and settled_transmission. status is a generated  *)
(* column: running while recorded_status is pending or retryable_failed    *)
(* and attempt_count > settled_transmission (migration 0122). The receipt  *)
(* status is read from the row (COMMAND_RECEIPTS_AS_READ).                 *)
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
(* Guards names each WHERE clause or check the model relies on.            *)
(* sync-guards.mjs reads them from the code and writes the cfg, so         *)
(* deleting one in the code deletes it here.                               *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Kind,         \* "control" | "ledger" | "legacy"
    Guards,       \* subset of AllGuards present in the code
    MaxAttempts,  \* R:maxControlAttempts (5 in code, 2 here)
    Execs,        \* reactor fibers that can run the row
    LaneExec      \* the fiber that runs it inside R:drainSessionLane (legacy only)

AllGuards == {
    "ClaimStatus",         \* R:markRunning  AND (status = 'pending' OR (status = 'retryable_failed' AND next_attempt_at <= ...) OR reclaimable)
    "ClaimCas",            \* R:markRunning  AND attempt_count = ${row.attempt_count}
    "ReclaimForeignLease", \* R:reclaimableControl  lease_owner IS NOT '${lease}' (this reactor's lease)
    "ControlOutcome",      \* R:recordControlOutcome  SELECT 1 AS held ... (status = 'running' OR ...) AND attempt_count = ${row.attempt_count}
    "LedgerOutcome",       \* R:runLedgerEffect  SELECT 1 AS held ... status = 'running' AND attempt_count = ${claimed.attempt_count}
    "RefusalHeld",         \* R:endRefusedRow  SELECT ... attempt_count = ${row.attempt_count} AND status IN (open); if (!control) return false
    "ArmSettles",          \* A:settleOutboxRow  AND attempt_count = transmission AND status open AND (final OR settled_transmission < transmission)
    "ReceiptDerived"       \* orchestration-read-model.ts COMMAND_RECEIPTS_AS_READ, read by R:receiptOutcome
}

ASSUME Kind \in {"control", "ledger", "legacy"} /\ Guards \subseteq AllGuards
ASSUME LaneExec \in Execs

Has(g) == g \in Guards
Terminal == {"completed", "failed", "cancelled"}
OpenRow == {"pending", "running", "retryable_failed"}
HasReceipt == Kind # "ledger"   \* run-ledger-arm.ts inserts ledger rows with no receipt

VARIABLES
    recorded,   \* provider_command_outbox.recorded_status (A:settleOutboxRow is its one writer)
    attempt,    \* provider_command_outbox.attempt_count
    settled,    \* provider_command_outbox.settled_transmission (NULL read as 0)
    outcomes,   \* evidence.effect_outcome events: <<[n, tag]>>, n = the transmission it names
    ended,      \* history: first terminal status the row reached, or "none"
    delivered,  \* history: provider calls made for this command
    lateSend,   \* history: a claim sent the command after its row had ended
    pc,         \* per fiber: idle | picked | calling | returned | exhausting | refusing | failing
    snap,       \* per fiber: attempt_count it read (R:nextPendingRequests row)
    mine,       \* per fiber: attempt_count its claim set (R:markRunning RETURNING)
    result,     \* per fiber: provider reply
    held,       \* R:executingControls entry for this command_id: a fiber or "none"
    removed,    \* projectGate(project_key) = "removed"
    sweep,      \* removed-project sweep in R:drain: idle | read
    sweepSnap   \* attempt_count the sweep's SELECT read

vars == <<recorded, attempt, settled, outcomes, ended, delivered, lateSend, pc, snap,
          mine, result, held, removed, sweep, sweepSnap>>

\* The generated status column (migrations.ts 0122_outbox_running_derived).
Status == IF recorded \in {"pending", "retryable_failed"} /\ attempt > settled
          THEN "running" ELSE recorded

\* The receipt status a waiter polls (R:receiptOutcome). Since 5dwwx.42 nothing
\* writes command_receipts.status after the commit, so without the derivation
\* it reads the commit's side_effect_requested for ever.
Receipt ==
    IF ~HasReceipt THEN "none"
    ELSE IF ~Has("ReceiptDerived") THEN "requested"
    ELSE CASE Status = "completed" -> "completed"
           [] Status \in {"failed", "cancelled"} -> "failed"
           [] OTHER -> "requested"

(* A:settleOutboxRow, run by A:writeOutcomeRow as the arm folds an appended
   effect_outcome for transmission n, in the reporter's write. *)
ArmSettles(n, end) ==
    IF ~Has("ArmSettles") \/
       (attempt = n /\ Status \in OpenRow /\ (end # "retryable_failed" \/ settled < n))
    THEN /\ recorded' = end /\ settled' = n
         /\ ended' = IF ended = "none" /\ end \in Terminal THEN end ELSE ended
    ELSE UNCHANGED <<recorded, settled, ended>>

\* A reporter appends its effect_outcome; the arm writes the row in that write.
Report(n, tag, end) ==
    /\ outcomes' = Append(outcomes, [n |-> n, tag |-> tag])
    /\ ArmSettles(n, end)

Release(e) == held' = IF held = e THEN "none" ELSE held

Init ==
    /\ recorded = "pending" /\ attempt = 0 /\ settled = 0
    /\ outcomes = <<>> /\ ended = "none" /\ delivered = 0 /\ lateSend = FALSE
    /\ pc = [e \in Execs |-> "idle"]
    /\ snap = [e \in Execs |-> 0] /\ mine = [e \in Execs |-> 0]
    /\ result = [e \in Execs |-> "none"]
    /\ held = "none" /\ removed = FALSE
    /\ sweep = "idle" /\ sweepSnap = 0

\* R:reclaimableControl: a non-send row another executor claimed and never
\* settled. The daemon builds one reactor (daemon-orchestration-layer.ts), so
\* every claim in one daemon life writes the same lease and no row this model
\* claims has a foreign lease; without the lease test a running row is
\* claimable again.
Reclaimable == ~Has("ReclaimForeignLease") /\ Status = "running" /\ attempt < MaxAttempts
\* R:nextPendingRequests and R:drain's ledgerEffects. A ledger row's retry is
\* the decider's new row, so it keeps next_attempt_at NULL and is never due
\* again (A:settleOutboxRow writes no next_attempt_at for it).
Due == Status = "pending" \/ (Status = "retryable_failed" /\ Kind = "legacy") \/ Reclaimable
Exhausted == Kind = "control" /\ Status = "running" /\ attempt >= MaxAttempts /\ held = "none"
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
    /\ UNCHANGED <<recorded, attempt, settled, outcomes, ended, delivered, lateSend,
                   mine, result, removed, sweep, sweepSnap>>

(* R:markRunning: one UPDATE ... RETURNING that writes attempt_count + 1 and
   lease_owner, never the status; on success the provider call starts. *)
FiberClaimsRow(e) ==
    /\ pc[e] = "picked"
    /\ IF /\ Has("ClaimStatus") => Due
          /\ Has("ClaimCas") => attempt = snap[e]
          /\ attempt < MaxAttempts
       THEN /\ attempt' = attempt + 1
            /\ mine' = [mine EXCEPT ![e] = attempt + 1]
            /\ delivered' = IF Kind = "legacy" THEN delivered ELSE delivered + 1
            /\ lateSend' = (lateSend \/ (Kind # "legacy" /\ Status \in Terminal))
            /\ pc' = [pc EXCEPT ![e] = "calling"]
            /\ UNCHANGED held
       ELSE /\ pc' = [pc EXCEPT ![e] = "idle"]
            /\ Release(e)
            /\ UNCHANGED <<attempt, mine, delivered, lateSend>>
    /\ UNCHANGED <<recorded, settled, outcomes, ended, snap, result, removed, sweep, sweepSnap>>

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
    /\ UNCHANGED <<recorded, attempt, settled, outcomes, ended, delivered, lateSend,
                   snap, mine, held, removed, sweep, sweepSnap>>

(* R:recordControlOutcome, one write: the held SELECT, then (only if held) the
   receipt's error and the appended outcome the arm folds. Then
   R:executeControlRow's release. *)
ControlWritesOutcome(e) ==
    /\ Kind = "control" /\ pc[e] = "returned"
    /\ IF ~Has("ControlOutcome") \/ (Status = "running" /\ attempt = mine[e])
       THEN IF result[e] = "ok" THEN Report(mine[e], "ok", "completed")
                                ELSE Report(mine[e], "fail", "failed")
       ELSE UNCHANGED <<recorded, settled, ended, outcomes>>
    /\ pc' = [pc EXCEPT ![e] = "idle"] /\ Release(e)
    /\ UNCHANGED <<attempt, delivered, lateSend, snap, mine, result, removed, sweep, sweepSnap>>

(* R:executeControlRow's attempt_count >= maxControlAttempts branch:
   R:recordControlOutcome(exhausted) with no provider call, naming the read row. *)
ControlGivesUp(e) ==
    /\ pc[e] = "exhausting"
    /\ IF ~Has("ControlOutcome") \/
          ((Status = "running" \/ Status \in {"pending", "retryable_failed"}) /\ attempt = snap[e])
       THEN Report(snap[e], "fail", "failed")
       ELSE UNCHANGED <<recorded, settled, ended, outcomes>>
    /\ pc' = [pc EXCEPT ![e] = "idle"] /\ Release(e)
    /\ UNCHANGED <<attempt, delivered, lateSend, snap, mine, result, removed, sweep, sweepSnap>>

(* R:runLedgerEffect's outcome write: the held SELECT, then the outcome. *)
LedgerWritesOutcome(e) ==
    /\ Kind = "ledger" /\ pc[e] = "returned"
    /\ IF ~Has("LedgerOutcome") \/ (Status = "running" /\ attempt = mine[e])
       THEN Report(mine[e], result[e],
                   CASE result[e] = "ok" -> "completed"
                     [] result[e] = "retry" -> "retryable_failed"
                     [] OTHER -> "failed")
       ELSE UNCHANGED <<recorded, settled, ended, outcomes>>
    /\ pc' = [pc EXCEPT ![e] = "idle"]
    /\ UNCHANGED <<attempt, delivered, lateSend, snap, mine, result, held, removed,
                   sweep, sweepSnap>>

(* R:executeRow generic path, after the failed reply: it reads the project
   gate (no write), then in a later write either refuses (removed) or
   calls R:writeFailure. Another write can land between the two. *)
LegacyReadsGate(e) ==
    /\ Kind = "legacy" /\ pc[e] = "returned"
    /\ pc' = [pc EXCEPT ![e] = IF removed THEN "refusing" ELSE "failing"]
    /\ UNCHANGED <<recorded, attempt, settled, outcomes, ended, delivered, lateSend,
                   snap, mine, result, held, removed, sweep, sweepSnap>>

(* R:refuseProjectCommand(row) with the claimed row: the write rereads the
   gate (still removed), then R:endRefusedRow's held SELECT and outcome. *)
LegacyRefuses(e) ==
    /\ pc[e] = "refusing"
    /\ IF ~Has("RefusalHeld") \/ (Status \in OpenRow /\ attempt = mine[e])
       THEN Report(mine[e], "cancel", "cancelled")
       ELSE UNCHANGED <<recorded, settled, ended, outcomes>>
    /\ pc' = [pc EXCEPT ![e] = "idle"]
    /\ UNCHANGED <<attempt, delivered, lateSend, snap, mine, result, held, removed,
                   sweep, sweepSnap>>

(* R:writeFailure: appends a permanent outcome for the claimed transmission
   with no held check; only the arm's own WHERE guards the row. *)
LegacyWritesOutcome(e) ==
    /\ pc[e] = "failing"
    /\ Report(mine[e], "fail", "failed")
    /\ pc' = [pc EXCEPT ![e] = "idle"]
    /\ UNCHANGED <<attempt, delivered, lateSend, snap, mine, result, held, removed,
                   sweep, sweepSnap>>

(* project-registry-service.ts remove: projectGate starts reading "removed". *)
ProjectRemoved ==
    /\ ~removed /\ removed' = TRUE
    /\ UNCHANGED <<recorded, attempt, settled, outcomes, ended, delivered, lateSend,
                   pc, snap, mine, result, held, sweep, sweepSnap>>

(* R:drain's sweep SELECT (no write), then R:withDrainSession takes the lane. *)
SweepReadsRow ==
    /\ removed /\ sweep = "idle" /\ Status \in OpenRow
    /\ Kind = "legacy" => pc[LaneExec] = "idle"
    /\ sweep' = "read" /\ sweepSnap' = attempt
    /\ UNCHANGED <<recorded, attempt, settled, outcomes, ended, delivered, lateSend,
                   pc, snap, mine, result, held, removed>>

(* R:refuseProjectCommand's write: R:endRefusedRow's held SELECT, then the
   project_inactive outcome the arm folds (a permanent cancel). *)
SweepCancelsRow ==
    /\ sweep = "read" /\ sweep' = "idle"
    /\ IF ~Has("RefusalHeld") \/ (Status \in OpenRow /\ attempt = sweepSnap)
       THEN Report(sweepSnap, "cancel", "cancelled")
       ELSE UNCHANGED <<recorded, settled, ended, outcomes>>
    /\ UNCHANGED <<attempt, delivered, lateSend, pc, snap, mine, result, held, removed,
                   sweepSnap>>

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
    \/ \E e \in Execs : LegacyReadsGate(e)
    \/ \E e \in Execs : LegacyRefuses(e)
    \/ \E e \in Execs : LegacyWritesOutcome(e)
    \/ ProjectRemoved
    \/ SweepReadsRow
    \/ SweepCancelsRow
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

\* The provider never gets a command whose row already ended (a refused,
\* cancelled or finished command stays unsent). Before 5dwwx.41 the claim wrote
\* status = 'running', so TerminalStays caught such a claim; now the claim
\* writes no status, so this rule names the harm directly.
NoSendAfterEnd == ~lateSend

\* CONTRACT.md 3.12 (~line 465): a transmission (commandId, n) gets one final
\* effect_outcome. A retryable outcome is not final (transport Retrying{at}), so a
\* later writer that ends the row may name the same n once more.
OneOutcomePerAttempt ==
    \A i, j \in DOMAIN outcomes :
        (i < j /\ outcomes[i].n = outcomes[j].n) => outcomes[i].tag = "retry"

\* A completed, failed or cancelled row is never rewritten to another status.
TerminalStays == ended # "none" => Status = ended

\* The receipt a waiter polls (R:durableOutcome) agrees with the row.
ReceiptAgrees ==
    HasReceipt =>
        /\ Status = "completed" => Receipt = "completed"
        /\ Status \in {"failed", "cancelled"} => Receipt = "failed"
        /\ Status \in OpenRow => Receipt = "requested"

TypeOK ==
    /\ recorded \in {"pending", "retryable_failed"} \cup Terminal
    /\ attempt \in 0..MaxAttempts
    /\ settled \in 0..MaxAttempts
    /\ held \in Execs \cup {"none"}
=============================================================================
