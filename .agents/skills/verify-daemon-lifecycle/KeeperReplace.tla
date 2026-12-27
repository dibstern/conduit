------------------------------ MODULE KeeperReplace ------------------------------
(* One Keeper and the Daemon Generations it runs in turn: the first boot, then each
   Replace the serving generation asks for. A Replace spawns a candidate and waits for
   warmed (the warm-up deadline kills it), holds new connections, steps the old
   generation down keeping its children and waits for it to exit (the step-down deadline
   SIGKILLs it), sends takeOver, waits for serving, binds a changed port (keeping the old
   one when that fails), answers listening and passes the held connections on. A replace
   asked for during a Replace sets the replace-queued flag. A signal or ask{stop} makes
   the Keeper's one stop decision at any point of a Replace. A serving generation lost
   unasked once a generation said it started is restarted after a backoff, and connections
   are held meanwhile (the hold cap may close them). A Replace that finds the Keeper's own
   files changed steps down keeping the children and exits 75 (self-update).
   Code: src/lib/keeper/keeper.ts. *)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxGen,        \* generations one run spawns, the first boot's included
    HoldFirst,     \* a warmed candidate stops routing before the old generation steps down
    WaitForExit,   \* takeOver goes out only once the old generation has exited
    LeaseGuards,   \* Takeover takes the server lease first and fails fast when it is held
    KeepOldPort,   \* a port change keeps the old listener until the new one is bound
    Coalesce,      \* a replace asked for during a Replace is queued, not started
    RoutedStops,   \* the Keeper takes ask{stop} only from the generation it routes to
    SettlesOnExit, \* the Keeper acts when its last generation exits: it exits or restarts one
    RestartsLost,  \* a generation lost unasked after one said it started is restarted
    UpdateKeeps    \* a self-update steps down keeping the children

None == 0
Gens == 1..MaxGen
\* A spawned generation that has not exited.
Live == {"warming", "warmed", "takingOver", "holding", "binding", "serving", "down"}
\* Spawned and not serving yet.
Starting == {"warming", "warmed", "takingOver", "holding", "binding"}

VARIABLES
    keeper,     \* "running", or the exit code it left with: "exit0", "exit1" or "exit75"
    gen,        \* [Gens -> {"none", "exited"} \cup Live]
    told,       \* [Gens -> {"none", "keep", "stop"}]: the first stepDown each generation got
    store,      \* the generations that hold the server lease
    orphans,    \* children no generation holds, kept by the last holder to exit
    next,       \* the next generation to spawn
    serving,    \* Keeper: the serving child until it exits, None when there is none
    candidate,  \* Keeper: the candidate child, None when no Replace is in flight
    warmed,     \* Keeper: the candidate warmed, so new connections wait for it
    queued,     \* Keeper: the replace-queued flag
    decision,   \* Keeper: the stop decision, "none", "keep" (a signal) or "stop" (ask{stop})
    bound,      \* Keeper: the main port has a listener
    held,       \* Keeper: it holds a connection it has not passed on
    backoff,    \* Keeper: it waits out a backoff before it restarts a lost generation
    opened,     \* ghost: the main port was bound once
    started,    \* Keeper: a generation said it started, so its startup ran
    refused,    \* ghost: a connection was refused after the main port was first bound
    lost,       \* ghost: a connection went to the old generation after the candidate warmed
    stopAsked,  \* ghost: the Keeper took ask{stop} as its stop decision
    killed      \* ghost: a generation stopped its children

vars == <<keeper, gen, told, store, orphans, next, serving, candidate, warmed, queued,
          decision, bound, held, backoff, opened, started, refused, lost, stopAsked, killed>>

TypeOK ==
    /\ keeper \in {"running", "exit0", "exit1", "exit75"}
    /\ gen \in [Gens -> {"none", "exited"} \cup Live]
    /\ told \in [Gens -> {"none", "keep", "stop"}]
    /\ store \subseteq Gens
    /\ orphans \in BOOLEAN
    /\ next \in 1..(MaxGen + 1)
    /\ serving \in Gens \cup {None} /\ candidate \in Gens \cup {None}
    /\ warmed \in BOOLEAN /\ queued \in BOOLEAN
    /\ decision \in {"none", "keep", "stop"}
    /\ bound \in BOOLEAN /\ held \in BOOLEAN /\ backoff \in BOOLEAN
    /\ opened \in BOOLEAN /\ started \in BOOLEAN /\ refused \in BOOLEAN /\ lost \in BOOLEAN
    /\ stopAsked \in BOOLEAN /\ killed \in BOOLEAN

