------------------------------- MODULE KeeperLink -------------------------------
(* The Keeper and its link to the Daemon Generation it spawns: the CLI socket bound
   at start, the main port bound on the first serving, connections held until
   `listening`, the server lease at takeover, and the interim stop paths (the daemon
   keeps its own signal handling; the Keeper waits for its child, then exits).
   A second Keeper starts either while the first runs (it must exit 1) or after the
   first was killed (the service manager's restart). That gives two Daemon
   Generations around one store: the first steps down when its IPC channel closes.
   Code: src/lib/keeper/keeper.ts, src/lib/domain/daemon/Layers/keeper-link.ts. *)
EXTENDS Naturals, FiniteSets

CONSTANTS
    LeaseGuards,  \* Takeover takes the server lease first and fails fast when it is held. TRUE on HEAD
    ListenFirst,  \* the Keeper answers `listening` before it passes a connection. TRUE on HEAD
    ProbeSocket,  \* a starting Keeper connects to the CLI socket before unlinking it. TRUE on HEAD
    KeeperDies    \* the first Keeper may be SIGKILLed

Keepers == {"k1", "k2"}
Endpoints == {"main", "cli"}
\* One Daemon Generation per Keeper, named by its Keeper.
GenStates == {"none", "warming", "warmed", "takingOver", "holding", "serving", "down", "exited"}

VARIABLES
    keeper,   \* [Keepers -> {"off", "running", "exited", "killed"}]
    gen,      \* [Keepers -> GenStates]
    heard,    \* [Keepers -> BOOLEAN]: the generation got `listening`
    store,    \* the generations that hold the event store (by Keeper)
    owner,    \* [Endpoints -> {"none"} \cup Keepers]: whose listener the endpoint reaches
    held,     \* [Keepers -> BOOLEAN]: the Keeper holds a connection it has not passed on
    early,    \* ghost: a generation got a connection before `listening`
    refused   \* ghost: a connection was refused while a generation was serving

vars == <<keeper, gen, heard, store, owner, held, early, refused>>

TypeOK ==
    /\ keeper \in [Keepers -> {"off", "running", "exited", "killed"}]
    /\ gen \in [Keepers -> GenStates]
    /\ heard \in [Keepers -> BOOLEAN]
    /\ store \subseteq Keepers
    /\ owner \in [Endpoints -> {"none"} \cup Keepers]
    /\ held \in [Keepers -> BOOLEAN]
    /\ early \in BOOLEAN /\ refused \in BOOLEAN

Init ==
    /\ keeper = [k \in Keepers |-> "off"]
    /\ gen = [k \in Keepers |-> "none"]
    /\ heard = [k \in Keepers |-> FALSE]
    /\ store = {}
    /\ owner = [e \in Endpoints |-> "none"]
    /\ held = [k \in Keepers |-> FALSE]
    /\ early = FALSE /\ refused = FALSE

Live(k) == keeper[k] = "running"
Serving(k) == Live(k) /\ heard[k] /\ gen[k] = "serving"
\* The Keeper passes connections on once the generation has heard `listening`, and keeps
\* doing so while it steps down (the interim: SIGINT reaches the daemon, not the Keeper).
Routes(k) ==
    \/ heard[k] /\ gen[k] \in {"serving", "down"}
    \/ ~ListenFirst /\ gen[k] = "serving"

\* keeper.ts start: bind the CLI socket. A live socket means another Keeper: exit 1.
\* A stale one (its Keeper was killed) is unlinked first. Then spawn the generation.
KeeperStarts(k) ==
    /\ keeper[k] = "off"
    /\ k = "k2" => keeper["k1"] # "off"
    /\ IF owner["cli"] # "none" /\ Live(owner["cli"]) /\ ProbeSocket
       THEN /\ keeper' = [keeper EXCEPT ![k] = "exited"]
            /\ UNCHANGED <<gen, heard, store, owner, held, early, refused>>
       ELSE /\ keeper' = [keeper EXCEPT ![k] = "running"]
            /\ owner' = [owner EXCEPT !["cli"] = k]
            /\ gen' = [gen EXCEPT ![k] = "warming"]
            /\ UNCHANGED <<heard, store, held, early, refused>>

\* daemon: Warm-up builds its in-process layers; the link sends warmed{buildId}.
Warms(k) ==
    /\ gen[k] = "warming"
    /\ gen' = [gen EXCEPT ![k] = "warmed"]
    /\ UNCHANGED <<keeper, heard, store, owner, held, early, refused>>

\* keeper.ts: warmed with no serving generation, so send takeOver.
TakesOver(k) ==
    /\ Live(k) /\ gen[k] = "warmed"
    /\ gen' = [gen EXCEPT ![k] = "takingOver"]
    /\ UNCHANGED <<keeper, heard, store, owner, held, early, refused>>

\* daemon-foreground.ts serverLease: BEGIN IMMEDIATE on server.lock.sqlite with timeout 0,
\* before the store opens. Held by another generation: the daemon fails and exits.
TakesLease(k) ==
    /\ gen[k] = "takingOver"
    /\ IF LeaseGuards /\ store # {}
       THEN /\ gen' = [gen EXCEPT ![k] = "down"]
            /\ UNCHANGED store
       ELSE /\ gen' = [gen EXCEPT ![k] = "holding"]
            /\ store' = store \cup {k}
    /\ UNCHANGED <<keeper, heard, owner, held, early, refused>>

\* daemon: the ready point; the link sends serving{endpoints}.
Serves(k) ==
    /\ gen[k] = "holding"
    /\ gen' = [gen EXCEPT ![k] = "serving"]
    /\ UNCHANGED <<keeper, heard, store, owner, held, early, refused>>

\* keeper.ts: bind the main port on the first serving and answer listening. On first boot a
\* port that cannot be bound stops the daemon (the Keeper exits 1 once it has gone).
Listens(k) ==
    /\ Live(k) /\ gen[k] = "serving" /\ ~heard[k]
    /\ IF owner["main"] = "none"
       THEN /\ owner' = [owner EXCEPT !["main"] = k]
            /\ heard' = [heard EXCEPT ![k] = TRUE]
            /\ UNCHANGED gen
       ELSE /\ gen' = [gen EXCEPT ![k] = "down"]
            /\ UNCHANGED <<owner, heard>>
    /\ UNCHANGED <<keeper, store, held, early, refused>>

\* A client connects: the browser poller to the main port, the CLI to the socket.
Connects(e) ==
    LET k == owner[e] IN
    /\ IF k # "none" /\ Live(k)
       THEN IF Routes(k)
            THEN /\ early' = (early \/ ~heard[k])
                 /\ UNCHANGED <<held, refused>>
            ELSE /\ held' = [held EXCEPT ![k] = TRUE]
                 /\ UNCHANGED <<early, refused>>
       ELSE /\ refused' = (refused \/ \E j \in Keepers : Serving(j))
            /\ UNCHANGED <<held, early>>
    /\ UNCHANGED <<keeper, gen, heard, store, owner>>

\* keeper.ts: pass the held connections on.
Flushes(k) ==
    /\ held[k] /\ Live(k) /\ Routes(k)
    /\ held' = [held EXCEPT ![k] = FALSE]
    /\ early' = (early \/ ~heard[k])
    /\ UNCHANGED <<keeper, gen, heard, store, owner, refused>>

\* The daemon steps down: its own SIGINT/SIGTERM handling (the Keeper forwards SIGTERM),
\* a failure, or keeper-link.ts seeing the IPC channel close.
StepsDown(k) ==
    /\ gen[k] \in {"warming", "warmed", "takingOver", "holding", "serving"}
    /\ gen' = [gen EXCEPT ![k] = "down"]
    /\ UNCHANGED <<keeper, heard, store, owner, held, early, refused>>

\* The daemon process exits; the OS releases the lease and with it the store.
Exits(k) ==
    /\ gen[k] = "down"
    /\ gen' = [gen EXCEPT ![k] = "exited"]
    /\ store' = store \ {k}
    /\ UNCHANGED <<keeper, heard, owner, held, early, refused>>

\* keeper.ts: the child exited, so the Keeper closes its listeners (the socket file goes with
\* the CLI one), drops held connections and exits with the child's code.
KeeperExits(k) ==
    /\ Live(k) /\ gen[k] = "exited"
    /\ keeper' = [keeper EXCEPT ![k] = "exited"]
    /\ owner' = [e \in Endpoints |-> IF owner[e] = k THEN "none" ELSE owner[e]]
    /\ held' = [held EXCEPT ![k] = FALSE]
    /\ UNCHANGED <<gen, heard, store, early, refused>>

\* SIGKILL to the Keeper: the kernel frees the port, the socket file stays behind (stale),
\* and held connections drop. Its daemon sees the IPC channel close (StepsDown).
KeeperKilled(k) ==
    /\ KeeperDies /\ k = "k1" /\ Live(k)
    /\ keeper' = [keeper EXCEPT ![k] = "killed"]
    /\ owner' = [owner EXCEPT !["main"] = IF @ = k THEN "none" ELSE @]
    /\ held' = [held EXCEPT ![k] = FALSE]
    /\ UNCHANGED <<gen, heard, store, early, refused>>

Next ==
    \/ \E k \in Keepers :
        \/ KeeperStarts(k) \/ Warms(k) \/ TakesOver(k) \/ TakesLease(k) \/ Serves(k)
        \/ Listens(k) \/ Flushes(k) \/ StepsDown(k) \/ Exits(k) \/ KeeperExits(k)
        \/ KeeperKilled(k)
    \/ \E e \in Endpoints : Connects(e)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* The server lease is the only authority on store access: never two holders.
OneStoreHolder == Cardinality(store) <= 1

\* `listening` always arrives before the first connection, so the daemon knows its port.
ListeningBeforeConnection == ~early

\* While a generation serves, its endpoints never refuse a connection; a second Keeper
\* leaves the first one's CLI socket alone.
NoRefusedWhileServing == ~refused
=============================================================================
