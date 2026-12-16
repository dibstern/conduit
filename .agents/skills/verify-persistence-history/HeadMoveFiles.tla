---------------------------- MODULE HeadMoveFiles ----------------------------
(* A head move with files (rewind, undo, branch-with-files) across two folders.
   F1's planned change is a delete, F2's is a write. A folder's path holds "b"
   (the files before the move) or "t" (the move's target).
   Each action names the code it models; SKILL.md has the coverage record.
   Paths: FTL = src/lib/domain/daemon/Layers/folder-timeline-layer.ts
          SR  = src/lib/domain/project-services/Services/session-rewind.ts *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  AllowInterrupt, \* the commit fiber can be interrupted (browser disconnect)
  Break,          \* "none" = the code at the sync commit. Scratch breaks:
                  \* "recoverAll", "noRecovery", "journalFirst", "noRollBack"
  MaxAttempts,    \* commits the user may try
  MaxCrashes      \* daemon deaths

Folders  == {"F1", "F2"}
Original == [f \in Folders |-> "b"]
Target   == [f \in Folders |-> "t"]

\* SR planHeadMove: moveId hashes each folder's plan key, and FTL plan's key
\* hashes the paths' current state. Planned from the original files it is m1;
\* planned from any other state it is another id, m2.
MoveFor(fs) == IF fs = Original THEN "m1" ELSE "m2"

\* FTL writeRestore: receipts, deletes, writes, then journal.
\* SR commitHeadMove: then inbox.landHeadMove.
Order == IF Break = "journalFirst"
           THEN <<"checked", "keep1", "keep2", "journal", "delete", "write">>
           ELSE <<"checked", "keep1", "keep2", "delete", "write", "journal">>
Steps == {Order[i] : i \in 1..Len(Order)}
Pos(p) == CHOOSE i \in 1..Len(Order) : Order[i] = p
Last == Order[Len(Order)]

VARIABLES
  files,     \* each folder's path on disk
  receipts,  \* Restore Receipt refs: [move, folder, before] (target is always "t")
  started,   \* moves journalled head.move_started
  moved,     \* moves journalled head.moved (the Head)
  mode,      \* daemon: "up", "down", "recovering"
  pc,        \* last commit step done: "idle", a step of Order, or "rollback"
  cur,       \* the move the running commit applies
  before,    \* the files that commit's check saw (CheckedRestore.now)
  attempts, crashes,
  recovered  \* startup recovery finished and no commit has started since

vars == <<files, receipts, started, moved, mode, pc, cur, before, attempts, crashes, recovered>>

Due(s) == pc \in Steps /\ Pos(pc) < Len(Order) /\ Order[Pos(pc) + 1] = s

\* Receipts startup recovery undoes. daemon-orchestration-layer.ts calls FTL
\* recoverRestores, and recoverStoreRestores skips a receipt when
\* `journalled(sessionId, moveId)` (a head.move_started row) holds.
Owed == IF Break = "noRecovery" THEN {}
        ELSE {r \in receipts : Break = "recoverAll" \/ r.move \notin started}

Init ==
  /\ files = Original /\ receipts = {} /\ started = {} /\ moved = {}
  /\ mode = "up" /\ pc = "idle" /\ cur = "none" /\ before = Original
  /\ attempts = 0 /\ crashes = 0 /\ recovered = TRUE

\* SR commitHeadMove: re-plan (planHeadMove), admitOrRefuse (session-command.ts
\* admitSessionCommand refuses while headMoving), then FTL restore: guard and
\* checkRestore under the session and folder locks. Reads only.
YouCommitTheMove ==
  /\ mode = "up" /\ pc = "idle" /\ attempts < MaxAttempts
  /\ moved = {} /\ started = {}
  /\ pc' = "checked" /\ cur' = MoveFor(files) /\ before' = files
  /\ attempts' = attempts + 1 /\ recovered' = FALSE
  /\ UNCHANGED <<files, receipts, started, moved, mode, crashes>>

\* FTL writeRestore: keep(...) per checked folder; keep ends in one update-ref.
KeepReceipt(step, f) ==
  /\ mode = "up" /\ Due(step)
  /\ receipts' = {r \in receipts : ~(r.move = cur /\ r.folder = f)}
                 \cup {[move |-> cur, folder |-> f, before |-> before[f]]}
  /\ pc' = step
  /\ UNCHANGED <<files, started, moved, mode, cur, before, attempts, crashes, recovered>>
KeepReceiptF1 == KeepReceipt("keep1", "F1")
KeepReceiptF2 == KeepReceipt("keep2", "F2")

\* FTL writeRestore: remove(folder.directory, deletes(writes)), one rm per path.
DeleteF1 ==
  /\ mode = "up" /\ Due("delete")
  /\ files' = [files EXCEPT !["F1"] = "t"] /\ pc' = "delete"
  /\ UNCHANGED <<receipts, started, moved, mode, cur, before, attempts, crashes, recovered>>

\* FTL writeRestore: checkout(..., updates(writes)) via checkout-index.
WriteF2 ==
  /\ mode = "up" /\ Due("write")
  /\ files' = [files EXCEPT !["F2"] = "t"] /\ pc' = "write"
  /\ UNCHANGED <<receipts, started, moved, mode, cur, before, attempts, crashes, recovered>>

\* FTL writeRestore `return yield* journal`: session-command.ts startHeadMove
\* -> persistEvent(head.move_started) -> commit-and-signal.ts write, one
\* uninterruptible SQLite transaction.
Journal ==
  /\ mode = "up" /\ Due("journal")
  /\ started' = started \cup {cur} /\ pc' = "journal"
  /\ UNCHANGED <<files, receipts, moved, mode, cur, before, attempts, crashes, recovered>>

\* SR commitHeadMove: inbox.landHeadMove -> finishHeadMove persists head.moved.
Land ==
  /\ mode = "up" /\ pc = Last
  /\ moved' = moved \cup {cur} /\ pc' = "idle" /\ cur' = "none"
  /\ UNCHANGED <<files, receipts, started, mode, before, attempts, crashes, recovered>>

\* The next step of writeRestore fails with a typed error (git or SQL).
\* Effect.tapError runs FTL rollBack(t, receipted) over the folders kept so far.
StepFails ==
  /\ mode = "up" /\ pc \in Steps /\ pc # Last
  /\ pc' = IF Break = "noRollBack" \/ ~\E r \in receipts : r.move = cur
             THEN "idle" ELSE "rollback"
  /\ cur' = IF pc' = "idle" THEN "none" ELSE cur
  /\ UNCHANGED <<files, receipts, started, moved, mode, before, attempts, crashes, recovered>>

\* FTL rollBack: putBack(dir, folder.to, now.worktree) moves paths still at the
\* target back to what the check saw ...
RollBackFolder ==
  /\ mode = "up" /\ pc = "rollback"
  /\ \E r \in receipts :
       /\ r.move = cur /\ files[r.folder] # r.before
       /\ files' = [files EXCEPT ![r.folder] = r.before]
  /\ UNCHANGED <<receipts, started, moved, mode, pc, cur, before, attempts, crashes, recovered>>

\* ... then update-ref -d drops the receipt.
RollBackDropReceipt ==
  /\ mode = "up" /\ pc = "rollback"
  /\ \E r \in receipts :
       /\ r.move = cur /\ files[r.folder] = r.before
       /\ receipts' = receipts \ {r}
  /\ UNCHANGED <<files, started, moved, mode, pc, cur, before, attempts, crashes, recovered>>

RollBackDone ==
  /\ mode = "up" /\ pc = "rollback" /\ ~\E r \in receipts : r.move = cur
  /\ pc' = "idle" /\ cur' = "none"
  /\ UNCHANGED <<files, receipts, started, moved, mode, before, attempts, crashes, recovered>>

\* The browser disconnects: src/lib/server/ws-rpc-handler.ts
\* runRpcWebSocketConnection closes its scope and RpcServer interrupts the
\* request fiber. Effect.tapError does not run on interruption, so nothing
\* rolls back. After Journal this also stands for landHeadMove failing.
TheBrowserDisconnects ==
  /\ AllowInterrupt /\ mode = "up" /\ pc # "idle"
  /\ pc' = "idle" /\ cur' = "none"
  /\ UNCHANGED <<files, receipts, started, moved, mode, before, attempts, crashes, recovered>>

TheDaemonDies ==
  /\ mode # "down" /\ crashes < MaxCrashes
  /\ mode' = "down" /\ pc' = "idle" /\ cur' = "none" /\ before' = Original
  /\ crashes' = crashes + 1 /\ recovered' = FALSE
  /\ UNCHANGED <<files, receipts, started, moved, attempts>>

TheDaemonStarts ==
  /\ mode = "down" /\ mode' = "recovering"
  /\ UNCHANGED <<files, receipts, started, moved, pc, cur, before, attempts, crashes, recovered>>

\* daemon-orchestration-layer.ts -> FTL recoverRestores -> recoverStoreRestores:
\* each owed receipt gets undoReceipt: putBack(target -> before) ...
RecoverFolder ==
  /\ mode = "recovering"
  /\ \E r \in Owed :
       /\ files[r.folder] = "t" /\ r.before = "b"
       /\ files' = [files EXCEPT ![r.folder] = "b"]
  /\ UNCHANGED <<receipts, started, moved, mode, pc, cur, before, attempts, crashes, recovered>>

\* ... then update-ref -d.
RecoverDropReceipt ==
  /\ mode = "recovering"
  /\ \E r \in Owed :
       /\ ~(files[r.folder] = "t" /\ r.before = "b")
       /\ receipts' = receipts \ {r}
  /\ UNCHANGED <<files, started, moved, mode, pc, cur, before, attempts, crashes, recovered>>

\* session-inbox.ts startup: danglingHeadMoves -> landHeld persists head.moved.
RollForward ==
  /\ mode = "recovering"
  /\ \E m \in started \ moved : moved' = moved \cup {m}
  /\ UNCHANGED <<files, receipts, started, mode, pc, cur, before, attempts, crashes, recovered>>

StartupDone ==
  /\ mode = "recovering" /\ Owed = {} /\ started \subseteq moved
  /\ mode' = "up" /\ recovered' = TRUE
  /\ UNCHANGED <<files, receipts, started, moved, pc, cur, before, attempts, crashes>>

Done ==
  /\ mode = "up" /\ pc = "idle"
  /\ UNCHANGED vars

Next ==
  \/ YouCommitTheMove \/ KeepReceiptF1 \/ KeepReceiptF2 \/ DeleteF1 \/ WriteF2
  \/ Journal \/ Land \/ StepFails \/ RollBackFolder \/ RollBackDropReceipt
  \/ RollBackDone \/ TheBrowserDisconnects \/ TheDaemonDies \/ TheDaemonStarts
  \/ RecoverFolder \/ RecoverDropReceipt \/ RollForward \/ StartupDone \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* Rules

\* The files a journalled move promised: every journalled move has the target.
FilesMatchHead == IF started # {} THEN files = Target ELSE files = Original

\* After startup recovery, the folders hold the Head's files.
RecoveredFilesMatchHead == recovered => FilesMatchHead

\* Whenever the daemon is up and no head move is running, the folders hold
\* the Head's files: a move is applied whole or not at all.
SettledFilesMatchHead == (mode = "up" /\ pc = "idle") => FilesMatchHead

\* A journalled move keeps a receipt for every folder, so it can be undone.
JournalledMoveKeepsReceipts ==
  \A m \in started : \A f \in Folders : \E r \in receipts : r.move = m /\ r.folder = f

\* Undoing a journalled move returns its folders to the files before the move.
UndoReturnsToPreMoveFiles ==
  \A r \in receipts : r.move \in started => r.before = Original[r.folder]

\* After startup, no receipt is left for a move the journal never started.
NoStrandedReceiptAfterStartup == recovered => \A r \in receipts : r.move \in started

\* Whenever no head move is running, every started move has landed, so sends
\* are not refused with head_move_in_progress.
NoStuckHeadMove == (mode = "up" /\ pc = "idle") => started \subseteq moved
=============================================================================