Running == keeper = "running"
\* keeper.ts exitCode: 0 a full stop, 75 a signal or a self-update, 1 a failed first start.
CodeOf(d) == CASE d = "stop" -> "exit0" [] d = "keep" -> "exit75" [] OTHER -> "exit1"
Code == CodeOf(decision)
\* keeper.ts routeTo: nobody while a warmed candidate waits to take over.
RouteTo == IF HoldFirst /\ candidate # None /\ warmed THEN None ELSE serving
\* keeper.ts replace awaits the old generation's exit before it looks at the candidate again.
AwaitsOld == WaitForExit /\ candidate # None /\ warmed /\ serving # None
\* The generation answering RPCs: the serving one, also while it steps down.
Answers(g) == g = serving /\ gen[g] \in {"serving", "down"}

\* The Keeper spawns the first generation at start. A previous Keeper may have left
\* kept children.
Init ==
    /\ keeper = "running"
    /\ gen = [g \in Gens |-> IF g = 1 THEN "warming" ELSE "none"]
    /\ told = [g \in Gens |-> "none"]
    /\ store = {}
    /\ orphans \in BOOLEAN
    /\ next = 2
    /\ serving = None /\ candidate = 1 /\ warmed = FALSE /\ queued = FALSE
    /\ decision = "none"
    /\ bound = FALSE /\ held = FALSE /\ backoff = FALSE
    /\ opened = FALSE /\ started = FALSE /\ refused = FALSE /\ lost = FALSE
    /\ stopAsked = FALSE /\ killed = FALSE

\* The generation leaves the store; its children outlive it unless it stopped them.
Released(g, stopped) ==
    /\ store' = store \ {g}
    /\ orphans' = IF g \in store THEN ~stopped ELSE orphans
    /\ killed' = (killed \/ (g \in store /\ stopped))

\* keeper.ts recover: nothing serves and no Replace is in flight. A Keeper that decided
\* to stop, or whose first generation never said it started, exits; any other waits out
\* a backoff and then restarts the generation, holding new connections meanwhile.
Recovers ==
    IF decision = "none" /\ started /\ RestartsLost
    THEN backoff' = TRUE /\ UNCHANGED <<keeper, held>>
    ELSE keeper' = Code /\ held' = FALSE /\ UNCHANGED backoff

\* keeper.ts settle: every child's exit handler. The serving child's exit, with no
\* Replace in flight, leaves the Keeper to recover.
ServingGone(g) ==
    IF Running /\ g = serving
    THEN /\ serving' = None
         /\ IF candidate = None /\ SettlesOnExit
            THEN Recovers
            ELSE UNCHANGED <<keeper, held, backoff>>
    ELSE UNCHANGED <<serving, keeper, held, backoff>>

\* keeper.ts decide: the first request wins. The serving generation gets stepDown, and so
\* does a candidate already sent takeOver; any other candidate holds nothing and is killed.
\* With neither, as during a backoff, the Keeper exits at once.
Decide(choice) ==
    IF decision # "none"
    THEN UNCHANGED <<decision, told, gen, store, orphans, killed, keeper>>
    ELSE LET takingOver == candidate # None /\ warmed /\ serving = None
             doomed == candidate # None /\ ~takingOver /\ gen[candidate] \in Live
         IN /\ decision' = choice
            /\ told' = [g \in Gens |->
                   IF told[g] = "none" /\ (g = serving \/ (takingOver /\ g = candidate))
                   THEN choice ELSE told[g]]
            /\ gen' = IF doomed THEN [gen EXCEPT ![candidate] = "exited"] ELSE gen
            /\ IF doomed THEN Released(candidate, FALSE)
               ELSE UNCHANGED <<store, orphans, killed>>
            /\ keeper' = IF serving = None /\ candidate = None THEN CodeOf(choice) ELSE keeper

\* keeper.ts replace, its first step: spawn a candidate. A Keeper whose own files changed
\* on disk decides to stop instead, keeping the children, and exits 75 so its supervisor
\* starts the new Keeper (self-update).
StartsReplace ==
    /\ queued' = FALSE
    /\ \/ /\ next <= MaxGen
          /\ gen' = [gen EXCEPT ![next] = "warming"]
          /\ candidate' = next /\ next' = next + 1 /\ warmed' = FALSE
          /\ UNCHANGED <<keeper, told, store, orphans, killed, decision>>
       \/ /\ Decide(IF UpdateKeeps THEN "keep" ELSE "stop")
          /\ UNCHANGED <<candidate, next, warmed>>

-----------------------------------------------------------------------------
\* The daemon side.

