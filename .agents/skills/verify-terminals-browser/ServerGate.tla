---- MODULE ServerGate ----
\* How a Browser Tab's request reaches a session Server through the tab's
\* proxy, and what else can grab the Server's port meanwhile.
\* Every action names the code it stands for; the skill's coverage record
\* maps each to its file.
EXTENDS TLC

CONSTANTS
    Requests,   \* requests the browser sends on one proxied keep-alive connection
    PeerCheck   \* FALSE = the code at the sync commit. TRUE = a proposed fix:
                \* read the upstream socket's peer before sending anything.

Holders == {"Server", "Other", "Nobody"}
Seen == [listed : BOOLEAN, holder : Holders]
NotSeen == [listed |-> FALSE, holder |-> "Nobody"]

VARIABLES
    port,     \* who listens on the Server's port right now (the OS)
    listed,   \* the Run Ledger lists this session's Server (pid, startedAt) on the port
    conn,     \* the SOCKS CONNECT's policy check: sessionPolicy's `policy`
    connSaw,  \* what that check read
    req,      \* each request's phase on the connection: `inspect` + `requests`
    saw,      \* what each request's own check read (history)
    peer      \* who accepted each request's upstream connection (history)

vars == <<port, listed, conn, connSaw, req, saw, peer>>

Init ==
    /\ port = "Server"
    /\ listed = TRUE
    /\ conn = "ledger"
    /\ connSaw = NotSeen
    /\ req = [r \in Requests |-> "idle"]
    /\ saw = [r \in Requests |-> NotSeen]
    /\ peer = [r \in Requests |-> "Nobody"]

\* ---------------- the world outside conduit ----------------

\* The Server closes its listener (it exits, or restarts its listener).
ServerStops ==
    /\ port = "Server"
    /\ port' = "Nobody"
    /\ UNCHANGED <<listed, conn, connSaw, req, saw, peer>>

\* The same Server process (same pid and startedAt) listens again.
ServerListensAgain ==
    /\ port = "Nobody"
    /\ port' = "Server"
    /\ UNCHANGED <<listed, conn, connSaw, req, saw, peer>>

\* Any other process binds the free port: another session's Server,
\* or a local service the session must not reach.
OtherTakesPort ==
    /\ port = "Nobody"
    /\ port' = "Other"
    /\ UNCHANGED <<listed, conn, connSaw, req, saw, peer>>

OtherStops ==
    /\ port = "Other"
    /\ port' = "Nobody"
    /\ UNCHANGED <<listed, conn, connSaw, req, saw, peer>>

\* port-watcher.ts scan: the ledger drops a Server whose listener is gone,
\* and records it again when it listens.
LedgerForgets ==
    /\ listed /\ port # "Server"
    /\ listed' = FALSE
    /\ UNCHANGED <<port, conn, connSaw, req, saw, peer>>

LedgerRecords ==
    /\ ~listed /\ port = "Server"
    /\ listed' = TRUE
    /\ UNCHANGED <<port, conn, connSaw, req, saw, peer>>

\* ---------------- the SOCKS CONNECT (public-proxy.ts `route`) ----------------

\* liveServerOn: `activity.background.serversOf(...).find(...)`, synchronous.
ConnReadsLedger ==
    /\ conn = "ledger"
    /\ conn' = "scan"
    /\ connSaw' = [connSaw EXCEPT !.listed = listed]
    /\ UNCHANGED <<port, listed, req, saw, peer>>

\* liveServerOn: `listenerOn(port)`: the host process table's `listening()`,
\* then `identify` of those pids. One snapshot of the listener: a pid read as
\* listening keeps its startedAt, and a pid gone or unreadable by `identify`
\* reads as no listener (a refusal).
ConnScans ==
    /\ conn = "scan"
    /\ conn' = "decide"
    /\ connSaw' = [connSaw EXCEPT !.holder = port]
    /\ UNCHANGED <<port, listed, req, saw, peer>>

\* liveServerOn's pid/startedAt match, then decideConnection: Connect or Refuse.
\* Connect answers the SOCKS request at once (`inspect` writes REPLY.succeeded).
ConnDecides ==
    /\ conn = "decide"
    /\ conn' = IF connSaw.listed /\ connSaw.holder = "Server"
               THEN "vouched" ELSE "refused"
    /\ UNCHANGED <<port, listed, connSaw, req, saw, peer>>

