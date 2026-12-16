---------------------------- MODULE SessionStatus ----------------------------
(***************************************************************************)
(* Does every view of "is this session busy" agree, and does it settle?   *)
(*                                                                         *)
(* One parent session S, one subagent child C, two user inputs.           *)
(* Truth is the Run Ledger: `run` is open from run.requested until the     *)
(* run's terminal event (CONTRACT 8.1). Views checked against it:         *)
(*   - sessions.status, the stored cache (`status`, `childStatus`)        *)
(*   - the in-memory retry overlay (`retrying`, session-retries.ts)        *)
(*   - the browser's turn().working: the foreground activity of the last  *)
(*     session row it applied (frontend/stores/turn.svelte.ts)             *)
(*   - busySessionIds parent propagation (session-busy.ts), fed by the     *)
(*     status poller's ledger-derived statuses (readProjectedStatuses).    *)
(*                                                                         *)
(* Break selects a broken variant that mirrors one real-code edit; "none" *)
(* is the code at the sync commit. See SKILL.md for the mapping.          *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Inputs, LegacyRetryRows, Break,
          MaxDeaths, MaxChildRuns, MaxReconnects, MaxRetries

ASSUME Break \in {"none", "sendGuess", "noProjectorGate", "overlayKept"}

VARIABLES
  \* --- daemon ---
  run,               \* provider_runs / Run Ledger for S
  status,            \* sessions.status of S
  retrying,          \* session-retries.ts overlay for S
  alive, deaths, retries,
  queue,             \* session-inbox queued inputs (pending_inputs state='queued')
  child, childStatus, childRuns,
  \* --- wire ---
  subQ,              \* Submit RPCs in flight to the daemon
  rows,              \* session row upserts in flight (FIFO per subscription)
  \* --- browser ---
  sent, view, reconnects

daemon == <<run, status, retrying, alive, deaths, retries, queue,
            child, childStatus, childRuns>>
wire == <<subQ, rows>>
browser == <<sent, view, reconnects>>
vars == <<daemon, wire, browser>>

\* The row the browser receives: session-rows.ts sessionRows + session-activity-view.ts
\* deriveSessionActivity (foreground = ledger run).
Snap(r, rt) == [working |-> r = "open", retrying |-> rt]

Publish(r, rt) == rows' = Append(rows, Snap(r, rt))

Init ==
  /\ run = "none"
  /\ status \in (IF LegacyRetryRows THEN {"idle", "retry"} ELSE {"idle"})
  /\ retrying = FALSE /\ alive = TRUE /\ deaths = 0 /\ retries = 0
  /\ queue = <<>>
  /\ child = "none" /\ childStatus \in (IF LegacyRetryRows THEN {"idle", "retry"} ELSE {"idle"})
  /\ childRuns = 0
  /\ subQ = {} /\ rows = <<>>
  /\ sent = {} /\ view = Snap("none", FALSE) /\ reconnects = 0

----------------------------------------------------------------------------
\* Browser presses send (turn.svelte.ts send). Working is untouched: only a row moves it.
YouSend(i) ==
  /\ i \notin sent
  /\ sent' = sent \cup {i}
  /\ subQ' = subQ \cup {i}
  /\ UNCHANGED <<daemon, rows, view, reconnects>>

\* session-inbox.ts decideInbox Submit + submit's handedOff, one serialised step
\* (serialised(sessionId)). A refusal or RPC error changes nothing the browser reads.
DaemonRefuses(i) ==
  /\ i \in subQ
  /\ subQ' = subQ \ {i}
  /\ UNCHANGED <<daemon, rows, browser>>

DaemonAccepts(i) ==
  /\ i \in subQ
  /\ subQ' = subQ \ {i}
  /\ alive
  /\ IF run = "none" /\ queue = <<>>
     THEN \* idle, empty queue: handoff = this input; projectors run.requested -> busy
          /\ run' = "open" /\ status' = "busy" /\ queue' = queue
          /\ Publish("open", retrying)
     ELSE IF run = "none"
     THEN \* idle with a queue: handoff = queued[0], this input joins the queue
          /\ run' = "open" /\ status' = "busy" /\ queue' = Append(Tail(queue), i)
          /\ Publish("open", retrying)
     ELSE \* busy: input.admitted only, queued
          /\ queue' = Append(queue, i)
          /\ UNCHANGED <<run, status>>
          /\ Publish(run, retrying)
  /\ UNCHANGED <<retrying, alive, deaths, retries, child, childStatus, childRuns, browser>>

\* session-inbox.ts decideInbox Drain after a run ends: hand off queued[0].
QueueDrains ==
  /\ run = "none" /\ queue # <<>> /\ alive
  /\ run' = "open" /\ status' = "busy" /\ queue' = Tail(queue)
  /\ Publish("open", retrying)
  /\ UNCHANGED <<retrying, alive, deaths, retries, child, childStatus, childRuns, subQ, browser>>

\* Provider reports session.status retry. Not persisted (project-event-sink.ts and
\* provider-runtime-ingestion-service.ts "transient status (C1)"); session-retries.ts
\* observe sets the overlay. sessions.status is untouched.
ProviderRetries ==
  /\ run = "open" /\ alive /\ ~retrying /\ retries < MaxRetries
  /\ retrying' = TRUE /\ retries' = retries + 1
  /\ Publish(run, TRUE)
  /\ UNCHANGED <<run, status, alive, deaths, queue, child, childStatus, childRuns, subQ, browser>>

\* Any later ingested event for the session clears the overlay (session-retries.ts observe).
ProviderProgresses ==
  /\ run = "open" /\ alive /\ retrying /\ Break # "overlayKept"
  /\ retrying' = FALSE
  /\ Publish(run, FALSE)
  /\ UNCHANGED <<run, status, alive, deaths, retries, queue, child, childStatus, childRuns,
                 subQ, browser>>

\* The run's terminal event and its projection, one commit (projectors-effect.ts
\* runTerminalStatus branch): provider_runs ends and sessions.status is recomputed.
\* The ingested terminal event also clears the retry overlay (session-retries.ts observe).
EndRun ==
  /\ run' = "none"
  /\ status' = "idle"
  /\ retrying' = (Break = "overlayKept" /\ retrying)
  /\ Publish("none", (Break = "overlayKept" /\ retrying))

RunEnds ==
  /\ run = "open" /\ alive
  /\ EndRun
  /\ UNCHANGED <<alive, deaths, retries, queue, child, childStatus, childRuns, subQ, browser>>

ProviderDies ==
  /\ alive /\ deaths < MaxDeaths
  /\ alive' = FALSE /\ deaths' = deaths + 1
  /\ UNCHANGED <<run, status, retrying, retries, queue, child, childStatus, childRuns,
                 wire, browser>>

\* session-run-settlement.ts settleSessionRuns + settleToolChildRuns: conduit publishes
\* turn.interrupted + session.status idle through ingestion, idles children without runs;
\* the provider is then restarted.
ConduitSettlesDeadRuns ==
  /\ ~alive
  /\ alive' = TRUE
  /\ child' = "none" /\ childStatus' = "idle"
  /\ IF run = "open"
     THEN EndRun
     ELSE /\ retrying' = (Break = "overlayKept" /\ retrying)
          /\ UNCHANGED <<run, status>>
          /\ Publish(run, (Break = "overlayKept" /\ retrying))
  /\ UNCHANGED <<deaths, retries, queue, childRuns, subQ, browser>>

\* A subagent child session opens its own run under the parent's run.
ChildStarts ==
  /\ run = "open" /\ alive /\ child = "none" /\ childRuns < MaxChildRuns
  /\ child' = "open" /\ childStatus' = "busy" /\ childRuns' = childRuns + 1
  /\ UNCHANGED <<run, status, retrying, alive, deaths, retries, queue, wire, browser>>

ChildEnds ==
  /\ child = "open" /\ alive
  /\ child' = "none" /\ childStatus' = "idle"
  /\ UNCHANGED <<run, status, retrying, alive, deaths, retries, queue, childRuns, wire, browser>>

\* session-status-poller.ts runReconciliation stale check (status = 'busy' only) ->
\* status-poller-layer.ts injectCorrectiveEvent idle; projectors-effect.ts session gate
\* skips a reconciliation-loop status while a provider run is open.
StaleSweep ==
  /\ status = "busy"
  /\ IF run = "open" /\ Break # "noProjectorGate"
     THEN UNCHANGED status
     ELSE status' = "idle"
  /\ UNCHANGED <<run, retrying, alive, deaths, retries, queue, child, childStatus, childRuns,
                 wire, browser>>

\* session-status-poller.ts strandedChildren: child busy/retry, parent idle, no open run.
StrandedChildSweep ==
  /\ childStatus \in {"busy", "retry"} /\ status = "idle" /\ child = "none"
  /\ childStatus' = "idle"
  /\ UNCHANGED <<run, status, retrying, alive, deaths, retries, queue, child, childRuns,
                 wire, browser>>

----------------------------------------------------------------------------
\* Browser applies the next row upsert (session-subscription.svelte.ts upsert).
RowArrives ==
  /\ rows # <<>>
  /\ view' = Head(rows)
  /\ rows' = Tail(rows)
  /\ UNCHANGED <<daemon, subQ, sent, reconnects>>

\* Reconnect: the snapshot replaces the feed and its fresh row applies
\* (session-subscription.svelte.ts snapshot path).
YouReconnect ==
  /\ reconnects < MaxReconnects
  /\ reconnects' = reconnects + 1
  /\ rows' = <<>>
  /\ view' = Snap(run, retrying)
  /\ UNCHANGED <<daemon, subQ, sent>>

Quiet ==
  /\ subQ = {} /\ rows = <<>>
  /\ run = "none" /\ queue = <<>> /\ child = "none" /\ alive

Done == Quiet /\ sent = Inputs /\ UNCHANGED vars

Next ==
  \/ \E i \in Inputs : YouSend(i) \/ DaemonRefuses(i) \/ DaemonAccepts(i)
  \/ QueueDrains \/ ProviderRetries \/ ProviderProgresses \/ RunEnds
  \/ ProviderDies \/ ConduitSettlesDeadRuns \/ ChildStarts \/ ChildEnds
  \/ StaleSweep \/ StrandedChildSweep
  \/ RowArrives \/ YouReconnect \/ Done

Fairness ==
  /\ \A i \in Inputs : WF_vars(DaemonAccepts(i))
  /\ WF_vars(QueueDrains) /\ WF_vars(ProviderProgresses)
  /\ WF_vars(RunEnds) /\ WF_vars(ConduitSettlesDeadRuns) /\ WF_vars(ChildEnds)
  /\ WF_vars(StaleSweep) /\ WF_vars(StrandedChildSweep)
  /\ WF_vars(RowArrives)

Spec == Init /\ [][Next]_vars /\ Fairness

----------------------------------------------------------------------------
\* Views
\* turn().working. Break sendGuess mirrors the deleted send intent: a send in flight
\* counts as working before any row says so.
BrowserWorking == view.working \/ (Break = "sendGuess" /\ subQ # {})
ParentBusy == run = "open" \/ child = "open"              \* busySessionIds(S)

\* RULES
\* 1. Once every row is delivered, the browser shows S working exactly when its run is open.
ViewMatchesLedger == rows = <<>> => (BrowserWorking <=> run = "open")

\* 2. "Retrying" never outlives the run (overlay and the row the browser holds).
RetryOnlyInRun == /\ retrying => run = "open"
                  /\ (Quiet => ~view.retrying)

\* 3. The stored sessions.status agrees with the ledger, for S and its child.
StatusMatchesLedger ==
  /\ (status \in {"busy", "retry"}) <=> (run = "open")
  /\ (childStatus \in {"busy", "retry"}) <=> (child = "open")

\* Liveness: the browser and the parent's propagated busy both settle.
EventuallyIdle == <>[](~BrowserWorking /\ ~ParentBusy)

TypeOK ==
  /\ run \in {"none", "open"} /\ child \in {"none", "open"}
  /\ status \in {"idle", "busy", "retry"} /\ childStatus \in {"idle", "busy", "retry"}
  /\ Len(rows) <= 12
=============================================================================
