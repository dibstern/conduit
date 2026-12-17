# ADR-0019: A launch is a phase of the session

- Status: accepted
- Date: 2026-12-17
- Context: epic conduit-test-cjak5 (Session Launch), ticket conduit-test-cjak5.7

## Context

Sending the first message from a New worktree draft used to make the
worktree first and the session second. The draft left the sidebar at once,
but the session row appeared only after git had made the branch and checkout:
seconds, longer in a large repository. Other clients saw the draft vanish with
nothing in its place, a reload lost the launch rail, and only the tab that
pressed send saw progress. The draft was held by a claim marker that a startup
sweep released after a crash, and a failure handed the draft back through the
sender's connection alone.

## Decision

1. **The session exists from the first commit.** Session Launch writes
   `session.created` with `launch {kind, startedAt}`, the inbox's admission of
   the first message and the draft's promotion in one commit. Every client
   shows the row at once and follows the draft to it.
2. **Preparing is started and not ready.** A session is Preparing while
   `launch_started_at` is set and `launch_ready_at` is not. A local launch
   writes `session.launch_ready` in its first commit, so no reader special-cases
   local. Only Session Launch appends `session.launch_*` events, and a guard
   test keeps it that way.
3. **The intent is recorded before git writes.** Session Launch records
   `session.launch_reserved {intent}`, the paths, branch and base the launch
   claims, before it materializes anything. The ready commit then records the
   workspace with its ownership and `session.launch_ready` under the session's
   workspace lock. It writes nothing if the session stopped Preparing, and the
   launch undoes its worktree instead.
4. **Effective Folders are absent while Preparing.** The folder lookup waits
   until the launch is ready, and fails with `SessionGone` if the session is
   deleted first. Terminals, diff and turns opened while Preparing start in the
   worktree, never in the main checkout. The inbox admits messages to a
   Preparing session but holds them, beside switching, closing and head moves.
   The ready commit's advance releases the hold and the drain hands the first
   message off; the startup drain does the same after a crash.
5. **One ending routine.** Failure, user delete, crash recovery and graceful
   shutdown all end a launch the same way: undo the intent, then one write
   admitted only while the session is Preparing. A failure's write holds
   `session.deleted {cause: launch-failed, returnedTo}`, the draft un-promoted
   with its error, and the queued message returned to it with its attachments.
   The session's tombstone names the draft, so every view on the session,
   live or catching up, follows it there instead of to the next session. Undo
   runs first, so a crash between the two leaves the row Preparing and
   recovery repeats the undo. When undo fails, the deletion marker lists the
   leftover paths for the existing post-delete cleanup.
6. **Recovery runs at daemon startup.** Every Preparing session, in every
   project, goes through the ending routine with "Conduit restarted while
   preparing this session", before the servers accept a request. Graceful
   shutdown runs the same pass after they stop.
7. **The launch is owned by the session.** Preparation runs in the session's
   Owner Scope, so closing the session or the project interrupts it, even
   mid-checkout: Git is killed and the claim rolled back. Title
   generation starts when the first message is admitted, so it runs while the
   worktree is built.

## Rejected alternatives

- **Claimed drafts as rows.** A draft that stands in for a session until git
  finishes makes every row reader learn two kinds of row, and the draft still
  has to become the session later, which is the step that went missing.
- **A separate launches feed.** The sidebar would merge a second feed with its
  own ordering and reconnect rules, and a launch would still need a hand-over
  to its session.
- **Merging drafts into the session feed.** Drafts are not sessions: they have
  no account, transcript or workspace, and every session reader would have to
  skip them.
- **A browser-drawn row.** Only the sending tab knows about it, a reload loses
  it, and other clients disagree about what exists.

## Consequences

- A failed launch's draft comes back after git finishes undoing, about a
  second, not instantly.
- Every reader of a session's folders must cope with their absence while
  Preparing; the folder lookup's wait covers terminals, diff and turns.
- A user delete of a Preparing session must end the launch through the same
  routine, so no worktree, branch or draft is left behind.
- Every launch kind goes through Session Launch (cjak5.11): local, an existing
  worktree, a No-project folder and a New worktree. CreateSession only decodes
  the plan and calls it. The claim marker and its startup sweep are gone; a
  launch's undo removes only a folder it made, never one it found.
