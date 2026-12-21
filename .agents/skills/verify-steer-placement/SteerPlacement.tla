--------------------------- MODULE SteerPlacement ---------------------------
(***************************************************************************)
(* Does the reply to a steer render under the steer?                       *)
(*                                                                         *)
(* One open run on a native-steer provider: the prompt "p", its reply, and *)
(* the steers the user sends while it runs. The truth is what the model    *)
(* had read when it wrote each output (`heard`). The transcript is the     *)
(* messages table in ordinal order (projectors-effect.ts nextOrdinal: set  *)
(* at first insert, never moved). The browser splits it into turns at each *)
(* user message, in that order (frontend/utils/turns.ts segmentTurns), and *)
(* only the last turn is live.                                             *)
(*                                                                         *)
(* Break selects a broken variant that mirrors one real-code edit; "none"  *)
(* is the code at the sync commit. See SKILL.md for the mapping.          *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Steers, Provider, Break, MaxOutputs

ASSUME Provider \in {"codex", "claude", "cursor"}
ASSUME Break \in {"none", "noRotation", "placeAtReply"}

\* Codex places a steer at its echo, like Claude and Cursor. Break "placeAtReply" is the
\* code before the fix: the turn/steer reply (codex-runner-payload.ts ~L1432) placed it.
PlacedAtReply == Provider = "codex" /\ Break = "placeAtReply"
\* Codex starts the steer's reply at the echo (startCodexSteerReply). Claude and Cursor
\* start it with the next output: a new SDK message id, or Cursor's nextMessage.
EagerRotation == Provider = "codex"

VARIABLES
  \* --- provider ---
  waiting,     \* steers the provider accepted and has not read, in send order
  heard,       \* the last user message the model read: what new output answers
  outputs,     \* outputs written so far (bound)
  \* --- into conduit ---
  notes,       \* the provider's ordered stream: echoes and outputs, FIFO
  replies,     \* Codex turn/steer replies conduit has not handled yet
  \* --- conduit ---
  sent,        \* steers the user has sent
  transcript,  \* messages in ordinal order, [role, who]; a user message's who is its id
  writing,     \* ordinal of the message output goes to; 0 = the next output starts one
  written      \* every output stored: what it answers, where, and whether its turn was live

provider == <<waiting, heard, outputs>>
wire == <<notes, replies>>
conduit == <<sent, transcript, writing, written>>
vars == <<provider, wire, conduit>>

User(u) == [role |-> "user", who |-> u]
Reply == [role |-> "assistant", who |-> ""]

Shown(t, u) == \E j \in 1..Len(t) : t[j] = User(u)
\* message.created for an existing id keeps its ordinal (ON CONFLICT, projectors-effect.ts ~L1305).
Place(t, u) == IF Shown(t, u) THEN t ELSE Append(t, User(u))

Max(S) == CHOOSE x \in S : \A y \in S : y <= x
\* The user message whose turn ordinal i renders in (segmentTurns).
TurnOf(t, i) == t[Max({j \in 1..i : t[j].role = "user"})].who
\* A later user message means ordinal i is no longer in the live (last) turn.
InLastTurn(t, i) == \A j \in (i + 1)..Len(t) : t[j].role # "user"

\* The prompt is placed and its reply created when the turn starts
\* (codex-runner-payload.ts ~L634 creates it eagerly).
Init ==
  /\ waiting = <<>> /\ heard = "p" /\ outputs = 0
  /\ notes = <<>> /\ replies = {}
  /\ sent = {}
  /\ transcript = <<User("p"), Reply>>
  /\ writing = 2
  /\ written = {}

----------------------------------------------------------------------------
\* The user steers and the provider accepts it: Codex turn/steer (~L1411),
\* Claude's prompt queue (~L2235), Cursor's steer send.
YouSteer(s) ==
  /\ s \notin sent
  /\ sent' = sent \cup {s}
  /\ waiting' = Append(waiting, s)
  /\ replies' = IF PlacedAtReply THEN replies \cup {s} ELSE replies
  /\ UNCHANGED <<heard, outputs, notes, transcript, writing, written>>

\* At its next model call the provider reads every waiting steer and echoes each:
\* Codex item/started userMessage, Claude command "started", Cursor complete_delivered.
ModelReadsSteers ==
  /\ waiting # <<>>
  /\ heard' = waiting[Len(waiting)]
  /\ notes' = notes \o [k \in 1..Len(waiting) |-> [kind |-> "echo", who |-> waiting[k]]]
  /\ waiting' = <<>>
  /\ UNCHANGED <<outputs, replies, conduit>>

ModelWrites ==
  /\ outputs < MaxOutputs
  /\ outputs' = outputs + 1
  /\ notes' = Append(notes, [kind |-> "output", who |-> heard])
  /\ UNCHANGED <<waiting, heard, replies, conduit>>

----------------------------------------------------------------------------
\* Codex: the reader settles a reply's Deferred at once (app-server/client.ts ~L224),
\* while notifications wait in a queue (~L194), so a reply can be handled before an
\* echo that came first. Only Break "placeAtReply" places the steer here.
ReplyHandled(s) ==
  /\ s \in replies
  /\ replies' = replies \ {s}
  /\ transcript' = Place(transcript, s)
  /\ UNCHANGED <<provider, notes, sent, writing, written>>

\* Conduit handles the next echo. Codex: place-user-message, then startCodexSteerReply
\* (codex-runner-payload.ts ~L1078-1123). Claude places it at
\* "started" (claude-runner-payload.ts ~L2993); Cursor places it and sets nextMessage
\* (cursor-runner-payload.ts ~L488-501, cursor-turn-events.ts steerDelivered).
EchoHandled ==
  /\ notes # <<>> /\ Head(notes).kind = "echo"
  /\ LET placed == Place(transcript, Head(notes).who)
     IN IF Break = "noRotation"
        THEN /\ transcript' = placed /\ UNCHANGED writing
        ELSE IF EagerRotation
        THEN /\ transcript' = Append(placed, Reply)
             /\ writing' = Len(placed) + 1
        ELSE /\ transcript' = placed
             /\ writing' = 0
  /\ notes' = Tail(notes)
  /\ UNCHANGED <<provider, replies, sent, written>>

\* Conduit stores the next output in the message it is writing, starting one first if
\* the last echo asked for it (cursor-turn-events.ts ~L459-472; Claude: claude-event-translator.ts
\* ~L805-827 announces each new SDK message id).
OutputHandled ==
  /\ notes # <<>> /\ Head(notes).kind = "output"
  /\ LET t == IF writing = 0 THEN Append(transcript, Reply) ELSE transcript
         at == IF writing = 0 THEN Len(t) ELSE writing
     IN /\ transcript' = t
        /\ writing' = at
        /\ written' = written \cup
             {[answers |-> Head(notes).who, at |-> at, live |-> InLastTurn(t, at)]}
  /\ notes' = Tail(notes)
  /\ UNCHANGED <<provider, replies, sent>>

Settled == notes = <<>> /\ replies = {} /\ waiting = <<>>

Done == Settled /\ sent = Steers /\ outputs = MaxOutputs /\ UNCHANGED vars

Next ==
  \/ \E s \in Steers : YouSteer(s) \/ ReplyHandled(s)
  \/ ModelReadsSteers \/ ModelWrites
  \/ EchoHandled \/ OutputHandled
  \/ Done

Fairness ==
  /\ \A s \in Steers : WF_vars(ReplyHandled(s))
  /\ WF_vars(ModelReadsSteers) /\ WF_vars(EchoHandled) /\ WF_vars(OutputHandled)

Spec == Init /\ [][Next]_vars /\ Fairness

----------------------------------------------------------------------------
\* RULES
\* 1. Every output renders in the turn of the message it answers.
ReplyUnderItsSteer == \A w \in written : TurnOf(transcript, w.at) = w.answers

\* 2. Output lands in the live turn: no user message is shown below it when it is written.
OutputInLiveTurn == \A w \in written : w.live

\* Liveness: every steer sent reaches the transcript.
EverySteerShown == \A s \in Steers : (s \in sent) ~> Shown(transcript, s)

TypeOK ==
  /\ heard \in Steers \cup {"p"}
  /\ writing \in 0..Len(transcript)
  /\ Len(transcript) <= 2 + 2 * Cardinality(Steers) + MaxOutputs
=============================================================================