\* keeper-link.ts takeOver: Warm-up done, the link sends warmed{buildId}.
Warms(g) ==
    /\ gen[g] = "warming"
    /\ gen' = [gen EXCEPT ![g] = "warmed"]
    /\ UNCHANGED <<keeper, told, store, orphans, next, serving, candidate, warmed, queued,
                   decision, bound, held, backoff, opened, started, refused, lost, stopAsked, killed>>

\* daemon-foreground.ts serverLease: BEGIN IMMEDIATE with timeout 0, before the store
\* opens. Held by another generation, the start fails. The holder adopts kept children.
TakesLease(g) ==
    /\ gen[g] = "takingOver"
    /\ IF LeaseGuards /\ store # {}
       THEN /\ gen' = [gen EXCEPT ![g] = "down"]
            /\ UNCHANGED <<store, orphans>>
       ELSE /\ gen' = [gen EXCEPT ![g] = "holding"]
            /\ store' = store \cup {g}
            /\ orphans' = FALSE
    /\ UNCHANGED <<keeper, told, next, serving, candidate, warmed, queued, decision, bound,
                   held, backoff, opened, started, refused, lost, stopAsked, killed>>

\* keeper-link.ts serve: the ready point; serving{endpoints}, then wait for listening.
Serves(g) ==
    /\ gen[g] = "holding"
    /\ gen' = [gen EXCEPT ![g] = "binding"]
    /\ UNCHANGED <<keeper, told, store, orphans, next, serving, candidate, warmed, queued,
                   decision, bound, held, backoff, opened, started, refused, lost, stopAsked, killed>>

\* daemon-foreground.ts: the step-down starts once the start is done and a stepDown came.
StepsDown(g) ==
    /\ gen[g] = "serving" /\ told[g] # "none"
    /\ gen' = [gen EXCEPT ![g] = "down"]
    /\ UNCHANGED <<keeper, told, store, orphans, next, serving, candidate, warmed, queued,
                   decision, bound, held, backoff, opened, started, refused, lost, stopAsked, killed>>

\* The daemon exits after its step-down or a failed start; only a stop stops its children.
Exits(g) ==
    /\ gen[g] = "down"
    /\ gen' = [gen EXCEPT ![g] = "exited"]
    /\ Released(g, told[g] = "stop")
    /\ ServingGone(g)
    /\ UNCHANGED <<told, next, candidate, warmed, queued, decision, bound, opened, started, refused,
                   lost, stopAsked>>

\* A crash anywhere: the warm crash, or a later one. Its children are detached and
\* outlive it. A crash while stopping them for a stop is left out (see SKILL.md). The
\* Keeper stops routing to a crashed generation once its IPC channel closes, so the
\* crash and its exit are one step.
Crashes(g) ==
    /\ gen[g] \in Live /\ told[g] # "stop"
    /\ gen' = [gen EXCEPT ![g] = "exited"]
    /\ Released(g, FALSE)
    /\ ServingGone(g)
    /\ UNCHANGED <<told, next, candidate, warmed, queued, decision, bound, opened, started, refused,
                   lost, stopAsked>>

\* daemon-ws-rpc-layer.ts RestartWithConfig relays ask{replace}, also from a generation
\* stepping down. During a Replace it sets the replace-queued flag; a stopping Keeper
\* ignores it.
AsksReplace(g) ==
    /\ Running /\ Answers(g) /\ decision = "none"
    /\ IF candidate # None /\ Coalesce
       THEN /\ queued' = TRUE
            /\ UNCHANGED <<keeper, gen, told, store, orphans, killed, next, candidate, warmed,
                           decision>>
       ELSE StartsReplace
    /\ UNCHANGED <<serving, bound, held, backoff, opened, started, refused, lost, stopAsked>>

\* `conduit stop` relayed as ask{stop}. From a generation it does not route to the Keeper
\* ignores it; that daemon answers from its own step-down ("restarting, not stopping").
AsksStop(g) ==
    /\ Running /\ Answers(g)
    /\ IF (RoutedStops => g = RouteTo) /\ decision = "none"
       THEN Decide("stop") /\ stopAsked' = TRUE
       ELSE UNCHANGED <<decision, told, gen, store, orphans, killed, keeper, stopAsked>>
    /\ UNCHANGED <<next, serving, candidate, warmed, queued, bound, held, backoff, opened, started,
                   refused, lost>>

-----------------------------------------------------------------------------
\* The Keeper side.

\* SIGTERM or the first SIGINT: stop, keeping the children.
Signal ==
    /\ Running /\ decision = "none"
    /\ Decide("keep")
    /\ UNCHANGED <<next, serving, candidate, warmed, queued, bound, held, backoff, opened, started,
                   refused, lost, stopAsked>>

