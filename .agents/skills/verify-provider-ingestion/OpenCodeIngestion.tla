---------------------------- MODULE OpenCodeIngestion ----------------------------
(* One OpenCode session on one instance: live SSE events, connection drops and
   reconnects, and the REST history backfill that repairs gaps. Asks whether the
   store ends up holding every provider event, in order, without a stale REST
   snapshot overwriting live writes.

   Each action names the code it stands for (sync commit 943eeaa8d).
   Abstraction: provider event k is the k-th change to the session's history.
   The store's history is the set `have`; a REST snapshot fetched at version v
   rewrites history to exactly 1..v (the worst case: the snapshot touches every
   row a later live event also touched). *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    N,            \* provider events in the run; event N settles the session (session.status idle)
    MaxDrops,     \* connection drops allowed in the run
    MaxAttempts,  \* BACKFILL_PENDING_MAX_ATTEMPTS (3)
    ForeignAbort, \* environment: an AbortError not raised by the stale watchdog can end a connection
    \* Code-shape switches. TRUE mirrors the code at the sync commit; check.sh
    \* derives each one from the code before every run.
    ChainAwaitsPrevious,    \* sse-wiring.ts handleEvent: Effect.andThen(Fiber.await(previous), handle)
    BackfillChecksRevision, \* ingress: historyRevisions bumped in ingest, compared in applyBackfill
    EndClearsConnected,     \* sse-stream.ts singleConnection: stream-ended branch sets connected = false
    AbortClearsConnected    \* sse-stream.ts run().catch: AbortError branch sets connected = false

VARIABLES
    pv,         \* events the provider has emitted
    sse,        \* SSEStream connection: "open" | "backoff"
    connected,  \* SSEStream.connected
    drops,
    wire,       \* subscriber FIFO (opencode-instances-layer send -> sse-stream-service inbox)
    gen,        \* reconnectGenerations.get(instance)
    sweep,      \* onReconnect's per-session gated step still pending
    chain,      \* sse-wiring sessionTails: forked handleEvent fibers in fork order
    rev,        \* historyRevisions.get(session)
    have,       \* event ids reflected in the store
    order,      \* live event ids in the order they committed
    bf,         \* backfill: "idle" | "queued" | "fetching" | "fetched" | "applied" (committed, check pending)
    bfGen, bfRev, bfVer,
    retry,      \* backfillRetries.has(session)
    attempts,   \* pendingAttempts.get(session)
    synced,     \* syncedSessions.has(session)
    recheckQueued, rechecked \* terminalRecheckQueued / terminalRechecks

vars == <<pv, sse, connected, drops, wire, gen, sweep, chain, rev, have, order,
          bf, bfGen, bfRev, bfVer, retry, attempts, synced, recheckQueued, rechecked>>
bfVars == <<bf, bfGen, bfRev, bfVer, retry, attempts, synced, recheckQueued, rechecked>>

Conn == [k |-> "conn", id |-> 0]
Ev(i) == [k |-> "ev", id |-> i]
Remove(s, i) == SubSeq(s, 1, i - 1) \o SubSeq(s, i + 1, Len(s))

Init ==
    \* The session is synced and the connection already announced (hasConnected).
    /\ pv = 0 /\ sse = "open" /\ connected = TRUE /\ drops = 0 /\ wire = <<>>
    /\ gen = 0 /\ sweep = FALSE /\ chain = <<>> /\ rev = 0
    /\ have = {} /\ order = <<>>
    /\ bf = "idle" /\ bfGen = 0 /\ bfRev = 0 /\ bfVer = 0
    /\ retry = FALSE /\ attempts = 0 /\ synced = TRUE
    /\ recheckQueued = FALSE /\ rechecked = FALSE

(* OpenCode emits the next event; it reaches the subscriber FIFO only while a
   connection is open (opencode-instances-layer broadcast -> Queue.offerUnsafe). *)
Emit ==
    /\ pv < N
    /\ pv' = pv + 1
    /\ wire' = IF sse = "open" THEN Append(wire, Ev(pv + 1)) ELSE wire
    /\ UNCHANGED <<sse, connected, drops, gen, sweep, chain, rev, have, order>>
    /\ UNCHANGED bfVars

(* SSEStream.singleConnection: the stream ends while running. *)
Drop ==
    /\ sse = "open" /\ drops < MaxDrops
    /\ sse' = "backoff" /\ drops' = drops + 1
    /\ connected' = IF EndClearsConnected THEN FALSE ELSE connected
    /\ UNCHANGED <<pv, wire, gen, sweep, chain, rev, have, order>>
    /\ UNCHANGED bfVars

(* SSEStream run().catch: an AbortError with staleTeardown false resumes
   Effect.void; the loop backs off as for "connection ended without an error". *)
ForeignDrop ==
    /\ ForeignAbort
    /\ sse = "open" /\ drops < MaxDrops
    /\ sse' = "backoff" /\ drops' = drops + 1
    /\ connected' = IF AbortClearsConnected THEN FALSE ELSE connected
    /\ UNCHANGED <<pv, wire, gen, sweep, chain, rev, have, order>>
    /\ UNCHANGED bfVars

(* SSEStream loop after backoff: the next connection's first frame runs
   `if (!this.connected) { connected = true; notify("connected") }`. *)
Reopen ==
    /\ sse = "backoff"
    /\ sse' = "open"
    /\ connected' = TRUE
    /\ wire' = IF connected THEN wire ELSE Append(wire, Conn)
    /\ UNCHANGED <<pv, drops, gen, sweep, chain, rev, have, order>>
    /\ UNCHANGED bfVars

(* sse-wiring onConnected (hasConnected) -> runFork(ingress.onReconnect):
   its synchronous prefix bumps the generation and forgets synced, retries,
   pendingAttempts and rechecks; the per-session gated step is forked (sweep). *)
DeliverConn ==
    /\ wire /= <<>> /\ Head(wire).k = "conn"
    /\ wire' = Tail(wire)
    /\ gen' = gen + 1 /\ sweep' = TRUE
    /\ synced' = FALSE /\ retry' = FALSE /\ attempts' = 0
    /\ recheckQueued' = FALSE /\ rechecked' = FALSE
    /\ UNCHANGED <<pv, sse, connected, drops, chain, rev, have, order, bf, bfGen, bfRev, bfVer>>

(* sse-wiring handleEvent: runFork a fiber chained on the session's tail. *)
DeliverEvent ==
    /\ wire /= <<>> /\ Head(wire).k = "ev"
    /\ wire' = Tail(wire)
    /\ chain' = Append(chain, [id |-> Head(wire).id, st |-> "queued"])
    /\ UNCHANGED <<pv, sse, connected, drops, gen, sweep, rev, have, order>>
    /\ UNCHANGED bfVars

(* ingress ingest: the fiber starts (after Fiber.await(previous)) and bumps
   historyRevisions before waiting on sessionGate. *)
LiveStartAt(i) ==
    /\ chain[i].st = "queued"
    /\ ChainAwaitsPrevious => i = 1
    /\ rev' = IF BackfillChecksRevision THEN rev + 1 ELSE rev
    /\ chain' = [chain EXCEPT ![i].st = "waiting"]
    /\ UNCHANGED <<pv, sse, connected, drops, wire, gen, sweep, have, order>>
    /\ UNCHANGED bfVars

(* Under sessionGate: ingestSessionEvent commits, then shouldStartBackfill /
   startBackfill (startBackfill is a no-op while one is in flight). *)
LiveApplyAt(i) ==
    LET id == chain[i].id
        terminal == id = N
        busy == bf /= "idle"
    IN
    /\ chain[i].st = "waiting"
    /\ bf /= "applied"    \* sessionGate is held from BfApply to BfCheck
    /\ have' = have \cup {id}
    /\ order' = Append(order, id)
    /\ chain' = Remove(chain, i)
    \* shouldStartBackfill, branch by branch
    /\ IF synced THEN UNCHANGED <<bf, recheckQueued, rechecked>>
       ELSE IF terminal /\ busy THEN recheckQueued' = TRUE /\ UNCHANGED <<bf, rechecked>>
       ELSE IF attempts < MaxAttempts
            THEN bf' = (IF busy THEN bf ELSE "queued") /\ UNCHANGED <<recheckQueued, rechecked>>
       ELSE IF ~terminal \/ rechecked THEN UNCHANGED <<bf, recheckQueued, rechecked>>
       ELSE rechecked' = TRUE /\ bf' = "queued" /\ UNCHANGED recheckQueued
    /\ UNCHANGED <<pv, sse, connected, drops, wire, gen, sweep, rev>>
    /\ UNCHANGED <<bfGen, bfRev, bfVer, retry, attempts, synced>>

(* onReconnect's forked per-session step under sessionGate: if the session row
   exists (hasProjectedSession), invalidateHistory, then startBackfill. *)
Sweep ==
    /\ sweep /\ bf /= "applied"    \* sessionGate
    /\ sweep' = FALSE
    /\ bf' = IF bf = "idle" THEN "queued" ELSE bf
    /\ UNCHANGED <<pv, sse, connected, drops, wire, gen, chain, rev, have, order>>
    /\ UNCHANGED <<bfGen, bfRev, bfVer, retry, attempts, synced, recheckQueued, rechecked>>

(* backfill(): the forked fiber reads the generation and captures historyRevision. *)
BfBegin ==
    /\ bf = "queued"
    /\ bf' = "fetching" /\ bfGen' = gen /\ bfRev' = rev
    /\ UNCHANGED <<pv, sse, connected, drops, wire, gen, sweep, chain, rev, have, order>>
    /\ UNCHANGED <<bfVer, retry, attempts, synced, recheckQueued, rechecked>>

(* fetchSessionMessages: REST returns everything emitted so far. *)
BfFetch ==
    /\ bf = "fetching"
    /\ bf' = "fetched" /\ bfVer' = pv
    /\ UNCHANGED <<pv, sse, connected, drops, wire, gen, sweep, chain, rev, have, order>>
    /\ UNCHANGED <<bfGen, bfRev, retry, attempts, synced, recheckQueued, rechecked>>

GenStale == gen /= bfGen
RevStale == BackfillChecksRevision /\ rev /= bfRev

(* How a backfill ends: applyBackfill's outer generation check, then either
   syncedSessions.add with the counters cleared (ok) or pendingAttempts + 1 and
   deferBackfill (also catchCause's path); then ensuring's three restart
   branches. Nothing is counted when the generation moved. *)
BfFinish(ok, genStale) ==
    LET s2 == synced \/ ok
        failed == ~genStale /\ ~ok
        a2 == IF ok THEN 0 ELSE IF failed THEN attempts + 1 ELSE attempts
        r2 == IF ok THEN FALSE ELSE retry \/ failed
        restartGen == genStale /\ ~s2
        restartRecheck == ~genStale /\ ~s2 /\ recheckQueued /\ ~rechecked /\ a2 >= MaxAttempts
        restartRetry == ~genStale /\ ~s2 /\ r2 /\ a2 < MaxAttempts
    IN
    /\ synced' = s2 /\ attempts' = a2
    /\ retry' = IF restartGen THEN FALSE ELSE r2
    /\ recheckQueued' = IF ok \/ restartRecheck THEN FALSE ELSE recheckQueued
    /\ rechecked' = IF ok THEN FALSE ELSE rechecked \/ restartRecheck
    /\ bf' = IF restartGen \/ restartRecheck \/ restartRetry THEN "queued" ELSE "idle"

(* backfill() after the fetch: post-fetch generation check, then under
   sessionGate applyBackfill's stale() check (generation, historyRevision) and
   the snapshot commit (ingestBatch, beforeCommit re-checks stale()). A stale
   snapshot dies into catchCause, then ensuring. A fresh one commits and keeps
   sessionGate until BfCheck. *)
BfApply ==
    /\ bf = "fetched"
    /\ IF GenStale \/ RevStale
       THEN BfFinish(FALSE, GenStale) /\ UNCHANGED have
       ELSE /\ have' = 1..bfVer /\ bf' = "applied"
            /\ UNCHANGED <<retry, attempts, synced, recheckQueued, rechecked>>
    /\ UNCHANGED <<pv, sse, connected, drops, wire, gen, sweep, chain, rev, order, bfGen, bfRev, bfVer>>

(* applyBackfill's history-check write, still under sessionGate but a write of
   its own (ingestion.ingestBatch with session.history_reconciled evidence), so
   a live event's historyRevisions bump or onReconnect's generation bump can
   land between the commit and it; `complete &&= !stale() && ...` then marks the
   committed snapshot incomplete. Then BfFinish. *)
BfCheck ==
    /\ bf = "applied"
    /\ BfFinish(~GenStale /\ ~RevStale, GenStale)
    /\ UNCHANGED <<pv, sse, connected, drops, wire, gen, sweep, chain, rev, have, order, bfGen, bfRev, bfVer>>

LiveStart == \E i \in 1..Len(chain) : LiveStartAt(i)
LiveApply == \E i \in 1..Len(chain) : LiveApplyAt(i)

Quiescent ==
    /\ pv = N /\ sse = "open" /\ wire = <<>> /\ chain = <<>> /\ bf = "idle" /\ ~sweep

Done == Quiescent /\ UNCHANGED vars

Next ==
    \/ Emit \/ Drop \/ ForeignDrop \/ Reopen
    \/ DeliverConn \/ DeliverEvent
    \/ LiveStart
    \/ LiveApply
    \/ Sweep \/ BfBegin \/ BfFetch \/ BfApply \/ BfCheck
    \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
    /\ pv \in 0..N /\ sse \in {"open", "backoff"} /\ connected \in BOOLEAN
    /\ bf \in {"idle", "queued", "fetching", "fetched", "applied"}
    /\ have \subseteq 1..N /\ attempts \in Nat

\* Live events commit in the order OpenCode emitted them.
LiveInOrder == \A i, j \in 1..Len(order) : i < j => order[i] < order[j]

\* A REST snapshot never erases a live event that already committed.
NoLiveWriteLost == \A i \in 1..Len(order) : order[i] \in have

\* While SSEStream is backing off, isConnected() does not report connected.
HealthHonest == sse = "backoff" => ~connected

\* Once everything has settled, the store holds every event OpenCode emitted,
\* including the ones sent while the connection was down.
GapRecovered == Quiescent => have = 1..N
=============================================================================