\* ---------------- each request (`inspect` -> `allowed` -> `relay`/`splice`) ----

\* The browser sends a request on the vouched connection; `allowed` runs the
\* session's `requests` check, whose liveServerOn reads the ledger first.
ReqReadsLedger(r) ==
    /\ conn = "vouched"
    /\ req[r] = "idle"
    /\ req' = [req EXCEPT ![r] = "scan"]
    /\ saw' = [saw EXCEPT ![r].listed = listed]
    /\ UNCHANGED <<port, listed, conn, connSaw, peer>>

\* That check's `listenerOn(port)` snapshot.
ReqScans(r) ==
    /\ req[r] = "scan"
    /\ req' = [req EXCEPT ![r] = "decide"]
    /\ saw' = [saw EXCEPT ![r].holder = port]
    /\ UNCHANGED <<port, listed, conn, connSaw, peer>>

\* `still?.host === address` (live only on a pid/startedAt match), then
\* decideRequest. The model sends navigations (Sec-Fetch-Dest: document), which
\* decideRequest always passes. Pass: `relay` (or `splice`) opens an upstream
\* connection to target.host:port. Fail: 403.
ReqDecides(r) ==
    /\ req[r] = "decide"
    /\ req' = [req EXCEPT ![r] =
                 IF saw[r].listed /\ saw[r].holder = "Server"
                 THEN "connecting" ELSE "refused"]
    /\ UNCHANGED <<port, listed, conn, connSaw, saw, peer>>

\* The kernel hands the connection to whoever listens on the port now.
\* httpRequest / connect / tlsConnect write the request as soon as it opens.
ReqConnects(r) ==
    /\ req[r] = "connecting"
    /\ IF port = "Nobody"
       THEN /\ req' = [req EXCEPT ![r] = "failed"]   \* ECONNREFUSED -> 502
            /\ UNCHANGED peer
       ELSE /\ req' = [req EXCEPT ![r] = IF PeerCheck THEN "opened" ELSE "sent"]
            /\ peer' = [peer EXCEPT ![r] = port]
    /\ UNCHANGED <<port, listed, conn, connSaw, saw>>

\* Fix only: the established socket's peer pid is fixed for its life, so one
\* read of it says who accepted. Mismatch: destroy without writing.
ReqChecksPeer(r) ==
    /\ PeerCheck
    /\ req[r] = "opened"
    /\ req' = [req EXCEPT ![r] = IF peer[r] = "Server" THEN "sent" ELSE "dropped"]
    /\ UNCHANGED <<port, listed, conn, connSaw, saw, peer>>

Environment ==
    \/ ServerStops \/ ServerListensAgain \/ OtherTakesPort \/ OtherStops
    \/ LedgerForgets \/ LedgerRecords

Next ==
    \/ Environment
    \/ ConnReadsLedger \/ ConnScans \/ ConnDecides
    \/ \E r \in Requests :
         ReqReadsLedger(r) \/ ReqScans(r) \/ ReqDecides(r)
         \/ ReqConnects(r) \/ ReqChecksPeer(r)

Spec == Init /\ [][Next]_vars

\* ---------------- rules ----------------

TypeOK ==
    /\ port \in Holders
    /\ listed \in BOOLEAN
    /\ conn \in {"ledger", "scan", "decide", "vouched", "refused"}
    /\ connSaw \in Seen
    /\ req \in [Requests -> {"idle", "scan", "decide", "refused", "connecting",
                             "failed", "opened", "sent", "dropped"}]
    /\ saw \in [Requests -> Seen]
    /\ peer \in [Requests -> Holders]

\* A request goes upstream only after its own check saw this session's
\* Server listed and holding the port.
OwnCheckBeforeRelay ==
    \A r \in Requests :
        req[r] \in {"connecting", "opened", "sent", "dropped", "failed"}
            => saw[r].listed /\ saw[r].holder = "Server"

\* A request's bytes reach only this session's Server.
OnlyServerReceives ==
    \A r \in Requests : req[r] = "sent" => peer[r] = "Server"
====