\* keeper.ts replace: warmed arrives. Hold new connections, then step the old generation
\* down keeping its children. With no old generation, takeOver goes out at once.
KeeperHearsWarmed ==
    /\ Running /\ candidate # None /\ ~warmed /\ gen[candidate] = "warmed"
    /\ warmed' = TRUE
    /\ told' = IF serving # None /\ told[serving] = "none"
               THEN [told EXCEPT ![serving] = "keep"] ELSE told
    /\ gen' = IF serving = None \/ ~WaitForExit
              THEN [gen EXCEPT ![candidate] = "takingOver"] ELSE gen
    /\ UNCHANGED <<keeper, store, orphans, next, serving, candidate, queued, decision, bound,
                   held, backoff, opened, started, refused, lost, stopAsked, killed>>

\* keeper.ts replace: the old generation exited, so takeOver goes out, unless the Keeper
\* decided to stop meanwhile: then it kills the candidate.
KeeperSendsTakeOver ==
    /\ Running /\ candidate # None /\ warmed /\ serving = None
    /\ gen[candidate] = "warmed"
    /\ IF decision = "none"
       THEN /\ gen' = [gen EXCEPT ![candidate] = "takingOver"]
            /\ UNCHANGED <<store, orphans, killed>>
       ELSE /\ gen' = [gen EXCEPT ![candidate] = "exited"]
            /\ Released(candidate, FALSE)
    /\ UNCHANGED <<keeper, told, next, serving, candidate, warmed, queued, decision, bound,
                   held, backoff, opened, started, refused, lost, stopAsked>>

\* The warm-up deadline: a candidate the Keeper has not heard warmed in time is killed.
WarmUpDeadline ==
    /\ Running /\ candidate # None /\ ~warmed /\ gen[candidate] \in {"warming", "warmed"}
    /\ gen' = [gen EXCEPT ![candidate] = "exited"]
    /\ UNCHANGED <<keeper, told, store, orphans, next, serving, candidate, warmed, queued,
                   decision, bound, held, backoff, opened, started, refused, lost, stopAsked, killed>>

\* The step-down deadline: an old generation still stepping down is SIGKILLed.
StepDownDeadline ==
    /\ Running /\ candidate # None /\ warmed /\ serving # None
    /\ gen[serving] \in Live
    /\ gen' = [gen EXCEPT ![serving] = "exited"]
    /\ Released(serving, FALSE)
    /\ ServingGone(serving)
    /\ UNCHANGED <<told, next, candidate, warmed, queued, decision, bound, opened, started, refused,
                   lost, stopAsked>>

\* keeper.ts replace: serving arrives. Bind a new or changed port, answer listening, and
\* pass the held connections on. A first port that can't be bound fails the start; a
\* port change that fails keeps the old listener, and the daemon logs the error.
Listens ==
    /\ Running /\ candidate # None /\ gen[candidate] = "binding"
    /\ \/ /\ bound \/ ~opened                     \* the port binds, or is unchanged
          /\ gen' = [gen EXCEPT ![candidate] = "serving"]
          /\ bound' = TRUE /\ opened' = TRUE
          /\ serving' = candidate /\ held' = FALSE
          /\ candidate' = None /\ warmed' = FALSE
       \/ /\ ~bound                               \* no port at all: the start fails
          /\ gen' = [gen EXCEPT ![candidate] = "down"]
          /\ UNCHANGED <<bound, opened, serving, held, candidate, warmed>>
       \/ /\ bound /\ KeepOldPort                 \* a change fails, the old port stays
          /\ gen' = [gen EXCEPT ![candidate] = "serving"]
          /\ UNCHANGED <<bound, opened>>
          /\ serving' = candidate /\ held' = FALSE
          /\ candidate' = None /\ warmed' = FALSE
       \/ /\ bound /\ ~KeepOldPort                \* closes the old port, then the bind fails
          /\ bound' = FALSE
          /\ gen' = [gen EXCEPT ![candidate] = "down"]
          /\ UNCHANGED <<opened, serving, held, candidate, warmed>>
    /\ UNCHANGED <<keeper, told, store, orphans, next, queued, decision, backoff, started,
                   refused, lost, stopAsked, killed>>

\* daemon-foreground.ts startup ends with KeeperLink.started; the Keeper's spawn handler
\* records it. Startup runs once the generation serves.
Starts(g) ==
    /\ Running /\ gen[g] = "serving" /\ ~started
    /\ started' = TRUE
    /\ UNCHANGED <<keeper, gen, told, store, orphans, next, serving, candidate, warmed, queued,
                   decision, bound, held, backoff, opened, refused, lost, stopAsked, killed>>

