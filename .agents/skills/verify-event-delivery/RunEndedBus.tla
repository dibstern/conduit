---------------------------- MODULE RunEndedBus ----------------------------
(***************************************************************************)
(* The raw SessionEventBus and its handoff-receipts subscriber.            *)
(* src/lib/domain/project-services/Services/session-event-bus.ts           *)
(*   makeSessionEventBusLive: PubSub.sliding({capacity}) for `publish`;    *)
(*   no ordinal, no `dropped` mark (unlike publishAdvance).                *)
(* src/lib/persistence/effect/commit-and-signal.ts: after the commit,      *)
(*   sessionEventBus.publish(stored, endedRunEvents) stamps runEnded.      *)
(* src/lib/domain/project-services/Services/handoff-receipts.ts            *)
(*   HandoffReceiptsLive: one bus.subscribe() drained by Stream.runForEach;*)
(*   a runEnded event awaits a SQL read and persistHandoffDelivered (a     *)
(*   commit that publishes its own event) before the next element.         *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS
    Runs,        \* runs whose end is published, e.g. {"A","B"}
    Capacity,    \* SESSION_EVENT_BUS_CAPACITY (256), shrunk
    MaxOther,    \* bound on other committed events (deltas, other sessions)
    DropSignal   \* FALSE: code. TRUE: a dropped publication marks a gap and
                 \* the subscriber re-reads completed runs (as advances do)

VARIABLES
    queue,       \* the subscriber's sliding queue: Seq of [kind, run]
    consumer,    \* "idle" | run id being receipted
    published,   \* runs whose runEnded event was published
    handled,     \* runs whose handoff receipt was written
    other,       \* other events published so far
    gap          \* a publication was dropped and not yet recovered

vars == <<queue, consumer, published, handled, other, gap>>

Idle == "idle"

\* PubSub.sliding: a full queue drops its oldest element to admit the new one.
Slide(q, e) == IF Len(q) < Capacity THEN Append(q, e) ELSE Append(Tail(q), e)
Drops(q) == Len(q) = Capacity

Init ==
    /\ queue = <<>>
    /\ consumer = Idle
    /\ published = {}
    /\ handled = {}
    /\ other = 0
    /\ gap = FALSE

(* commit-and-signal.ts: a run's terminal event commits; publish stamps runEnded. *)
RunEndPublished ==
    \E r \in Runs \ published :
        /\ published' = published \cup {r}
        /\ queue' = Slide(queue, [kind |-> "runEnded", run |-> r])
        /\ gap' = (gap \/ (DropSignal /\ Drops(queue)))
        /\ UNCHANGED <<consumer, handled, other>>

(* Any other committed event (text, tools, other sessions) on the same bus. *)
OtherEventPublished ==
    /\ other < MaxOther
    /\ other' = other + 1
    /\ queue' = Slide(queue, [kind |-> "other", run |-> Idle])
    /\ gap' = (gap \/ (DropSignal /\ Drops(queue)))
    /\ UNCHANGED <<consumer, published, handled>>

(* Stream.runForEach takes the next element; non-runEnded events are skipped. *)
SubscriberTakes ==
    /\ consumer = Idle
    /\ queue # <<>>
    /\ queue' = Tail(queue)
    /\ consumer' = IF Head(queue).kind = "runEnded" THEN Head(queue).run ELSE Idle
    /\ UNCHANGED <<published, handled, other, gap>>

(* The SQL read and persistHandoffDelivered finish; that commit publishes  *)
(* the receipt event into the same bus.                                    *)
SubscriberRecords ==
    /\ consumer # Idle
    /\ handled' = handled \cup {consumer}
    /\ consumer' = Idle
    /\ queue' = Slide(queue, [kind |-> "other", run |-> Idle])
    /\ gap' = (gap \/ (DropSignal /\ Drops(queue)))
    /\ UNCHANGED <<published, other>>

(* Variant only: on a gap, re-read every completed run from the store. *)
SubscriberRecovers ==
    /\ DropSignal /\ gap /\ consumer = Idle
    /\ handled' = handled \cup published
    /\ gap' = FALSE
    /\ UNCHANGED <<queue, consumer, published, other>>

Done == consumer = Idle /\ queue = <<>> /\ ~gap /\ UNCHANGED vars

Next ==
    \/ RunEndPublished
    \/ OtherEventPublished
    \/ SubscriberTakes
    \/ SubscriberRecords
    \/ SubscriberRecovers
    \/ Done

Spec ==
    /\ Init /\ [][Next]_vars
    /\ WF_vars(SubscriberTakes) /\ WF_vars(SubscriberRecords) /\ WF_vars(SubscriberRecovers)

Queued(r) == \E i \in 1..Len(queue) : queue[i].kind = "runEnded" /\ queue[i].run = r

(* Every published run end is receipted, in hand, queued, or covered by a  *)
(* gap the subscriber will recover from.                                   *)
NoRunEndLost == \A r \in published : r \in handled \/ r = consumer \/ Queued(r) \/ gap

(* Every run that ends gets its handoff receipt. *)
EveryRunReceipted == <>[](published \subseteq handled)
=============================================================================
