---------------------------- MODULE SessionStatus ----------------------------
(***************************************************************************)
(* Does every view of "is this session busy" agree, and does it settle?   *)
(*                                                                         *)
(* One parent session S, one subagent child C, two user inputs.           *)
(* Truth is the Run Ledger: `run` is open from run.requested until the     *)
(* run's terminal event (CONTRACT 8.1). Views checked against it:         *)
(*   - sessions.status, the stored cache (`status`, `childStatus`)        *)
(*   - the in-memory retry overlay (`retrying`, session-retries.ts)        *)
(*   - the browser's turn().working: the row's foreground activity OR a   *)
(*     send intent (frontend/stores/turn.svelte.ts)                        *)
(*   - busySessionIds parent propagation (session-busy.ts), fed by the     *)
(*     status poller's ledger-derived statuses (readProjectedStatuses).    *)
(*                                                                         *)
(* Break selects a broken variant that mirrors one real-code edit; "none" *)
(* is the code at the sync commit. See SKILL.md for the mapping.          *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Inputs, NoInput, LegacyRetryRows, TranscriptFallback, Break,
          MaxDeaths, MaxChildRuns, MaxReconnects, MaxRetries

ASSUME Break \in {"none", "noSettledGuard", "noInputIdCheck",
                  "noProjectorGate", "overlayKept", "noPlacementBump"}

VARIABLES
  \* --- daemon ---
  run, runIn,        \* provider_runs / Run Ledger for S, and the input that opened it
  started,           \* inputs whose input.sent handed them a run
  handedSelf,        \* inputs whose own Submit reply said handedOff
  placed,            \* inputs whose user message is placed (turns row exists)
  ended,             \* inputs whose run reached a terminal status
  lastEnded,         \* input of the most recently ended run
  status,            \* sessions.status of S
  retrying,          \* session-retries.ts overlay for S
  alive, deaths, retries,
  queue,             \* session-inbox queued inputs (pending_inputs state='queued')
  endVer, endIn,     \* sessions.last_turn_end_version / last_turn_end_input_id
  child, childStatus, childRuns,
  \* --- wire ---
  subQ,              \* Submit RPCs in flight to the daemon
  replies,           \* Submit replies in flight to the browser
  rows,              \* session row upserts in flight (FIFO per subscription)
  tfeed,             \* live transcript updates in flight: an input's user row now ended
  \* --- browser ---
  sent, intents, base, pending, settled, view, reconnects

daemon == <<run, runIn, started, handedSelf, placed, ended, lastEnded, status,
            retrying, alive, deaths, retries, queue, endVer, endIn,
            child, childStatus, childRuns>>
wire == <<subQ, replies, rows, tfeed>>
browser == <<sent, intents, base, pending, settled, view, reconnects>>
vars == <<daemon, wire, browser>>

None == -1

\* The row the browser receives: session-rows.ts sessionRows + session-activity-view.ts
\* deriveSessionActivity (foreground = ledger run), read-query-effect.ts lastTurnEnd*.
Snap(r, v, i, rt, q) ==
  [working |-> r = "open", ver |-> v, inp |-> i, retrying |-> rt, queued |-> q # <<>>]

Publish(r, v, i, rt, q) == rows' = Append(rows, Snap(r, v, i, rt, q))

Init ==
  /\ run = "none" /\ runIn = NoInput
  /\ started = {} /\ handedSelf = {} /\ placed = {} /\ ended = {} /\ lastEnded = NoInput
  /\ status \in (IF LegacyRetryRows THEN {"idle", "retry"} ELSE {"idle"})
  /\ retrying = FALSE /\ alive = TRUE /\ deaths = 0 /\ retries = 0
  /\ queue = <<>> /\ endVer = 0 /\ endIn = NoInput
  /\ child = "none" /\ childStatus \in (IF LegacyRetryRows THEN {"idle", "retry"} ELSE {"idle"})
  /\ childRuns = 0
  /\ subQ = {} /\ replies = {} /\ rows = <<>> /\ tfeed = {}
  /\ sent = {} /\ intents = [i \in Inputs |-> None] /\ base = [i \in Inputs |-> 0]
  /\ pending = {} /\ settled = {} /\ view = Snap("none", 0, NoInput, FALSE, <<>>)
  /\ reconnects = 0

\* turn.svelte.ts predictsHandoff (phase idle, not retrying, empty inbox).
Predicts == ~view.working /\ ~view.retrying /\ ~view.queued

\* turn.svelte.ts settleTurnInput.
SettleSet(S) ==
  /\ intents' = [i \in Inputs |-> IF i \in S THEN None ELSE intents[i]]
  /\ settled' = settled \cup (S \cap pending)

\* turn.svelte.ts applyTurnRow: same session, version past the press baseline,
\* and the turn end names this input (or names none).
RowSettles(r, i) ==
  /\ (intents[i] # None \/ i \in pending)
  /\ r.ver > base[i]
  /\ (Break = "noInputIdCheck" \/ r.inp = NoInput \/ r.inp = i)

----------------------------------------------------------------------------
\* Browser presses send. turn.svelte.ts send -> trackInput.
YouSend(i) ==
  /\ i \notin sent
  /\ sent' = sent \cup {i}
  /\ pending' = pending \cup {i}
  /\ base' = [base EXCEPT ![i] = view.ver]
  /\ intents' = IF Predicts THEN [intents EXCEPT ![i] = view.ver] ELSE intents
  /\ subQ' = subQ \cup {i}
  /\ UNCHANGED <<daemon, replies, rows, tfeed, settled, view, reconnects>>

\* session-inbox.ts decideInbox Submit + submit's handedOff, one serialised step
\* (serialised(sessionId)). A refusal or RPC error replies not-ok and changes nothing.
DaemonRefuses(i) ==
  /\ i \in subQ
  /\ subQ' = subQ \ {i}
  /\ replies' = replies \cup {[i |-> i, ok |-> FALSE, h |-> FALSE]}
  /\ UNCHANGED <<daemon, rows, tfeed, browser>>

DaemonAccepts(i) ==
  /\ i \in subQ
  /\ subQ' = subQ \ {i}
  /\ alive
  /\ IF run = "none" /\ queue = <<>>
     THEN \* idle, empty queue: handoff = this input; projectors run.requested -> busy
          /\ run' = "open" /\ runIn' = i /\ started' = started \cup {i}
          /\ status' = "busy" /\ queue' = queue
          /\ handedSelf' = handedSelf \cup {i}
          /\ replies' = replies \cup {[i |-> i, ok |-> TRUE, h |-> TRUE]}
          /\ Publish("open", endVer, endIn, retrying, queue)
     ELSE IF run = "none"
     THEN \* idle with a queue: handoff = queued[0], this input joins the queue
          /\ run' = "open" /\ runIn' = Head(queue) /\ started' = started \cup {Head(queue)}
          /\ status' = "busy" /\ queue' = Append(Tail(queue), i)
          /\ handedSelf' = handedSelf
          /\ replies' = replies \cup {[i |-> i, ok |-> TRUE, h |-> FALSE]}
          /\ Publish("open", endVer, endIn, retrying, Append(Tail(queue), i))
     ELSE \* busy: input.admitted only, queued
          /\ queue' = Append(queue, i)
          /\ UNCHANGED <<run, runIn, started, status, handedSelf>>
          /\ replies' = replies \cup {[i |-> i, ok |-> TRUE, h |-> FALSE]}
          /\ Publish(run, endVer, endIn, retrying, Append(queue, i))
  /\ UNCHANGED <<placed, ended, lastEnded, retrying, alive, deaths, retries, endVer, endIn,
                 child, childStatus, childRuns, tfeed, browser>>

\* session-inbox.ts decideInbox Drain after a run ends: hand off queued[0].
QueueDrains ==
  /\ run = "none" /\ queue # <<>> /\ alive
  /\ run' = "open" /\ runIn' = Head(queue) /\ started' = started \cup {Head(queue)}
  /\ status' = "busy" /\ queue' = Tail(queue)
  /\ Publish("open", endVer, endIn, retrying, Tail(queue))
  /\ UNCHANGED <<handedSelf, placed, ended, lastEnded, retrying, alive, deaths, retries,
                 endVer, endIn, child, childStatus, childRuns, subQ, replies, tfeed, browser>>

\* Conduit's writer places the run's user message (projectors-effect.ts turns INSERT,
\* ~L1980). If the run already ended and no newer run has ended, the placement carries
\* the turn end (~L1996-2009).
MessagePlaced ==
  \E i \in started \ placed :
    /\ placed' = placed \cup {i}
    /\ IF i \in ended /\ lastEnded = i /\ Break # "noPlacementBump"
       THEN /\ endVer' = endVer + 1 /\ endIn' = i
            /\ Publish(run, endVer + 1, i, retrying, queue)
       ELSE /\ UNCHANGED <<endVer, endIn, rows>>
    /\ tfeed' = IF TranscriptFallback /\ i \in ended THEN tfeed \cup {i} ELSE tfeed
    /\ UNCHANGED <<run, runIn, started, handedSelf, ended, lastEnded, status, retrying,
                   alive, deaths, retries, queue, child, childStatus, childRuns,
                   subQ, replies, browser>>

\* Provider reports session.status retry. Not persisted (project-event-sink.ts and
\* provider-runtime-ingestion-service.ts "transient status (C1)"); session-retries.ts
\* observe sets the overlay. sessions.status is untouched.
ProviderRetries ==
  /\ run = "open" /\ alive /\ ~retrying /\ retries < MaxRetries
  /\ retrying' = TRUE /\ retries' = retries + 1
  /\ Publish(run, endVer, endIn, TRUE, queue)
  /\ UNCHANGED <<run, runIn, started, handedSelf, placed, ended, lastEnded, status, alive,
                 deaths, queue, endVer, endIn, child, childStatus, childRuns,
                 subQ, replies, tfeed, browser>>

\* Any later ingested event for the session clears the overlay (session-retries.ts observe).
ProviderProgresses ==
  /\ run = "open" /\ alive /\ retrying /\ Break # "overlayKept"
  /\ retrying' = FALSE
  /\ Publish(run, endVer, endIn, FALSE, queue)
  /\ UNCHANGED <<run, runIn, started, handedSelf, placed, ended, lastEnded, status, alive,
                 deaths, retries, queue, endVer, endIn, child, childStatus, childRuns,
                 subQ, replies, tfeed, browser>>

\* The run's terminal event and its projection, one commit (projectors-effect.ts
\* runTerminalStatus branch ~L2236-2259): provider_runs ends, sessions.status recomputed,
\* turn end bumped only when the run has a placed member. The ingested terminal event
\* also clears the retry overlay (session-retries.ts observe).
EndRun ==
  /\ run' = "none"
  /\ status' = "idle"
  /\ retrying' = (Break = "overlayKept" /\ retrying)
  /\ ended' = ended \cup {runIn} /\ lastEnded' = runIn
  /\ tfeed' = IF TranscriptFallback /\ runIn \in placed THEN tfeed \cup {runIn} ELSE tfeed
  /\ IF runIn \in placed
     THEN /\ endVer' = endVer + 1 /\ endIn' = runIn
          /\ Publish("none", endVer + 1, runIn, (Break = "overlayKept" /\ retrying), queue)
     ELSE /\ UNCHANGED <<endVer, endIn>>
          /\ Publish("none", endVer, endIn, (Break = "overlayKept" /\ retrying), queue)

RunEnds ==
  /\ run = "open" /\ alive
  /\ EndRun
  /\ UNCHANGED <<runIn, started, handedSelf, placed, alive, deaths, retries, queue,
                 child, childStatus, childRuns, subQ, replies, browser>>

ProviderDies ==
  /\ alive /\ deaths < MaxDeaths
  /\ alive' = FALSE /\ deaths' = deaths + 1
  /\ UNCHANGED <<run, runIn, started, handedSelf, placed, ended, lastEnded, status, retrying,
                 retries, queue, endVer, endIn, child, childStatus, childRuns, wire, browser>>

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
          /\ UNCHANGED <<run, status, ended, lastEnded, endVer, endIn, tfeed>>
          /\ Publish(run, endVer, endIn, (Break = "overlayKept" /\ retrying), queue)
  /\ UNCHANGED <<runIn, started, handedSelf, placed, deaths, retries, queue, childRuns,
                 subQ, replies, browser>>

\* A subagent child session opens its own run under the parent's run.
ChildStarts ==
  /\ run = "open" /\ alive /\ child = "none" /\ childRuns < MaxChildRuns
  /\ child' = "open" /\ childStatus' = "busy" /\ childRuns' = childRuns + 1
  /\ UNCHANGED <<run, runIn, started, handedSelf, placed, ended, lastEnded, status, retrying,
                 alive, deaths, retries, queue, endVer, endIn, wire, browser>>

ChildEnds ==
  /\ child = "open" /\ alive
  /\ child' = "none" /\ childStatus' = "idle"
  /\ UNCHANGED <<run, runIn, started, handedSelf, placed, ended, lastEnded, status, retrying,
                 alive, deaths, retries, queue, endVer, endIn, childRuns, wire, browser>>

\* session-status-poller.ts runReconciliation stale check (status = 'busy' only) ->
\* status-poller-layer.ts injectCorrectiveEvent idle; projectors-effect.ts session gate
\* (~L432-506) skips a reconciliation-loop status while a provider run is open.
StaleSweep ==
  /\ status = "busy"
  /\ IF run = "open" /\ Break # "noProjectorGate"
     THEN UNCHANGED status
     ELSE status' = "idle"
  /\ UNCHANGED <<run, runIn, started, handedSelf, placed, ended, lastEnded, retrying, alive,
                 deaths, retries, queue, endVer, endIn, child, childStatus, childRuns,
                 wire, browser>>

\* session-status-poller.ts strandedChildren: child busy/retry, parent idle, no open run.
StrandedChildSweep ==
  /\ childStatus \in {"busy", "retry"} /\ status = "idle" /\ child = "none"
  /\ childStatus' = "idle"
  /\ UNCHANGED <<run, runIn, started, handedSelf, placed, ended, lastEnded, status, retrying,
                 alive, deaths, retries, queue, endVer, endIn, child, childRuns, wire, browser>>

----------------------------------------------------------------------------
\* Browser applies the next row upsert (session-subscription.svelte.ts upsert -> applyTurnRow).
RowArrives ==
  /\ rows # <<>>
  /\ LET r == Head(rows)
         S == {i \in Inputs : RowSettles(r, i)}
     IN /\ view' = r
        /\ rows' = Tail(rows)
        /\ SettleSet(S)
  /\ UNCHANGED <<daemon, subQ, replies, tfeed, sent, base, pending, reconnects>>

\* Browser applies a Submit reply (turn.svelte.ts applySubmitReply, then send's finally).
ReplyArrives ==
  \E m \in replies :
    /\ replies' = replies \ {m}
    /\ intents' = IF ~m.ok \/ ~m.h THEN [intents EXCEPT ![m.i] = None]
                  ELSE IF m.i \notin settled \/ Break = "noSettledGuard"
                       THEN [intents EXCEPT ![m.i] = base[m.i]]
                       ELSE intents
    /\ pending' = pending \ {m.i}
    /\ settled' = settled \ {m.i}
    /\ UNCHANGED <<daemon, subQ, rows, tfeed, sent, base, view, reconnects>>

\* transcript.svelte.ts reconcileInputs: a live user row whose turn ended settles its input
\* (the browser shows session S, so its transcript is live).
TranscriptSettles ==
  \E i \in tfeed :
    /\ tfeed' = tfeed \ {i}
    /\ SettleSet({i})
    /\ UNCHANGED <<daemon, subQ, replies, rows, sent, base, pending, view, reconnects>>

\* Reconnect: snapshot replaces the feed; rebaseTurns settles every covered input,
\* then the fresh row applies (session-subscription.svelte.ts snapshot path).
YouReconnect ==
  /\ reconnects < MaxReconnects
  /\ reconnects' = reconnects + 1
  /\ rows' = <<>>
  /\ view' = Snap(run, endVer, endIn, retrying, queue)
  /\ SettleSet({i \in Inputs : intents[i] # None \/ i \in pending})
  /\ UNCHANGED <<daemon, subQ, replies, tfeed, sent, base, pending>>

Quiet ==
  /\ subQ = {} /\ replies = {} /\ rows = <<>> /\ tfeed = {}
  /\ run = "none" /\ queue = <<>> /\ child = "none" /\ alive
  /\ started \subseteq placed

Done == Quiet /\ sent = Inputs /\ UNCHANGED vars

Next ==
  \/ \E i \in Inputs : YouSend(i) \/ DaemonRefuses(i) \/ DaemonAccepts(i)
  \/ QueueDrains \/ MessagePlaced \/ ProviderRetries \/ ProviderProgresses \/ RunEnds
  \/ ProviderDies \/ ConduitSettlesDeadRuns \/ ChildStarts \/ ChildEnds
  \/ StaleSweep \/ StrandedChildSweep
  \/ RowArrives \/ ReplyArrives \/ TranscriptSettles \/ YouReconnect \/ Done

Fairness ==
  /\ \A i \in Inputs : WF_vars(DaemonAccepts(i))
  /\ WF_vars(QueueDrains) /\ WF_vars(MessagePlaced) /\ WF_vars(ProviderProgresses)
  /\ WF_vars(RunEnds) /\ WF_vars(ConduitSettlesDeadRuns) /\ WF_vars(ChildEnds)
  /\ WF_vars(StaleSweep) /\ WF_vars(StrandedChildSweep)
  /\ WF_vars(RowArrives) /\ WF_vars(ReplyArrives) /\ WF_vars(TranscriptSettles)

Spec == Init /\ [][Next]_vars /\ Fairness

----------------------------------------------------------------------------
\* Views
IntentWaiting == \E i \in Inputs : intents[i] # None
BrowserWorking == view.working \/ IntentWaiting          \* turn().working
ParentBusy == run = "open" \/ child = "open"              \* busySessionIds(S)

\* RULES
\* 1. Once everything is delivered and no run is open, the browser shows S idle.
SettlesWhenQuiet == Quiet => ~BrowserWorking

\* 2. Once the browser shows a handed-off send as working, it keeps showing working until
\*    that send's run ends (no flicker to idle). A reconnect's rebase is exempt: it
\*    deliberately drops every intent and trusts the fresh snapshot.
NoEarlyIdle ==
  reconnects = 0 =>
    \A i \in handedSelf :
      (i \notin ended /\ (intents[i] # None \/ i \notin pending)) => BrowserWorking

\* 3. "Retrying" never outlives the run (overlay and the row the browser holds).
RetryOnlyInRun == /\ retrying => run = "open"
                  /\ (Quiet => ~view.retrying)

\* 4. The stored sessions.status agrees with the ledger, for S and its child.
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
