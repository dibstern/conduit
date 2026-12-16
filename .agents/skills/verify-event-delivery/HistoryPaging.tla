--------------------------- MODULE HistoryPaging ---------------------------
(***************************************************************************)
(* Loading older transcript pages while the session streams.               *)
(* src/lib/frontend/stores/transcript.svelte.ts loadOlder (latest window)  *)
(* and src/lib/frontend/components/chat/HistoryLoader.svelte canPage +     *)
(* IntersectionObserver. The user sits at the top of the transcript, so    *)
(* the history sentinel is visible.                                        *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    Pages,        \* older pages the server holds before the loaded window
    MaxRemovals,  \* bound on envelopes that remove a held row (rewind/revert)
    Policy        \* page reply discard rule:
                  \*   "any"     - code: discard if transcript !== entry
                  \*   "none"    - broken: never discard
                  \*   "removal" - discard only if a held row was removed

VARIABLES
    page,         \* "idle" | "inflight": transcript.svelte.ts `paging`
    crossedTail,  \* a live envelope replaced the entry since the request
    crossedRemove,\* an envelope removed a held row since the request
    loaded,       \* older pages merged into the transcript
    resurrected,  \* a merged page brought back a row a newer envelope removed
    removals,
    streaming     \* the session's run is still producing envelopes

vars == <<page, crossedTail, crossedRemove, loaded, resurrected, removals, streaming>>

Init ==
    /\ page = "idle"
    /\ crossedTail = FALSE /\ crossedRemove = FALSE
    /\ loaded = 0 /\ resurrected = FALSE /\ removals = 0
    /\ streaming = TRUE

(* HistoryLoader: canPage (historyHasMore, !historyLoading, !pageError)    *)
(* becomes true -> a fresh IntersectionObserver fires for the visible      *)
(* sentinel -> loadOlder: captures `entry`, sets historyLoading, sends     *)
(* LoadMoreHistory. One synchronous call.                                  *)
LoaderRequestsPage ==
    /\ page = "idle"
    /\ loaded < Pages
    /\ page' = "inflight"
    /\ crossedTail' = FALSE /\ crossedRemove' = FALSE
    /\ UNCHANGED <<loaded, resurrected, removals, streaming>>

(* A live SubscribeSessionDetail envelope: applyTranscriptEnvelope gives a *)
(* new entry and the feed assigns slot.messages.transcript = body.entry.   *)
StreamEnvelope ==
    /\ streaming
    /\ crossedTail' = (page = "inflight" \/ crossedTail)
    /\ UNCHANGED <<page, crossedRemove, loaded, resurrected, removals, streaming>>

(* An envelope that removes a held row (rewind, revert, same-sequence edit). *)
RemoveEnvelope ==
    /\ removals < MaxRemovals
    /\ removals' = removals + 1
    /\ crossedTail' = (page = "inflight" \/ crossedTail)
    /\ crossedRemove' = (page = "inflight" \/ crossedRemove)
    /\ UNCHANGED <<page, loaded, resurrected, streaming>>

(* LoadMoreHistory reply: `.then` merges unless the identity check discards,*)
(* `.finally` clears historyLoading and paging. Both run in one microtask   *)
(* turn, before the next WebSocket message.                                 *)
PageReturns ==
    /\ page = "inflight"
    /\ LET discard == CASE Policy = "any"     -> crossedTail
                        [] Policy = "none"    -> FALSE
                        [] Policy = "removal" -> crossedRemove
       IN /\ loaded' = IF discard THEN loaded ELSE loaded + 1
          /\ resurrected' = (resurrected \/ (~discard /\ crossedRemove))
    /\ page' = "idle"
    /\ UNCHANGED <<crossedTail, crossedRemove, removals, streaming>>

(* The run finishes; no more live envelopes. *)
RunEnds ==
    /\ streaming
    /\ streaming' = FALSE
    /\ UNCHANGED <<page, crossedTail, crossedRemove, loaded, resurrected, removals>>

Done == page = "idle" /\ loaded = Pages /\ UNCHANGED vars

Next ==
    \/ LoaderRequestsPage
    \/ StreamEnvelope
    \/ RemoveEnvelope
    \/ PageReturns
    \/ RunEnds
    \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(LoaderRequestsPage) /\ WF_vars(PageReturns)

(* Scrolling to the top loads all older history, even while the run streams. *)
HistoryLoads == <>(loaded = Pages)

(* A merged older page never brings back a row that a newer envelope removed. *)
NoResurrectedRow == ~resurrected

TypeOK ==
    /\ page \in {"idle", "inflight"}
    /\ loaded \in 0..Pages
    /\ removals \in 0..MaxRemovals
=============================================================================
