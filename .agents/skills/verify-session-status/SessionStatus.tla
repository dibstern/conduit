---------------------------- MODULE SessionStatus ----------------------------
(***************************************************************************)
(* Does every view of "is this session busy" agree, and does it settle?   *)
(*                                                                         *)
(* One parent session S, one subagent child C, two user inputs.           *)
(* Truth is the Run Ledger: `run` is open from run.requested until the     *)
(* run's terminal event (CONTRACT 8.1). Sessions store no status          *)
(* (5dwwx.38, migration 0124 drops sessions.status): every reader derives *)
(* it. Views checked against the ledger:                                  *)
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

CONSTANTS Inputs, Break,
          MaxDeaths, MaxChildRuns, MaxReconnects, MaxRetries

ASSUME Break \in {"none", "sendGuess", "overlayKept", "noRowSignal"}

VARIABLES
  \* --- daemon ---
  run,               \* Run Ledger active Run of S (run_ledger_sessions.active_run_id)
  retrying,          \* session-retries.ts overlay for S
  alive, deaths, retries,
  queue,             \* session-inbox queued inputs (pending_inputs state='queued')
  child, childRuns,  \* the subagent child's own provider_runs record
  \* --- wire ---
  subQ,              \* Submit RPCs in flight to the daemon
  rows,              \* session row upserts in flight (FIFO per subscription)
  \* --- browser ---
  sent, view, reconnects

daemon == <<run, retrying, alive, deaths, retries, queue, child, childRuns>>
wire == <<subQ, rows>>
browser == <<sent, view, reconnects>>
vars == <<daemon, wire, browser>>

\* The row the browser receives: session-rows.ts makeSessionRows reads session-activity.ts
\* activityOf (the ledger's hand-over, or openRuns' active_run_id) into session-activity-view.ts
\* deriveSessionActivity (foreground working = ledger run); the overlay rides it as `retrying`.
Snap(r, rt) == [working |-> r = "open", retrying |-> rt]

Publish(r, rt) == rows' = Append(rows, Snap(r, rt))

Init ==
  /\ run = "none"
  /\ retrying = FALSE /\ alive = TRUE /\ deaths = 0 /\ retries = 0
  /\ queue = <<>>
  /\ child = "none" /\ childRuns = 0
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

\* The commit that opens the Run re-sends S's row (commit-and-signal: the run.requested
\* projection, the input projector and the Run Ledger arm each name S). Break noRowSignal drops S from every
\* signal of that commit: the row moves only on a later write.
StartPublish ==
  IF Break = "noRowSignal" THEN UNCHANGED rows ELSE Publish("open", retrying)

DaemonAccepts(i) ==
  /\ i \in subQ
  /\ subQ' = subQ \ {i}
  /\ alive
  /\ IF run = "none" /\ queue = <<>>
     THEN \* idle, empty queue: handoff = this input; the ledger opens its Run
          /\ run' = "open" /\ queue' = queue
          /\ StartPublish
     ELSE IF run = "none"
     THEN \* idle with a queue: handoff = queued[0], this input joins the queue
          /\ run' = "open" /\ queue' = Append(Tail(queue), i)
          /\ StartPublish
     ELSE \* busy: input.admitted only, queued
          /\ queue' = Append(queue, i)
          /\ UNCHANGED run
          /\ Publish(run, retrying)
  /\ UNCHANGED <<retrying, alive, deaths, retries, child, childRuns, browser>>

\* session-inbox.ts decideInbox Drain after a run ends: hand off queued[0].
QueueDrains ==
  /\ run = "none" /\ queue # <<>> /\ alive
  /\ run' = "open" /\ queue' = Tail(queue)
  /\ StartPublish
  /\ UNCHANGED <<retrying, alive, deaths, retries, child, childRuns, subQ, browser>>

\* Provider reports session.status retry. Not persisted (provider-runtime-ingestion-service.ts
\* persistentEvents, "transient status (C1)"; project-event-sink.ts writes only through it);
\* session-retries.ts observe sets the overlay.
ProviderRetries ==
  /\ run = "open" /\ alive /\ ~retrying /\ retries < MaxRetries
  /\ retrying' = TRUE /\ retries' = retries + 1
  /\ Publish(run, TRUE)
  /\ UNCHANGED <<run, alive, deaths, queue, child, childRuns, subQ, browser>>

\* Any later ingested event for the session clears the overlay (session-retries.ts observe).
ProviderProgresses ==
  /\ run = "open" /\ alive /\ retrying /\ Break # "overlayKept"
  /\ retrying' = FALSE
  /\ Publish(run, FALSE)
  /\ UNCHANGED <<run, alive, deaths, retries, queue, child, childRuns, subQ, browser>>

\* The run's terminal event and its projection, one commit (projectors-effect.ts
\* runTerminalStatus branch; run-ledger-arm.ts ends the active Run). The ingested terminal
\* event also clears the retry overlay (session-retries.ts observe).
EndRun ==
  /\ run' = "none"
  /\ retrying' = (Break = "overlayKept" /\ retrying)
  /\ Publish("none", (Break = "overlayKept" /\ retrying))

RunEnds ==
  /\ run = "open" /\ alive
  /\ EndRun
  /\ UNCHANGED <<alive, deaths, retries, queue, child, childRuns, subQ, browser>>

ProviderDies ==
  /\ alive /\ deaths < MaxDeaths
  /\ alive' = FALSE /\ deaths' = deaths + 1
  /\ UNCHANGED <<run, retrying, retries, queue, child, childRuns, wire, browser>>

\* session-run-settlement.ts settleSessionRuns + settleToolChildRuns: conduit publishes one
\* turn.interrupted (or turn.error) per open run through ingestion, the child's included, and
\* no session.status of its own (5dwwx.37): with no open run it publishes nothing. The
\* provider is then restarted.
ConduitSettlesDeadRuns ==
  /\ ~alive
  /\ alive' = TRUE
  /\ child' = "none"
  /\ IF run = "open"
     THEN EndRun
     ELSE UNCHANGED <<run, retrying, rows>>
  /\ UNCHANGED <<deaths, retries, queue, childRuns, subQ, browser>>

\* A subagent child session opens its own provider_runs record under the parent's run; its
\* row reads busy from that record (session-activity.ts openRuns).
ChildStarts ==
  /\ run = "open" /\ alive /\ child = "none" /\ childRuns < MaxChildRuns
  /\ child' = "open" /\ childRuns' = childRuns + 1
  /\ UNCHANGED <<run, retrying, alive, deaths, retries, queue, wire, browser>>

ChildEnds ==
  /\ child = "open" /\ alive
  /\ child' = "none"
  /\ UNCHANGED <<run, retrying, alive, deaths, retries, queue, childRuns, wire, browser>>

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
  \/ RowArrives \/ YouReconnect \/ Done

Fairness ==
  /\ \A i \in Inputs : WF_vars(DaemonAccepts(i))
  /\ WF_vars(QueueDrains) /\ WF_vars(ProviderProgresses)
  /\ WF_vars(RunEnds) /\ WF_vars(ConduitSettlesDeadRuns) /\ WF_vars(ChildEnds)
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

\* Liveness: the browser and the parent's propagated busy both settle.
EventuallyIdle == <>[](~BrowserWorking /\ ~ParentBusy)

TypeOK ==
  /\ run \in {"none", "open"} /\ child \in {"none", "open"}
  /\ Len(rows) <= 12
=============================================================================
