---------------------------- MODULE FeedGrants ----------------------------
(***************************************************************************)
(* One browser page's control socket (src/lib/frontend/transport/          *)
(* shared-client.ts): its EventDelivery (src/lib/server/event-audiences.ts *)
(* EventDelivery), the tab's ViewSession selection, the selected session's *)
(* feed (e.g. SubscribeTodos via todo.svelte.ts) and a Task Drawer child   *)
(* feed (SubscribeRecaps / SubscribeSessionDiff for a Child Session shown  *)
(* by TaskDrawer.svelte while the parent stays selected).                  *)
(*                                                                         *)
(* One project, one tab (clientId). The stream socket has no selection and *)
(* is not modelled.                                                        *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Sessions,      \* sessions the sidebar can select, e.g. {"S1","S2"}
    Child,         \* the Child Session the Task Drawer shows
    MaxSwitches,   \* bound on user session switches
    InOrder,       \* TRUE: ViewSession RPCs land in send order
    RestartOnEnd,  \* TRUE: supervise.ts restarts a feed that ends cleanly
    DrawerOpens    \* TRUE: the user may open the Task Drawer

None == "none"
Feeds == {"sel", "child"}

VARIABLES
    want,       \* selection.svelte.ts shown.sessionId (placedKey)
    pending,    \* ViewSession RPCs sent, not yet at selectSession (Seq)
    selected,   \* EventDelivery.selected.get(tabId) sessions; None = no entry
    phase,      \* feed -> "off" | "opening" | "live" | "ended"
    target,     \* feed -> session id the feed subscribes to
    grant,      \* feed -> its EventDelivery.subscriptions entry still holds target
    switches

vars == <<want, pending, selected, phase, target, grant, switches>>

\* EventDelivery.hasSelection: set by setClientSession, never reset.
HasSelection == selected # None

\* EventDelivery.allowed: sessions pass only if !hasSelection || selected.has(id)
Allowed(s, sel) == sel = None \/ s = sel

\* EventDelivery.covers -> delivers(audience, interests): interests are the
\* union of stored subscriptions and allowed(selected view).
Covers(s, sel, g, t) == s = sel \/ \E f \in Feeds : g[f] /\ t[f] = s

Init ==
    /\ \E s \in Sessions :
         /\ want = s
         /\ pending = <<s>>                \* first placedKey effect fires ViewSession
         /\ target = [f \in Feeds |-> IF f = "sel" THEN s ELSE Child]
    /\ selected = None
    /\ phase = [f \in Feeds |-> IF f = "sel" THEN "opening" ELSE "off"]
    /\ grant = [f \in Feeds |-> FALSE]
    /\ switches = 0

(* selection.svelte.ts: placedKey changes -> `void rpc("ViewSession")`,     *)
(* then the feed effect disposes the old feed and opens one for the new    *)
(* session (viewTodos). The old feed's subscription is released.           *)
UserSelects ==
    /\ switches < MaxSwitches
    /\ \E s \in Sessions \ {want} :
         /\ want' = s
         /\ pending' = Append(pending, s)
         /\ phase' = [phase EXCEPT !["sel"] = "opening"]
         /\ target' = [target EXCEPT !["sel"] = s]
         /\ grant' = [grant EXCEPT !["sel"] = FALSE]
    /\ switches' = switches + 1
    /\ UNCHANGED selected

(* ws-rpc.ts routeHandler (projectOf, resolveContext) -> session.ts       *)
(* switchClientToSession -> session-activity.ts selectSession ->           *)
(* EventDelivery.setClientSession: selected.set, hasSelection = true,      *)
(* re-filter every subscription with allowed(), then changed() runs each  *)
(* untilUncovered check synchronously, latching covered = false.           *)
(* One synchronous JS call: atomic.                                        *)
ServerSelects ==
    /\ pending # <<>>
    /\ \E i \in IF InOrder THEN {1} ELSE 1..Len(pending) :
         LET s == pending[i]
             g2 == [f \in Feeds |-> grant[f] /\ Allowed(target[f], s)]
         IN /\ selected' = s
            /\ pending' = SubSeq(pending, 1, i - 1) \o SubSeq(pending, i + 1, Len(pending))
            /\ phase' = [f \in Feeds |->
                           IF phase[f] = "live" /\ ~Covers(target[f], s, g2, target)
                           THEN "ended" ELSE phase[f]]
            /\ grant' = [f \in Feeds |->
                           IF phase'[f] = "ended" THEN FALSE ELSE g2[f]]
    /\ UNCHANGED <<want, target, switches>>

(* event-delivery.ts deliverEventStream after the async address lookup:   *)
(* delivery.subscription(interestsFor(audience)) stores allowed(), then    *)
(* `if (!delivery.covers(audience)) return Stream.empty` - a clean end.    *)
FeedSubscribes(f) ==
    /\ phase[f] = "opening"
    /\ LET g == Allowed(target[f], selected)
           g2 == [grant EXCEPT ![f] = g]
           ok == Covers(target[f], selected, g2, target)
       IN /\ phase' = [phase EXCEPT ![f] = IF ok THEN "live" ELSE "ended"]
          /\ grant' = [grant EXCEPT ![f] = ok /\ g]
    /\ UNCHANGED <<want, pending, selected, target, switches>>

(* supervise.ts: a clean end logs "feed ended; restarting", backs off,     *)
(* and re-subscribes (resumeStream alone would stop here).                 *)
SuperviseRestarts(f) ==
    /\ RestartOnEnd
    /\ phase[f] = "ended"
    /\ phase' = [phase EXCEPT ![f] = "opening"]
    /\ UNCHANGED <<want, pending, selected, target, grant, switches>>

(* TaskDrawer.svelte: MessageList sessionId={task.sessionId} -> TurnActivity *)
(* recap.connect / ActivityRow ToolDiff open a Child Session feed on the     *)
(* control socket.                                                           *)
UserOpensDrawer ==
    /\ DrawerOpens
    /\ phase["child"] = "off"
    /\ phase' = [phase EXCEPT !["child"] = "opening"]
    /\ UNCHANGED <<want, pending, selected, target, grant, switches>>

Quiet ==
    /\ pending = <<>>
    /\ \A f \in Feeds : phase[f] # "opening" /\ (phase[f] = "ended" => ~RestartOnEnd)

Done == Quiet /\ UNCHANGED vars

Next ==
    \/ UserSelects
    \/ ServerSelects
    \/ \E f \in Feeds : FeedSubscribes(f)
    \/ \E f \in Feeds : SuperviseRestarts(f)
    \/ UserOpensDrawer
    \/ Done

Spec ==
    /\ Init /\ [][Next]_vars
    /\ WF_vars(ServerSelects)
    /\ \A f \in Feeds : WF_vars(FeedSubscribes(f)) /\ WF_vars(SuperviseRestarts(f))

(* The page's selected session ends up with a live feed for it. *)
SelectedFeedSettles == <>[](phase["sel"] = "live" /\ target["sel"] = want)

(* A Child Session the drawer shows ends up with a live feed. *)
DrawerFeedSettles == <>[](phase["child"] \in {"off", "live"})

TypeOK ==
    /\ want \in Sessions
    /\ selected \in Sessions \cup {None}
    /\ phase \in [Feeds -> {"off", "opening", "live", "ended"}]
    /\ grant \in [Feeds -> BOOLEAN]
=============================================================================
