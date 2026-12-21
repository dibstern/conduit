# ADR-0019: A launch is a phase of the session

- Status: accepted
- Date: 2026-12-17
- Context: epic conduit-test-cjak5 (Session Launch), ticket conduit-test-cjak5.7
- Amended: 2026-12-21, Workspace Preparation moves from Session Launch to
  Session Workspace: the intent is a Workspace Intent recorded as
  `session.workspace_reserved`, and Session Workspace alone undoes it
  (decisions 3, 5 and 6; conduit-test-c1sda.1)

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
3. **The intent is recorded before git writes.** Session Launch asks Session
   Workspace to `provision` the folder. Session Workspace records
   `session.workspace_reserved {intent}`, the paths, branches and base the
   launch claims, before it materializes anything (stored
   `session.launch_reserved` events still decode). The ready commit then
   records the workspace with its ownership and, through Session Launch's
   `onReady`, `session.launch_ready`, under the session's workspace lock.
   `onReady` declines once the session stopped Preparing: the commit writes
   nothing and Session Workspace undoes the worktree. Undo deletes only a
   branch the intent plans to create, and only while its reflog still shows
   the creation marker.
4. **Effective Folders are absent while Preparing.** The folder lookup waits
   until the launch is ready, and fails with `SessionGone` if the session is
   deleted first. Terminals, diff and turns opened while Preparing start in the
   worktree, never in the main checkout. The inbox admits messages to a
   Preparing session but holds them, beside switching, closing and head moves.
   The ready commit's advance releases the hold and the drain hands the first
   message off; the startup drain does the same after a crash.
5. **One ending routine.** Failure, user delete, crash recovery and graceful
   shutdown all end a launch the same way: one write admitted only while the
   session is Preparing. Session Workspace has already undone the intent when
   the preparation stopped, or its recovery will. A failure's write holds
   `session.deleted {cause: launch-failed, returnedTo}`, the draft un-promoted
   with its error, and the queued message returned to it with its attachments.
   The session's tombstone names the draft, so every view on the session,
   live or catching up, follows it there instead of to the next session. An
   intent still unfinished when the session ends hands its checkouts to the
   existing post-delete cleanup through the deletion marker.
6. **Recovery runs at daemon startup.** Session Workspace undoes every
   unfinished Workspace Intent, recording `session.workspace_undone`, before
   any launch can start. Every Preparing session, in every project, goes
   through the ending routine with "Conduit restarted while preparing this
   session", before the servers accept a request. The two recoveries run in
   either order: event retention keeps an unfinished intent's events, and a
   finished intent's completion while its reservation remains, so recovery
   neither misses an intent nor undoes a finished one. Graceful shutdown runs
   the ending pass again after the servers stop.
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
