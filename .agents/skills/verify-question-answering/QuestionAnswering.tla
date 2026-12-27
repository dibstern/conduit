--------------------------- MODULE QuestionAnswering ---------------------------
(***************************************************************************)
(* Answering questions in one browser tab, for one session: the Answering  *)
(* module (frontend/stores/answering.svelte.ts) and its adapters, raced by *)
(* the approvals subscription, answers from elsewhere, a reconnect, "Send  *)
(* as a message instead" and the message stream.                          *)
(*                                                                         *)
(* Two requests: q1 is a Codex async question ("Answer anytime"), q2 a     *)
(* blocking one, so q2 takes the dock from q1 whenever both are pending.   *)
(* The server is one abstract actor: the first answer wins and every tab   *)
(* hears question.resolved. Each step is one handler run between awaits.   *)
(*                                                                         *)
(* Every action names the code it models. Paths are under src/lib/.        *)
(* Fix = TRUE models a candidate fix for finding F1: a message sent from   *)
(* the Answer box names no composer draft, so the server clears none.      *)
(* Break names a scratch break of one real guard; "none" is the code.      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxReconnects, Fix, Break

Requests == {"q1", "q2"}
Kind == [q1 |-> "async", q2 |-> "blocking"]
Texts == {"a", "b"}
Parked == "a"          \* the composer draft the reader parked before answering
Answers == Texts \cup {"decline"}
Idle == [r |-> "q1", text |-> "", at |-> "idle"]
Resolved == {"answered", "declined", "closed"}

VARIABLES
    server,       \* the question row on the server: "unasked" | "pending" | Resolved
    askedMsg,     \* question upserts on the approvals subscription, not yet applied
    resolvedMsg,  \* question.resolved removals on the approvals subscription, not yet applied
    rows,         \* permissionsState.pendingQuestions (permissions.svelte.ts)
    records,      \* answering.svelte.ts `records`: typed text per answerKey, "" = no record
    form,         \* the record's dock form: "strip" | "expanded" (default: strip for async)
    answers,      \* permissions.svelte.ts `answers` per answerKey: "none" | "inflight" | "sent"
    outstanding,  \* this tab's answers per key not known to have failed (for the rule)
    wire,         \* AnswerQuestion / RejectQuestion calls the server has not taken: <<r, a>>
    replies,      \* their replies, not yet back: <<r, "ok" | "fail">>
    msg,          \* "Send as a message instead": [r, text, at: "idle" | "wire" | "ok" | "fail"]
    draft,        \* the composer draft in this tab (composer-draft/state.ts `text`)
    serverDraft,  \* input_drafts.text for the session
    push,         \* a draft row published to this tab, not yet applied: "none" | text
    msgOut,       \* message-stream events per request not yet in this tab: "result" | "followup"
    msgIn,        \* message-stream events per request this tab has
    typedFor,     \* ghost: the request whose Answer box each record's text was typed into
    crossed,      \* ghost: an answer went out with text typed for another request
    pinned,       \* the Turn panel holds the Turn open on Q&A (Break = "hold" only)
    reconnects

vars == << server, askedMsg, resolvedMsg, rows, records, form, answers, outstanding, wire,
           replies, msg, draft, serverDraft, push, msgOut, msgIn, typedFor, crossed,
           pinned, reconnects >>

Init ==
    /\ server = [r \in Requests |-> "unasked"]
    /\ askedMsg = {} /\ resolvedMsg = {} /\ rows = {}
    /\ records = [r \in Requests |-> ""]
    /\ form = [r \in Requests |-> IF Kind[r] = "async" THEN "strip" ELSE "expanded"]
    /\ answers = [r \in Requests |-> "none"]
    /\ outstanding = [r \in Requests |-> 0]
    /\ wire = {} /\ replies = {} /\ msg = Idle
    /\ draft = Parked /\ serverDraft = Parked /\ push = "none"
    /\ msgOut = [r \in Requests |-> {}] /\ msgIn = [r \in Requests |-> {}]
    /\ typedFor = [r \in Requests |-> r] /\ crossed = FALSE
    /\ pinned = FALSE /\ reconnects = 0

DefaultForm(r) == IF Kind[r] = "async" THEN "strip" ELSE "expanded"

\* answering.svelte.ts dockedRequests: blocking before async, then store order.
Docked ==
    IF \E r \in rows : Kind[r] = "blocking" THEN CHOOSE r \in rows : Kind[r] = "blocking"
    ELSE IF rows # {} THEN CHOOSE r \in rows : TRUE ELSE "none"

\* InputArea.svelte `answering`: the docked request, unless it is async and still a strip.
Answering ==
    IF Docked # "none" /\ (Kind[Docked] = "blocking" \/ form[Docked] = "expanded")
    THEN Docked ELSE "none"

\* The answering.svelte.ts cleanup effect: a record whose key left the pending rows is
\* deleted in the same flush. Break "keep-records" drops that delete.
Clean(keep) ==
    IF Break = "keep-records" THEN UNCHANGED << records, form >>
    ELSE /\ records' = [r \in Requests |-> IF r \in keep THEN records[r] ELSE ""]
         /\ form' = [r \in Requests |-> IF r \in keep THEN form[r] ELSE DefaultForm(r)]

\* The server settles a pending request: question.resolved goes to every tab, and the
\* message stream carries the tool result and, for an answered async question, the
\* follow-up message (handlers/permissions.ts resolveAsyncQuestion, asyncAnswerFollowUp).
Settle(r, outcome) ==
    /\ server' = [server EXCEPT ![r] = outcome]
    /\ resolvedMsg' = resolvedMsg \cup {r}
    /\ msgOut' = [msgOut EXCEPT ![r] = @ \cup {"result"} \cup
                    (IF Kind[r] = "async" /\ outcome = "answered" THEN {"followup"} ELSE {})]

-----------------------------------------------------------------------------
(* The server, abstract *)

\* A provider asks: question.asked commits and the approvals subscription upserts the row.
Ask(r) ==
    /\ server[r] = "unasked"
    /\ server' = [server EXCEPT ![r] = "pending"]
    /\ askedMsg' = askedMsg \cup {r}
    /\ UNCHANGED << resolvedMsg, rows, records, form, answers, outstanding, wire, replies, msg,
                    draft, serverDraft, push, msgOut, msgIn, typedFor, crossed, pinned, reconnects >>

\* Another tab answers or dismisses, the question times out, or the turn is stopped.
Elsewhere(r) ==
    /\ server[r] = "pending"
    /\ \E outcome \in Resolved : Settle(r, outcome)
    /\ UNCHANGED << askedMsg, rows, records, form, answers, outstanding, wire, replies, msg,
                    draft, serverDraft, push, msgIn, typedFor, crossed, pinned, reconnects >>

\* The server takes this tab's answer. The first answer wins; a late one is refused
\* (or, for async, handleAskUserResponse returns early). Either reply can be lost on the
\* way back, so an applied answer may still read as failed.
ServerTakes(r, a) ==
    /\ << r, a >> \in wire
    /\ wire' = wire \ {<< r, a >>}
    /\ IF server[r] = "pending"
         THEN /\ Settle(r, IF a = "decline" THEN "declined" ELSE "answered")
              /\ \E ok \in {"ok", "fail"} : replies' = replies \cup {<< r, ok >>}
         ELSE /\ \E ok \in {"ok", "fail"} : replies' = replies \cup {<< r, ok >>}
              /\ UNCHANGED << server, resolvedMsg, msgOut >>
    /\ UNCHANGED << askedMsg, rows, records, form, answers, outstanding, msg, draft,
                    serverDraft, push, msgIn, typedFor, crossed, pinned, reconnects >>

\* SendMessage admitted: handlers/prompt.ts names the session draft with `draftText ?? text`,
\* so session-inbox.ts decideSubmit -> input-drafts.ts send clears input_drafts.text when it
\* equals the message text, and publishes the row. ws-rpc/conversation.ts then retires the
\* async questions asked before the message (retireAsyncQuestions: dismissed, null result).
MessageAdmitted ==
    /\ msg.at = "wire"
    /\ LET cleared == ~Fix /\ serverDraft = msg.text IN
       /\ serverDraft' = IF cleared THEN "" ELSE serverDraft
       /\ push' = IF cleared THEN "" ELSE push
    /\ LET retired == {r \in Requests : Kind[r] = "async" /\ server[r] = "pending"} IN
       /\ server' = [r \in Requests |-> IF r \in retired THEN "closed" ELSE server[r]]
       /\ resolvedMsg' = resolvedMsg \cup retired
       /\ msgOut' = [r \in Requests |-> IF r \in retired THEN msgOut[r] \cup {"result"} ELSE msgOut[r]]
    /\ \E ok \in {"ok", "fail"} : msg' = [msg EXCEPT !.at = ok]
    /\ UNCHANGED << askedMsg, rows, records, form, answers, outstanding, wire, replies, draft,
                    msgIn, typedFor, crossed, pinned, reconnects >>

-----------------------------------------------------------------------------
(* This tab: subscriptions *)

\* subscription-state.ts reduce, upsert -> permissionsState.pendingQuestions gains the row.
RowArrives(r) ==
    /\ r \in askedMsg
    /\ askedMsg' = askedMsg \ {r}
    /\ rows' = rows \cup {r}
    /\ UNCHANGED << server, resolvedMsg, records, form, answers, outstanding, wire, replies, msg,
                    draft, serverDraft, push, msgOut, msgIn, typedFor, crossed, pinned, reconnects >>

\* question.resolved, as a remove after the upsert: the row leaves and the cleanup effect
\* deletes its record before the next user event.
ResolvedArrives(r) ==
    /\ r \in resolvedMsg /\ r \notin askedMsg
    /\ resolvedMsg' = resolvedMsg \ {r}
    /\ rows' = rows \ {r}
    /\ Clean(rows \ {r})
    /\ UNCHANGED << server, askedMsg, answers, outstanding, wire, replies, msg, draft,
                    serverDraft, push, msgOut, msgIn, typedFor, crossed, pinned, reconnects >>

\* The socket drops and comes back: approvals.ts supervise resubscribes and the snapshot
\* replaces the rows wholesale (subscription-state.ts reduce "snapshot"); calls in flight
\* fail without reaching the server. A still-pending row keeps its answerKey, so its record
\* stays (projectors-effect.ts: question.asked ON CONFLICT never rewrites details).
Reconnect ==
    /\ reconnects < MaxReconnects
    /\ reconnects' = reconnects + 1
    /\ LET keep == {r \in Requests : server[r] = "pending"} IN
       /\ rows' = keep
       /\ Clean(keep)
    /\ askedMsg' = {} /\ resolvedMsg' = {}
    /\ wire' = {}
    /\ replies' = replies \cup {<< r, "fail" >> : r \in {w[1] : w \in wire}}
    /\ msg' = IF msg.at = "wire" THEN [msg EXCEPT !.at = "fail"] ELSE msg
    /\ UNCHANGED << server, answers, outstanding, draft, serverDraft, push, msgOut, msgIn,
                    typedFor, crossed, pinned >>

\* The message stream delivers a tool result or a follow-up message (one per step).
MessageArrives(r, m) ==
    /\ m \in msgOut[r]
    /\ msgOut' = [msgOut EXCEPT ![r] = @ \ {m}]
    /\ msgIn' = [msgIn EXCEPT ![r] = @ \cup {m}]
    /\ UNCHANGED << server, askedMsg, resolvedMsg, rows, records, form, answers, outstanding,
                    wire, replies, msg, draft, serverDraft, push, typedFor, crossed, pinned, reconnects >>

\* composer-draft/state.ts ServerTextReceived: the text is synced (text = acked) and the
\* pushed text is not one this tab has in flight, so the composer takes it.
DraftPushArrives ==
    /\ push # "none"
    /\ draft' = push /\ push' = "none"
    /\ UNCHANGED << server, askedMsg, resolvedMsg, rows, records, form, answers, outstanding,
                    wire, replies, msg, serverDraft, msgOut, msgIn, typedFor, crossed, pinned, reconnects >>

-----------------------------------------------------------------------------
(* This tab: the reader *)

\* AnswerComposer.svelte oninput -> writeText. The box is disabled while an answer is sending.
\* Break "shared-text": one box text for whatever is docked. Break "shared-box": the Answer
\* box writes the composer draft, as the composer did before Answer mode.
ReaderTypes(r, t) ==
    /\ r = Answering /\ answers[r] = "none" /\ msg = Idle
    /\ records' = IF Break = "shared-text"
                    THEN [x \in Requests |-> IF x \in rows THEN t ELSE records[x]]
                    ELSE [records EXCEPT ![r] = t]
    /\ typedFor' = IF Break = "shared-text"
                     THEN [x \in Requests |-> IF x \in rows THEN r ELSE typedFor[x]]
                     ELSE [typedFor EXCEPT ![r] = r]
    /\ draft' = IF Break = "shared-box" THEN t ELSE draft
    /\ UNCHANGED << server, askedMsg, resolvedMsg, rows, form, answers, outstanding, wire,
                    replies, msg, serverDraft, push, msgOut, msgIn, crossed, pinned, reconnects >>

\* QuestionDock.svelte focusDock / setDockForm: an async strip expands into Answer mode,
\* or folds back. The record keeps its text either way.
SetForm(r, f) ==
    /\ r = Docked /\ Kind[r] = "async" /\ form[r] # f
    /\ form' = [form EXCEPT ![r] = f]
    /\ UNCHANGED << server, askedMsg, resolvedMsg, rows, records, answers, outstanding, wire,
                    replies, msg, draft, serverDraft, push, msgOut, msgIn, typedFor, crossed,
                    pinned, reconnects >>

\* Enter, the primary button or the Q&A card: submitAnswers (canSubmit) or declineQuestion
\* (Dismiss / Skip), both through permissions.svelte.ts sendAnswer, which records the answer
\* under its answerKey before the call and returns early if one is there. Every control reads
\* that entry to disable itself. Break "late-mark": the entry is written only on success.
\* Break "hold": answering from Q&A pins the Turn open (the old panel.hold).
SendAnswer(r, a) ==
    /\ r \in rows /\ answers[r] = "none" /\ msg = Idle
    /\ (a = "decline" \/ (a = records[r] /\ a # ""))
    /\ outstanding[r] < 2
    /\ wire' = wire \cup {<< r, a >>}
    /\ answers' = [answers EXCEPT ![r] = IF Break = "late-mark" THEN "none" ELSE "inflight"]
    /\ outstanding' = [outstanding EXCEPT ![r] = @ + 1]
    /\ crossed' = (crossed \/ (a # "decline" /\ typedFor[r] # r))
    /\ pinned' = (pinned \/ Break = "hold")
    /\ UNCHANGED << server, askedMsg, resolvedMsg, rows, records, form, replies, msg, draft,
                    serverDraft, push, msgOut, msgIn, typedFor, reconnects >>

\* sendAnswer's then/catch: success marks the entry sent; failure deletes it, so the
\* reader can try again.
ReplyArrives(r, ok) ==
    /\ << r, ok >> \in replies
    /\ replies' = replies \ {<< r, ok >>}
    /\ answers' = [answers EXCEPT ![r] = IF ok = "ok" THEN "sent" ELSE "none"]
    /\ outstanding' = [outstanding EXCEPT ![r] = IF ok = "ok" THEN @ ELSE @ - 1]
    /\ UNCHANGED << server, askedMsg, resolvedMsg, rows, records, form, wire, msg, draft,
                    serverDraft, push, msgOut, msgIn, typedFor, crossed, pinned, reconnects >>

\* AnswerComposer.svelte sendAsMessage -> InputArea.svelte sendMessage(text): the
\* override send starts with composerDraft.sendStarted(clear = false), so the parked
\* draft stays in the composer.
SendAsMessage(r) ==
    /\ r = Answering /\ answers[r] = "none" /\ msg = Idle /\ records[r] # ""
    /\ msg' = [r |-> r, text |-> records[r], at |-> "wire"]
    /\ UNCHANGED << server, askedMsg, resolvedMsg, rows, records, form, answers, outstanding,
                    wire, replies, draft, serverDraft, push, msgOut, msgIn, typedFor, crossed,
                    pinned, reconnects >>

\* The send settles: AnswerComposer clears the box only if it still holds the sent text
\* (a deleted record reads as "", so nothing is written back). Break "clear-on-send":
\* sendMessage's clearOnSend ignores the override, so success clears the composer.
MessageReplyArrives ==
    /\ msg.at \in {"ok", "fail"}
    /\ records' = IF msg.at = "ok" /\ records[msg.r] = msg.text
                    THEN [records EXCEPT ![msg.r] = ""] ELSE records
    /\ draft' = IF msg.at = "ok" /\ Break = "clear-on-send" THEN "" ELSE draft
    /\ msg' = Idle
    /\ UNCHANGED << server, askedMsg, resolvedMsg, rows, form, answers, outstanding, wire,
                    replies, serverDraft, push, msgOut, msgIn, typedFor, crossed, pinned, reconnects >>

-----------------------------------------------------------------------------

Internal ==
    \/ \E r \in Requests, a \in Answers : ServerTakes(r, a)
    \/ MessageAdmitted
    \/ \E r \in Requests : RowArrives(r) \/ ResolvedArrives(r)
    \/ \E r \in Requests, m \in {"result", "followup"} : MessageArrives(r, m)
    \/ DraftPushArrives
    \/ \E r \in Requests, ok \in {"ok", "fail"} : ReplyArrives(r, ok)
    \/ MessageReplyArrives

\* Nothing is in flight: every call has its reply and every subscription is caught up. The same
\* as ~ENABLED Internal, which TLC evaluates far more slowly.
Quiet ==
    /\ askedMsg = {} /\ resolvedMsg = {} /\ wire = {} /\ replies = {}
    /\ msg.at = "idle" /\ push = "none" /\ \A r \in Requests : msgOut[r] = {}

Done == Quiet /\ UNCHANGED vars

Next ==
    \/ Internal
    \/ \E r \in Requests : Ask(r) \/ Elsewhere(r) \/ SendAsMessage(r)
    \/ \E r \in Requests, t \in Texts : ReaderTypes(r, t)
    \/ \E r \in Requests, f \in {"strip", "expanded"} : SetForm(r, f)
    \/ \E r \in Requests, a \in Answers : SendAnswer(r, a)
    \/ Reconnect
    \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* What this tab shows, from the frontend's own derivations *)

\* utils/turns.ts isOpenHandBack: a running tool is open; a completed async question is
\* open only while its pending row is there. Break "open-without-row": any async one is.
Open(r) ==
    IF Kind[r] = "async"
    THEN r \in rows \/ (Break = "open-without-row" /\ server[r] # "unasked")
    ELSE server[r] # "unasked" /\ "result" \notin msgIn[r]

\* Answer messages for one request: utils/turns.ts isAnsweredQuestion leads a Continuation
\* for an answered blocking question; asyncAnsweredQuestions pairs the follow-up whose
\* inputId is "async-question:<request id>:<call id>". Break "continuation-for-async":
\* isAnsweredQuestion drops its delivery check. Break "follow-up-without-call": the
\* follow-up's commandId omits the call id, so the pairing regex misses it.
AnswerMessages(r) ==
    (IF "result" \in msgIn[r] /\ server[r] = "answered"
        /\ (Kind[r] = "blocking" \/ Break = "continuation-for-async") THEN 1 ELSE 0)
    + (IF "followup" \in msgIn[r] /\ Break # "follow-up-without-call" THEN 1 ELSE 0)

-----------------------------------------------------------------------------
(* Rules *)

TypeOK ==
    /\ server \in [Requests -> {"unasked", "pending"} \cup Resolved]
    /\ rows \subseteq Requests
    /\ records \in [Requests -> Texts \cup {""}]
    /\ answers \in [Requests -> {"none", "inflight", "sent"}]
    /\ outstanding \in [Requests -> 0..2]
    /\ draft \in Texts \cup {""}
    /\ serverDraft \in Texts \cup {""}

\* However Answer mode ends, the parked draft comes back unchanged, here and on the server.
DraftNeverLost ==
    draft = Parked /\ serverDraft = Parked

\* A typed answer never outlives its row, and no answer goes out with text typed for
\* another request.
StaleAnswerDiscarded ==
    /\ \A r \in Requests : records[r] # "" => r \in rows
    /\ ~crossed

\* This tab has at most one answer per answerKey that has not failed, whether through
\* Enter, a click, the Q&A card or a row the reconnect replayed.
OneAnswerPerQuestion ==
    \A r \in Requests : outstanding[r] <= 1

\* Once question.resolved is in, nothing at rest shows the question as pending: no row,
\* no dock, no Answer mode, no open hand-back, no Turn held open.
AnsweredLeaves ==
    Quiet =>
        /\ \A r \in Requests : server[r] \in Resolved =>
               /\ r \notin rows /\ Docked # r /\ Answering # r /\ ~Open(r)
        /\ (\A r \in Requests : server[r] \in Resolved) => ~pinned

\* At rest, each answered question has exactly one Answer message, the async follow-up
\* included, and an unanswered one has none.
OneAnswerMessage ==
    Quiet =>
        \A r \in Requests :
            AnswerMessages(r) = IF server[r] = "answered" THEN 1 ELSE 0
=============================================================================