\* keeper.ts endReplace: the candidate is gone (a crash, a deadline, a stop or a failed
\* start). The old generation keeps serving if it still can, and gets the held
\* connections; with none, the Keeper recovers.
ReplaceEnds ==
    /\ Running /\ candidate # None /\ gen[candidate] = "exited" /\ ~AwaitsOld
    /\ candidate' = None /\ warmed' = FALSE
    /\ IF serving = None
       THEN Recovers
       ELSE held' = FALSE /\ UNCHANGED <<keeper, backoff>>
    /\ UNCHANGED <<gen, told, store, orphans, next, serving, queued, decision, bound, opened, started,
                   refused, lost, stopAsked, killed>>

\* keeper.ts endReplace: once a Replace ends with a generation serving, the queued one
\* starts, unless the Keeper is stopping.
RunsQueued ==
    /\ Running /\ queued /\ candidate = None /\ serving # None /\ decision = "none"
    /\ StartsReplace
    /\ UNCHANGED <<serving, bound, held, backoff, opened, started, refused, lost, stopAsked>>

\* keeper.ts recover: the backoff ends and the Keeper restarts the generation on the build
\* on disk, through a Replace with nothing serving.
Restarts ==
    /\ Running /\ backoff /\ decision = "none"
    /\ backoff' = FALSE
    /\ StartsReplace
    /\ UNCHANGED <<serving, bound, held, opened, started, refused, lost, stopAsked>>

\* keeper.ts hold: a connection held past the hold cap is closed. It was not refused: its
\* client waited for a generation that took too long to come.
HoldCap ==
    /\ Running /\ held
    /\ held' = FALSE
    /\ UNCHANGED <<keeper, gen, told, store, orphans, next, serving, candidate, warmed, queued,
                   decision, bound, backoff, opened, started, refused, lost, stopAsked, killed>>

\* A client connects to the main port. The CLI socket is bound for the Keeper's life.
Connects ==
    /\ Running
    /\ IF ~bound
       THEN /\ refused' = (refused \/ opened)
            /\ UNCHANGED <<held, lost>>
       ELSE IF RouteTo # None
            THEN /\ lost' = (lost \/ (candidate # None /\ warmed))
                 /\ UNCHANGED <<held, refused>>
            ELSE /\ held' = TRUE
                 /\ UNCHANGED <<refused, lost>>
    /\ UNCHANGED <<keeper, gen, told, store, orphans, next, serving, candidate, warmed, queued,
                   decision, bound, backoff, opened, started, stopAsked, killed>>

Done == ~Running /\ UNCHANGED vars

Next ==
    \/ \E g \in Gens :
        \/ Warms(g) \/ TakesLease(g) \/ Serves(g) \/ StepsDown(g) \/ Exits(g)
        \/ Crashes(g) \/ AsksReplace(g) \/ AsksStop(g) \/ Starts(g)
    \/ Signal \/ KeeperHearsWarmed \/ KeeperSendsTakeOver \/ WarmUpDeadline
    \/ StepDownDeadline \/ Listens \/ ReplaceEnds \/ RunsQueued \/ Restarts \/ HoldCap
    \/ Connects \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* The server lease is the only authority on store access: never two holders.
OneStoreHolder == Cardinality(store) <= 1

\* Once the main port is bound, no connection is refused while the Keeper runs: across
\* every Replace and its failures, a port change that fails, and a crash and its backoff.
\* Held connections are closed only by the hold cap (HoldCap) or the Keeper's exit.
NoRefused == ~refused

\* Once the candidate warms, every new connection waits for it, none for the old one.
HeldForNext == ~lost

\* Replaces asked for during a Replace coalesce: one candidate at a time.
OneCandidate == Cardinality({g \in Gens : gen[g] \in Starting}) <= 1

\* Exit 0 leaves no child running, even when the stop came during a Replace.
StopIsFull == keeper = "exit0" => ~orphans

\* A running Keeper has a live generation, waits out a backoff to restart one, or is about
\* to see its candidate is gone.
NeverEmpty ==
    Running => \/ \E g \in Gens : gen[g] \in Live
               \/ candidate # None /\ gen[candidate] = "exited"
               \/ backoff

\* Once a generation said it started the Keeper never exits 1: a generation lost unasked
\* is restarted after a backoff, and only a stop decision ends the Keeper.
CrashRestarts == keeper = "exit1" => ~started

\* Only `conduit stop` stops the runners: a crash, its restart, a Replace, a signal and a
\* self-update all keep them.
OnlyStopKills == killed => stopAsked
=============================================================================
