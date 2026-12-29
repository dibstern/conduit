# Conduit project model

## Machine

A **Machine** is one Conduit installation with a persistent Environment ID.
A browser can open sessions from several machines in the same tab. The
**app origin** serves the tab. Unqualified links refer to its own machine.
A paired machine grants that origin and browser a **Device grant**. A grant
has its own ID and access rights. Re-pairing replaces the grant and ends
the old connection's authority, even when the Environment ID is unchanged.

Session IDs, project slugs and account names are local to a machine. The
same path on two machines denotes two separate checkouts.

## Project

A **Project** is a named, saved set of one or more Project Folders and the only
way sessions are grouped (ADR-0011). Its first folder is the main folder, which
no other project may use as its main folder; other folders can be shared.
Every session belongs to one project for life, and projects never merge.
Conduit is never "in" a project: the `?p=<slug>` Scope names a project but is
not app state, and the server keeps no current project either; each request
names its project. A project is not a runtime: one daemon serves all projects on its machine,
and a project's lifetime is its Owner Scope.
_Avoid_: current project; project relay as a place a project lives.

The **Scratch Project** is the hidden project behind New Session's "No
project". Each scratch session runs in its own `<configDir>/scratch/<session
id>/` folder. Only an unsent draft can switch between it and a real project.

## Project Provenance

A stored event or durable command belongs to the project's stable slug, its
`projectId`. Folder edits keep that identity. The store binds it at construction,
so event and command writers inherit it. Events use `events.project_id`; command
tables use their existing `project_key` as the project id column. It always holds
the slug, never a workspace path. Opening a per-project store stamps legacy
events and rewrites legacy command keys to its slug without changing ids, order
or payloads. Converging command metadata keeps the highest applied sequence.
Event sequences, command receipts and projector cursors carry that owner in
their in-memory contracts. List reads filter by Scope. Session-keyed reads,
projections, projector cursors and the version counter stay store-wide.

## Owner Scope

An **Owner Scope** is a project's or session's daemon-owned lifetime. A project
opens lazily beneath the daemon; a session opens beneath the project named by
its Project Provenance. Resources are acquired through its checked `acquire`
operation using `acquireRelease`. Closing unwinds sequential scopes in reverse
registration order. Finalizers read `detach` or `remove` from the close Exit:
detach releases server attachments while detached runners, the PTY host and
OpenCode keep running; remove stops the owner's runners, while managed OpenCode
keeps running until the daemon stops. Both close the session's Browser Tabs and
discard their context (decided 2026-12-09). Once removal finishes, the project's
unsent sends and controls are refused for good; a send already transmitted ends
by its runner's loss. Browser reconnects do not create or close these lifetimes.
Project lookups verify current registration. After close completes, a registered
project can open a new owner generation; retained handles stay closed forever.

## Audience

An **Audience** names who an event is for: one session and its Project, one
Project, every connection, or one PTY and its Project. A typed subscription table
decides its Audience when it opens. Session Directory resolves ownership at open;
streams a project's services produce retain that Project's Provenance. Failed ownership
lookups and requests for another producer's Project fail the subscription.
Mixed-project streams carry an Audience per row. Approvals and questions have
global Audience.
Session Row deletion tombstones retain their producer's Project Provenance even
after the Session disappears, so a resumed stream can address each removal.

## Interests

**Interests** are the sessions and Projects a connection views and the PTYs it
is attached to, with each PTY attachment qualified by its Project. Each
subscription holds its Interests until its scope closes. Overlapping views retain
independent holds. Session selection replaces that client's selected Interests.
If Interests stop covering an open subscription's Audience, the subscription is
interrupted, including pending producer work. A reconnect starts empty and
restores views by subscribing again. Interests are never persisted across daemon
restarts.

## Repository Identity

A Project Folder's Repository Identity is its canonical repository `key`, display
`name`, and repository toplevel `root`. It is derived locally by Git, without
contacting a remote. Non-git and bare folders have no working-tree identity.

Hosted origin remotes collapse SSH, HTTPS and Git URL spellings to
`host/owner/repo`. The key ignores userinfo, ports, trailing slashes, `.git`, and
host/owner/repository case. Nested groups remain in the key. The display name
preserves the repository name's case. With no origin, the key is the absolute
realpath of Git's shared common directory, so linked worktrees share a key and
display name while each keeps its own repository root. Unsupported or malformed
origins, such as local-path remotes, use that same shared-directory key.
Inaccessible folders, Git errors and timeouts produce no identity.

Stored projects and `GetProjects` use an optional `repositoryIdentities` map,
keyed by the project's folder paths. A missing entry means that folder has no
identity. An absent map is legacy state awaiting derivation; an empty map records
a completed attempt with no identities. A map follows folder paths regardless of
folder ordering and contains no detached folders.

Saving a project derives its current folders after path validation and realpath
resolution. Project-list reads lazily backfill legacy state and request a config
save. The daemon's project registry layer refreshes every stored folder before
HTTP/RPC consumers start, so remote changes are reflected after restart. Identity
discovery is best-effort and never rejects a project save or daemon startup.

## Session list Scope

The session list's **Scope** is one project or all projects. The URL's `p`
parameter selects a project by slug; omitting it shows all projects. Each scope
selection adds a browser history entry. `project:` search tokens select one
project. Unknown project slugs show an empty list without widening the scope.
Search, paging and live rows all filter by the project's slug alone.

Projects whose main folders share a Repository Identity remain separate projects.
Session rows show their project title. The sidebar's arrangement can group rows
by status, project or time; project arrangement has one heading per project,
titled with that project's title. Repository Identity remains a folder fact and
appears in the project dialog.

Old repository-group scope links are replaced with the unscoped URL when the
router reads them. Retired grouping settings in existing configuration are
ignored on load and dropped on the next save. No projects or sessions merge.

## Session Workspace

**Session Workspace** is where a session runs: Local uses the project's folders;
New worktree uses session-owned git worktrees on one generated branch. Its
recorded mapping from Project Folders to worktrees includes the move's cause and
origin, `existing` or `conduit`. Only the
Session Workspace service writes it, as a `session.workspace_changed` canonical
event through the session-command seam. An empty map means the project's main
folders; its projection keeps fallback and origin metadata when needed, otherwise
it is NULL. Existing sessions keep that default. Current branch names
are read from git, never stored in the workspace. Conduit launch and New
worktree moves retain the created checkout, branch and committed base as
deletion provenance; forks inherit the workspace without that ownership. A branch rename
validates every launch-owned checkout, renames their branches together and rolls
back Git failures. It records updated branch ownership as a
`session.workspace_changed` event with cause `branch-rename`, leaving workspace
paths, move cause and pending moves unchanged. Deletion follows that latest
owned branch name. The git pill offers Rename branch only while a session
launched in a New worktree holds a live claim, its launch's or a later New
worktree's, and refreshes git status immediately after a rename.

Deleting a session inspects its launch-created checkouts, including ones left
behind after a move or folder detach. Uncommitted changes, unpushed commits,
unmerged commits or an unknown default branch default the prompt to Keep.
Checkouts used by another live session are always kept. Cleanup follows the
canonical `session.deleted` event and is best-effort; it rechecks use and
dirtiness, never force-removes a dirty checkout, and removes a Conduit-created
branch only after successful checkout removal and a merged check. Detached
checkouts are kept unless their commits are known to be merged into the default
branch.

Cleanup also keeps a checkout while its session's Claude runner owns a live
process, including while stopping, exiting after idle, or being adopted after a
daemon restart. Clean up now reports "Agent process is running". This guard is
separate from quiescence and applies again at removal time, including immediate
removal after deletion when ending the agent fails. It reads the daemon's runner
pool, never discovers runners from disk. OpenCode sessions have no Claude runner
and are unaffected. Every cleanup run first stops live agents of quiescent
settled sessions, even when cleanup is Off. The sweep can then remove eligible
checkouts in the same run.

Automatic worktree cleanup applies only after a session settles or is deleted.
The default settle rule removes a checkout when nothing is missing: its inspected
head is an ancestor of local main or master, or origin/HEAD when set, and it has
no tracked changes or untracked, non-ignored files. This includes clean branches
with no new commits; squash merges are kept. This rule always protects
uncommitted and untracked files, even when the user's keep level protects only
tracked changes.

An optional settled-age rule removes checkouts after the configured number of
days since settling, even with unmerged commits. Never disables it; Right away
makes the next cleanup run eligible. This rule and the delete rule use the user's
keep level. The settled-age rule takes precedence when due. Automatic cleanup
keeps branches; a session whose checkout was removed continues in the main
folder through Worktree Closure. Active
sessions are never removed merely for inactivity, merging, or having no commits.

Each project can use the global cleanup rules, turn cleanup Off, or supply a full
Custom rules override in Settings. Overrides live in the project's daemon.json
entry, never in conduit.json, and each cleanup run reads the current effective
rules again before removal. Off projects still stop quiescent settled agents,
but Clean up now neither removes nor reports their worktrees.

Worktree sessions use their own branch's merged signal to settle through the
sidebar's automatic rule and return to Active when messaged, with that merge
ignored for the resumed work.

Conduit's Worktree daemon service creates a checkout under
`<configDir>/worktrees/<project>/<session>/<folder>` while the session is
Preparing. Each attempt claims its own path: when anything is already on disk
there, it takes `<folder>-2`, `-3`, like branch names, and leaves that entry
untouched. Session Launch then records its launch move through the Session
Workspace service in the ready commit. By default it starts
from the folder's committed HEAD on its current branch. A new worktree draft can
choose a local base branch for the primary Project Folder; other git folders
still start from their own current HEAD. Tags, remote refs and revision
expressions cannot be bases. Invalid bases fail before any checkout or branch
is created, and the Preparing session returns to its draft. A base requires New
worktree mode. Uncommitted changes
stay in the original checkout. Creation or launch failure rolls back the checkout
and its new branch. These worktrees cannot become projects or Project Folders.

A multi-folder worktree session creates a worktree in every git folder on one
branch name. Folders of one repository share a checkout and must resolve to the
same starting commit. Non-git folders and folders attached later are used in place and
reported as shared; detaching a folder keeps its worktree on disk.

Direct user moves require the session provider's `supportsWorktree` capability.
Claude supports moves. OpenCode keeps that capability disabled: its native
`moveSession` rejects a destination belonging to another repository. The narrower
`supportsNewWorktree` capability permits Conduit-owned launches. Creating an OpenCode session makes no OpenCode
call: its first turn creates the native session with Conduit's id, in the
session's folder.

**Effective Working Directory** is the primary Project Folder's worktree,
otherwise the primary folder for a conduit-created workspace. An existing move
can use its only mapped worktree instead. The
session's git pill and next provider launch use it; new terminals default to it
and the picker can start one in any Effective Folder.
**Effective Folders** are each Project Folder's session worktree when mapped,
otherwise the Project Folder itself. A worktree is session state, not a project. Git status is reported per git Effective Folder.
The file tree lists every Effective Folder, each Project Folder mapped through
the workspace, as a labelled root, primary first. Single-folder projects keep
their existing tree without an extra root row. File list and content requests
can target a root; requests without one still use the Effective Working
Directory. Mention completion continues to list that directory. Already-open
terminals keep their start folder. Other launch folders are the
remaining project folders mapped through the workspace. A user move updates the
session immediately and takes effect on the next turn, leaving a running turn
undisturbed.

Claude's successful `EnterWorktree` and `ExitWorktree` results emit the provider
event `workspace.changed`. The Session Workspace service resolves paths, folder
ownership, provider capability and git cache state outside commit permits, then
re-reads the session and records the move through the session-command seam.
Provider ingestion resolves before its write and records inside the receipt
transaction. The runner updates its saved launch folder so the next turn reuses
it. Claude-created `.claude/worktrees` folders are validated as linked git
worktrees of a configured project repository.

Startup cwd reports reconcile unrecorded agent moves unless a user move is
pending. `session.workspace_started` records the normalized reported cwd as an
observation, without changing the workspace. A matching startup after a user
move acknowledges it durably; a mismatching startup leaves that move pending.
Successful tool declarations also acknowledge a user move to the same path.

`claudeWorktreeState` derives the active EnterWorktree state from recorded tool
metadata. A user move remains pending until a later startup cwd or successful
worktree declaration acknowledges its effective working directory. Both states
survive daemon restarts without additional session columns.

**Worktree Closure**: a mapped worktree that is gone, its path missing or no
longer a checkout, maps back to its main folder whatever its origin. A project
folder chosen to work in is mapped to itself, is not a worktree, and never
closes. The Session
Workspace service's folder lookup records it as one `session.workspace_changed`
with cause `missing`, under the workspace lock, so turns, files, diff and
terminals all see it first, using the same pending Claude directive rules as a
user move. Only the closed folders are remapped; a missing main folder still
fails. The projector appends a `closed` marker to `sessions.worktree_markers`,
and the transcript shows one "Worktree closed · moved to main folder" divider
per marker, placed like resume dividers. A scratch session's folder is not a
worktree and never closes. A closed worktree's ownership claim is
no longer live: branch rename ignores it, while session deletion still
processes every claim. Forks copy the parent's complete worktrees map and
origin as a launch move before their first turn.

A closure opens the session's New worktree, `sessions.new_worktree`, which
collects the closed folders until a move maps them. The latest closure divider
carries its live state. Its New worktree button needs the provider's
`supportsWorktree` and `supportsNewWorktree`, so OpenCode shows none and its
request is refused. A request records `session.new_worktree_requested` and is
pending; the inbox drain starts it once the session is idle and not Preparing.
Behind a running turn the divider reads "New worktree after this turn · Stop
and switch", and Stop and switch is a plain Stop. A pending or creating New
worktree holds every message sent meanwhile, so they run in the new worktree.
A duplicate or stale request or start records nothing.

The attempt undoes the session's unfinished Workspace Intents and retires its
checkouts gone from disk, deleting a branch only when merged. Then it provisions
a `new-worktree` Workspace Intent for the closed folders; its
`session.workspace_reserved` makes the state creating ("Creating worktree…").
It reopens the session's latest surviving branch, otherwise starts a new branch
from each folder's current HEAD, at a path no earlier checkout of the session
claimed. The ready commit records `session.workspace_changed` with cause
`new-worktree`: the state clears, a `new-worktree` marker shows "Now in new
worktree · <branch>", and the session owns the checkouts as it would a
launch's. A failure records `session.new_worktree_failed` with reason
`branch-in-use` (the branch is checked out elsewhere), `git-failed` or
`restarted`, shows "Couldn't create worktree: <reason> · Try again", and
releases the held messages to run in the main folder. A project close or
restart mid-attempt undoes it and fails it as `restarted`; after a crash,
startup recovery does both. A request still pending survives either, and its
project's drain starts it.

## Session Launch

**Session Launch** turns a send into a session, for every launch kind: local,
an existing worktree, a No-project folder and a New worktree. Its first commit
writes the session, admits the first message and promotes the draft, so every
client shows the row at once. It owns the session's launch from that commit to
ready, and the one routine that ends a launch that fails, is deleted or is cut
off by a restart. Only Session Launch appends `session.launch_*` events.

A session is **Preparing** while its launch has started and is not ready. A
local launch is ready in its first commit; any other launch is Preparing while
it records, makes or builds its folder. A Preparing session has no Effective Folders: the
folder lookup waits for ready, so terminals, diff and turns start in the
worktree. Its inbox admits messages but holds them until ready.

A **Workspace Intent** is what Session Workspace claims before it writes
anything: paths, base, and each checkout's branch, planned as create (name and
creation marker) or reuse (name only); launches always plan create. Session
Workspace owns it and records it as `session.workspace_reserved` (stored
`session.launch_reserved` events still decode), so undoing after a crash knows
what to remove and never deletes a branch or folder it did not create: undo
deletes only a create branch whose reflog still shows its creation marker.
_Avoid_: Launch Intent.

**Workspace Preparation** is Session Workspace's internal seam for making a
workspace: `reserve` reads and validates and returns the Workspace Intent,
`materialize` writes it and reports progress, and `undo` removes it,
idempotently and from partial work. Session Workspace runs it behind
`provision(sessionId, intent, onReady)`: the ready commit records the
workspace and runs `onReady` (Session Launch's appends `session.launch_ready`);
`onReady` returning false records nothing and undoes the work. Undo is private:
`provision` undoes on refusal, failure or interruption, and Session
Workspace's startup recovery undoes every unfinished Workspace Intent,
recording `session.workspace_undone`.
See [ADR-0019](docs/adr/0019-a-launch-is-a-phase-of-the-session.md).

## Setup Script

A **Setup Script** prepares a New worktree session before its first agent turn,
and runs again in each new worktree a Worktree Closure's New worktree makes,
before the next turn. The daemon project setting takes precedence over the Project File. Empty or
whitespace-only settings clear the override. Local sessions never run setup.
Creation returns as soon as the session exists; its first turn waits for the
launch to be ready and for setup to finish. The script runs in the Effective Working Directory through
the user's shell with the project's shell environment. Output is merged, streamed
and capped at 64 KiB with a truncation note. A ten-minute timeout kills its process
group. A daemon-lifetime pipe also stops the group if the daemon dies. Failure
and timeout leave the session usable.

`session.setup_started`, `session.setup_output` and `session.setup_finished` are
canonical session commands. They project one notice in the durable transcript.
Interrupted setup becomes a failed notice on shutdown or the project's next startup,
so a restart never leaves it running forever.

## Project File

The **Project File** is `conduit.json` in the primary Project Folder, never in a
session's worktree. Its implementation-free Effect Schema accepts optional
`setupScript` and `sessionMode` and ignores unknown keys. It is read afresh for every new worktree
session. Invalid JSON or schema data skips setup with a visible notice; a daemon
setup override still takes precedence. An absent script means no setup.

## Default Session Mode

The **Default Session Mode** is `local` or `worktree`. The daemon project
override wins, then the Project File, then the daemon's global default, which
is Local when unset. Clearing a project override restores that inheritance.
The daemon resolver reads the primary folder's Project File afresh for each
draft project or provider change and returns the mode and its source. Invalid
files are ignored with a visible warning, including when a project override
wins.

New worktree is selected only when the project has a Git folder and the provider
supports creating worktrees. Otherwise the draft starts Local and the existing
control explains why. Explicit draft choices survive late defaults and layout
changes. Global edits apply to the next draft. Neither defaults nor workspace
choices are stored in browser storage.

## Workspace Hint

**Workspace Hint** is a suggested effective working directory when the latest
completed turn writes at least three times in one other worktree and never in
the recorded workspace. Read-only tools do not count, and writes split across
worktrees produce no hint. Relative paths use the workspace recorded during
that turn. The watcher resolves paths through the Session Workspace service
and never moves the session.

`session.workspace_hint_changed` projects the suggested path onto the session
row, so the hint survives daemon restarts. Accepting it uses the normal user
move; a move to that path clears the hint. Dismissal is daemon memory keyed by
session and hint folder, omitted from every client's session row through the
normal shell and family subscriptions. A different folder, or a cleared hint,
resets the dismissal. The hint works for writes back to the main checkout too.

The checkout pill shows the folder suggestion with Move and Dismiss actions on
desktop. Phones show an accessible icon and put both actions in the pill menu.

## Run

A **Run** is one provider execution owned by Conduit, with a stable identity
separate from the provider's native execution id. A session has at most one
active Run, which can accept several Run Inputs. The ledger stores four
states: Queued, Launched, Interrupting and Ended; Ended records an outcome and
a typed reason. Starting, Running and Settling are labels derived from a
Launched Run: Starting before any evidence, Running once there is activity,
and Settling when a result has arrived with no later activity. (Run ledger
CONTRACT.md, lines 56-59 and 704-706.)

_Avoid_: turn as a synonym for Run. A transcript turn represents one user
input; several inputs can belong to one Run.

## Run Input

A **Run Input** is one message associated with a Run, written by the user or,
for a Restart Note, by Conduit, including its native message identity when
known. Its states are Queued, Dispatching, Delivered
(sent or unknown), Accepted and Failed; delivery alone does not prove provider
acceptance. (Run ledger CONTRACT.md, lines 60-61 and 913-916.)

_Avoid_: Run or turn when the distinction between a message and its execution
matters.

## Run Effect

A **Run Effect** is a durable instruction produced by a Run Ledger decision
for a provider executor, such as start, steer, interrupt, end session or
probe. Its outcome returns to the ledger as succeeded, retryable, permanent or
delivery-unknown; delivery-unknown work requires a probe before any resend.
(Run ledger CONTRACT.md, lines 62-65.)

_Avoid_: outbox command as the domain name. The old command outbox is replaced
by Run Effects.

## Send Token

A **Send Token** identifies one transmission of a Run Effect, including timers.
A retry is a new transmission with a new token; tokens are never reused. Every
provider observation names the token of the send it answers, and evidence for a
token that is no longer live never changes Run state. Retiring a Run, an
attempt or a project retires its tokens.

_Avoid_: attempt, admission or version checks as a way to decide staleness;
they are what Send Tokens replace.

## Steer

A **Steer** is a Run Input admitted while a Run is active to redirect that
same Run. If the provider declines it, or its Run ends before it provably
reached the agent, the input returns to the inbox queue as the next message.

_Avoid_: parallel Run or joined Run. Steering adds input to the one active Run.

## Tombstone

A **Tombstone** is the durable fact that a Run is Ended. Later events carrying
that Run's id cannot reopen it or change its state. Late accounting (usage,
cost, token totals) is still recorded against the ended Run's inputs.

_Avoid_: an uncorrelated provider-idle observation or a delivery receipt as
proof that a Run is Ended.

## Run Ledger

The **Run Ledger** is the sole owner of Run state for every provider, including
Run Inputs, pending interactions, deadlines and Run Effects. Its verbs are
admit for new user input, observe for provider events and effect outcomes,
control for user actions and interaction answers, and settle for process loss,
expired deadlines or provider-session termination; other lifecycle views derive
from its decisions.

_Avoid_: runner state or outbox status as an independent authority on a Run.

## Decided record

A **Decided record** is one keyed piece of Run Ledger state as a decision left
it: the session's scalars, one Run, one send, one Run Input, and so on. Each
decision stores the records it changed, and loading a session reads its
records back. Nothing re-runs the rules over stored history, so a rule change
alters new decisions only, and a wrong stored decision is fixed by a correction
that commits new records. (Run ledger CONTRACT.md 3.12 and A.22.)

_Avoid_: command or fact entry for what the ledger stores, and replay or refold
for loading it. The ledger decides each event once.

## Task Run

A **Task Run** is one run of a provider task: a Claude subagent, shell,
monitor or workflow, foreground or background, or a Codex background command.
It is keyed by its task id and a run id: Claude's `run_id`, which a resumed
task gets anew, or the Codex command item id. Resuming a task opens a new Task
Run on the call that resumed it, and the earlier run keeps its own outcome.
Moving a task to the background flags its run; it does not open a new one. A
foreground run also ends when what waits for it stops: the provider's main
thread going idle, or the run that launched it ending. It is then stopped after
a Stop, otherwise lost. The Run Ledger owns every Task Run's lifecycle.

A Task Run is Open, Stopping or Ended. Ended records one outcome, completed,
failed, stopped or lost, and a reason. Lost is the one outcome Conduit concludes
itself: a run that leaves the provider's live list with no outcome is labelled
checking until a ledger alarm ends it lost, and process loss ends every Open
run lost at once and every Stopping run stopped. Conduit ends a process's runs before it ends the process,
including when a runner exits idle, so a run still open when its process
ends was lost unasked. A real outcome that arrives later replaces lost; nothing
reopens a run. Stopping is a requested stop with a deadline: the provider's
outcome ends it, or the deadline ends it lost. A nested run belongs to the
runtime root's Run Ledger and names its parent run. The Run Ledger owns the
run's description, which the provider can change after launch. Its progress
lives on the tool row that launched it, and that row shows the run's
description, state and outcome rather than the tool's own input and result.

A provider can list a task the Run Ledger cannot name: one from an older runner
build or CLI, or one its process never registered. It is no Task Run and shows
as none. While a runner's current list has such an entry, its session reads as
background work of unknown state, and Conduit does not retire the runner.

An Open run can be paused by the provider: no off-list alarm runs while it is
paused, and it does not keep the session busy. An ambient run is a watcher the provider
keeps alongside the session; it is tracked, but never counts toward busy, the
header or the turn's task chips.

A run's class, work, monitoring or serving, is derived from its kind and the
servers linked to it, never stored. An open work run in
the session's subtree keeps the session working, including while it is
checking or stopping; open monitoring and serving runs read as background.

A **Restart Note** is a Conduit-authored message telling the agent which Task
Runs ended lost because their process died without Conduit ending it, so it can
resume or restart them; the provider never reports those runs back on its own.
Runs the alarm ended get no note, and a user's Stop or session end ends runs
stopped, not lost. The Run Ledger records the note in the decision that ends
the runs. When any of them was work, it also starts a wake Run carrying the
note; otherwise the note goes out with the user's next message. The note shows
in the transcript as Conduit's. A note Run gets three starts in all, the
retries after 60 seconds and 3 minutes, and a start that fails or a crash
that loses its work uses one; usage-limit, permission and validation
failures are not retried. After that the note waits for the user.

_Avoid_: background task as the name, since foreground runs are Task Runs too;
task alone when one run of it is meant.

## History Graph

The **History Graph** is a session's conversation as History Nodes joined by
parent edges. Nothing is removed from it: rewound and abandoned branches stay
addressable. The `messages` projection, and the parts and turns keyed by a
message, are a view of the path from the root to the Head. A branch here is a
path inside one session; a Fork is a new session.
_Avoid_: deleting messages on rewind; transcript for the graph itself.

**History Node** is one Ended Run, whatever its outcome, with its Run Inputs,
its assistant output and its parent node. There is one node per Run, not per
turn, so a Run with a Steer is one node and a rewind to that Steer targets the
Run's parent.
_Avoid_: turn or message as the unit of history.

**Head** is the History Node a session points at. The transcript shown is the
path from the root to the Head, and the next Run's node becomes its child.
_Avoid_: latest message, tip.

**Head Move** is any change of a session's Head: rewind, undo,
edit-and-resend, regenerate or branch switch. It is a canonical event with a
cause, and it moves the conversation only or the conversation and its files.
Every Head Move can be undone. A move into pruned history is refused only when
it needs files.
_Avoid_: pending rewind, truncate.

**Head Log** is the list of a session's Head Moves with their causes. Undo
moves the Head back to where an entry started and adds a new entry, so undo
never loses a move.
_Avoid_: undo stack; undo appends and never pops.

**resume plan** is the Turn Launcher step that decides how the next Run
continues from the Head: the provider's native resume when its own session
contains the head path, otherwise a recorded context handoff. The UI shows
which one before sending.
_Avoid_: Resume, which names a session with a Limit Recovery continuing;
the native resume command, which is a send but not a Run; Resume Planner;
Continuation.

## Transcript Notice

**Transcript Notice** is a transcript row conduit writes itself, never the
provider: a notice (a silence, lost background work, a failed stop, a provider's
informational notice) or a turn's error. It is the last word of the Run open
when its fact arrived, or of the Head's node when none was. A notice never
reaches the model; a turn error does, through the context handoff.
_Avoid_: system message, which names the browser's rendering of one.

## Tool Call

A **tool call** is one tool invocation, recorded only by its existing tool row
in the `message_parts` projection. The row carries the Run id, the folder,
start and end times on the Server Clock and, inside a subagent, the parent tool
call. How long it ran is end (or now) minus start, worked out on read; no
stored duration (ADR-0018). It is open
while its row is running. Whether it runs in the background is the row's
set-only `background` column: the adapter sets `background: true` on the first
tool event that knows it, and the projector also reads an older event's
`metadata.backgrounded` (ADR-0017). Its Run's end leaves a background tool, or
one whose task the Run Ledger reports live, open. It owns no lifecycle and records no file writes: Run
state and busy belong to the Run Ledger, and file restore never reads it.
_Avoid_: Execution Span, Tool Span, a separate span table.

## Server Clock

The **Server Clock** is the daemon host's wall clock, which stamps every time
conduit stores. The one exception is a tool row a snapshot creates: it takes
its start and end from the same provider part, the only evidence for history.
A row a live event started keeps both ends on the Server Clock. The browser
never compares a stored time with its own `Date.now()`: its clock store
measures a separate offset to each machine's Server Clock on each connect and whenever the page
becomes visible, and every timer reads that store's `now` (ADR-0018).
_Avoid_: provider clock, browser clock, for anything compared with a stored time.

## Page Tool

A **Page Tool** is one of the two conduit tools every session gets on every
provider: `html_preview` checks a page and returns screenshots, and
`html_render` publishes it. One daemon-side Page Tool service owns both tools'
behaviour. Provider adapters and runners only declare the tools, forward each
call with its session and arguments, and return the service's result in their
provider's shape. A tool call names its page or preview in the refs on its
completed event: a typed page id or preview id, parsed from the result once, at
entry. Nothing downstream reads result text or picks an id by tool name.
_Avoid_: MCP tool, render tool, a page tool's logic inside an adapter.

## Published Page

A **Published Page** is a page `html_render` stored: the HTML blob, its
title, the height table and its Page Check report, recorded by one
`page.published` event and owned by nothing else. Its page id hashes the
prepared page and title, so publishing the same page again records nothing new.
The page is immutable; a changed page is a new Published Page with a new card.
Its card sits where the tool call naming its page id sits in the transcript.
_Avoid_: render, artifact, correlating a page by provider tool call id or Run.

## Page Check

A **Page Check** is the report conduit returns with every page tool call: the
prepare step's missing images and forbidden layout units, then one page load
per theme with its console output, uncaught errors, failed and blocked
requests, overflow, tiny text, low contrast, blank canvases, empty SVGs, failed
fonts and settle timings. Every list keeps its first entries and counts the
rest as dropped.
_Avoid_: lint, validation, self-check.

## Page Browser

The **Page Browser** is the daemon's shared headless Chromium. It has two
operations. Running a job loads a page in a fresh isolated browser context with
a given viewport and colour scheme, under the daemon's network policy. Holding a
tab lease keeps a long-lived browser context, under a network policy the caller
supplies, and opens pages in it until the lease is released; leases never take
a job's slot. Both run in the process sandbox. Install, launch, idle shutdown,
crash recovery, orphan cleanup, concurrency, cancellation and the network proxy
hide behind it. It knows nothing about sessions, pages, fonts, themes or tools.
_Avoid_: Playwright, Preview Gate, a browser per tool call.

## Browser Tab

A **Browser Tab** is one live page a session owns in the Page Browser. It
outlives tool calls and Runs, and ends when it is closed, reaped while idle,
its session or project is removed, or the daemon stops.
_Avoid_: preview tab, a Page Browser job.

## Driver

The **Driver** is who controls a Browser Tab: the agent or you. Only opening a
tab and the toggle set it; touching the page or a Run ending never does.
_Avoid_: owner, lock.

## Session Browser Context

A **Session Browser Context** is the one ephemeral browser context that holds
all of a session's Browser Tabs, with their cookies and storage. It lives while
the session has a tab and is discarded with its last one.
_Avoid_: profile, a context per tab.

## Page Visit

A **Page Visit** is an agent's open or navigate on a Browser Tab plus every
later Browser Tool call on that tab until its next open or navigate. Links the
page follows stay in the same visit. It is the unit of the chat row, and a
Browser Tool call names it, with its tab, in the refs on its completed event.
_Avoid_: navigation, a row per tool call.

## Browser Tool

A **Browser Tool** is one of the twelve conduit tools that drive Browser Tabs,
from `browser_status` to `browser_close`. Like the Page Tool, one daemon-side
service owns their behaviour; adapters only declare, forward and translate.
Every one but `browser_status`, `browser_open` and `browser_list` names its tab
by id: there is no current tab.
_Avoid_: Playwright MCP, computer use, a browser tool's logic inside an adapter.

## Folder Timeline

The **Folder Timeline** owns the Folder Snapshots of one real folder path,
shared by every session that runs there. It keeps them in a private object
store under the config directory, is the only code that evicts them, and never
writes the user's repository: its index, refs and HEAD stay untouched.
_Avoid_: shadow repository, snapshot cache.

**Folder Snapshot** is one instant of a folder: its index and working tree as
trees in the private store. Snapshots are taken at Run start, at Run end, and
before and after every restore, never per tool call. A git folder's snapshot
covers tracked files and untracked files that are not ignored.
_Avoid_: checkpoint, which already names compaction's message replay
checkpoints and Claude's own file checkpointing; per-tool snapshot.

**Change Unit** is one path's change in one folder over one Run: the path, its
content in the Run's start and end snapshots, and the Run id. It belongs to
that Run's History Node and feeds the turn diff. In a shared folder it may hold
another session's or the user's writes; it is never split by tool call.
_Avoid_: tool call change, attribution.

**Restore Plan** is the preview of a Head Move with files: per folder, the
target Folder Snapshot and the paths that would change, or a typed refusal
naming the other session. A restore is refused when another session ran in the
folder after the target snapshot or has a Run open there now; sessions that
never ran there do not count. A refused user can still move the conversation
only, or branch into a worktree.
_Avoid_: ambiguous, conflict or merged rows; nothing is attributed per path.

**Restore Receipt** is the durable record of an applied restore: per folder,
the Folder Snapshot taken just before it and the target it restored. Undo
restores the earlier snapshot, and startup uses the receipt to finish or roll
back an interrupted apply.
_Avoid_: restore log; Head Log entry, which records the conversation move.

## Usage Limits

**Usage Reading** is one account's usage at a moment: how full each window is
and when it resets, or that it couldn't be read. A reading ages; one taken
before a limit was hit says nothing about whether that limit has cleared.
_Avoid_: quota (for the reading itself), usage snapshot.

**Limit Recovery** is a session's record that its account hit a limit: when,
which limit, the reset time Claude reported, and any scheduled resume. A
session with only held messages has one too.

**Account Limit** is the single answer to "can this asker use this account
now": go, wait until a time (naming the window), wait with no known time, or
signed out. When a reading can't tell, the user's own actions go ahead and
automatic ones wait. Model-only and overage limits are never judged free
before their reset time.
_Avoid_: quota check, blocked state, availability.

**Held Message** is a queued message kept back because its account's Account
Limit says wait. It goes on the session's Resume, or earlier if the user sends
it now.
_Avoid_: parked message.

**Resume** is a session with a Limit Recovery continuing: cut-off work is sent
again and Held Messages go. It happens because the reset arrived, the user
asked, or the session moved to another account.
_Avoid_: release, unpark.

## Model Parameter Choice

A **Model Parameter Choice** is a stored model choice and the parameter values it
resolves to. Empty means Default and follows the provider's default without
pinning its current key. An explicit key must be offered by the current model.
The choice module owns validation, row changes and cheapest selection; pickers
and provider launches read its answer. Empty title choices use the cheapest
offered row values, while remaining empty in storage.

## Turn Launcher

**Turn Launcher** resolves everything a turn needs before it is sent: the
provider instance, account, config dir, shell environment, settings and resume
plan. It reads them from the stored turn command and the current Daemon
Settings. First delivery and runner recovery both launch through it and differ
only in how they send the prepared turn, so a recovered turn is planned exactly
like a first delivery.

## Turn Settlement

**Turn Settlement** records a turn's result in one transaction: provider resume
state, outbox and receipt. What it saves follows the result, never the provider
driver. A failed save fails the turn instead of being logged. A turn that
joined one already running only completes its receipt. The reactor, dispatch
and runner recovery all settle through it.

## Tool Outcome

**Tool Outcome** is how a tool ended, `succeeded`, `failed` or `stopped`.
Each provider adapter closes it: every adapter `tool.completed` must carry
`outcome`, and a snapshot's settled tool part carries `state.outcome`, absent
while the tool runs (ADR-0017). `stopped` is a tool the user or its run
interrupted. Cursor classifies live calls and reconciled conversation steps
through one converter. A background launch's receipt is a `tool.running` with a
`result`, so the tool stays open until its task's own `tool.completed` ends it.
Every provider stamps its tool and snapshot events `schemaVersion` 3, which
projects the outcome 1:1 as `completed`, `error` or `stopped`. Only the
projector still knows the legacy rule (`metadata.isError`, the task outcome in
metadata) for older events, so existing events need no migration.

## Tool File Change

A **Tool File Change** is a provider-reported change to one path, recorded in
`tool.completed.fileChanges`. Its kind is `add`, `update`, `delete` or `move`;
a move also names its old path. It retains the provider's patch text or supplied
before/after text. Edit text can describe only the replaced fragment. These
records are tool evidence, not snapshots of disk state or proof of shell writes.
An absent field falls back to one pure derivation from canonical tool input for
successful completed tools. An empty array explicitly records no file changes.
Existing events need no migration.

## Session Diff

A **Session Diff** is a read-only view of a session's folders by scope; the
`unstaged` scope compares each folder's index with its worktree, untracked
files included. Listing snapshots each folder into the **Folder Timeline**, a
private bare store per repository under `<configDir>/folder-timeline/` that
borrows the repository's objects and never writes its index, objects or refs.
A file's patch is served only for a path and blob pair the listing named;
once the store collects that snapshot the request answers Gone and the client
re-lists. Each folder lists or fails on its own: a deleted, moved or non-git
folder answers unavailable while the others list. A row whose git patch would
mislead names what changed instead: a submodule shows its commit pair; a Git
LFS file (by its `filter=lfs` attribute), a pure rename and a mode-only change
show no patch; CRLF and non-UTF-8 text is labelled, and non-UTF-8 bytes show
as Latin-1.

## Sidebar Overlay

**Sidebar Overlay** is sidebar state that is deliberately not a canonical
event: background-work liveness, held Stop, goal phase, compaction/retry status,
a dismissed Workspace Hint, Git status and a preparing launch's progress (its
Git steps, gone once preparation ends). Change the in-memory fact first,
then call the commit module's overlay operation so a reader woken by its advance
reads the new fact. An overlay moves the row's version, never its recency;
content changes move recency as today. No other code moves `session_sidebar`
markers for an overlay.
See [ADR-0016](docs/adr/0016-the-commit-seam-is-the-only-runtime-sidebar-writer.md).

## Turn log

A **Turn** is one user message and everything that follows it until the next
user message. It has one activity component across all its segments. This is
the reader's transcript unit, distinct from the provider turn prepared by
**Turn Launcher** and recorded by **Turn Settlement**.

A **Run** is one execution of the agent. A **wake Run** resumes work without a
new user message and stays inside the last Turn. A **Segment** is activity and
its trailing reply, ending at a result or a **Hand-back**. A Hand-back is an
AskUserQuestion or ExitPlanMode call that pauses for the reader.

An **Answer message** is the reader's answer to a blocking AskUserQuestion,
shown as a reader message once the tool result arrives: "Answered: <q>" (one
line per header for a question set) above the answer, with secrets masked. It
leads a **Continuation**: the rest of the same Turn, up to the next Answer
message or the Turn's end. A Continuation owns nothing durable. The Turn stays
one provider turn, and its strip keeps every Turn-wide fact: time, counts,
bill, recap, diff, ExplainAsk, Picks, minimised state, bulk read and Q&A, all
covering every Continuation. Only the Full log splits: the strip's log ends at
the "Asked <q>" row, and each Continuation has a row reading "Continued for
<time> · <counts>" that folds its own log. A Continuation with no work has no
row. A Codex async question's answer arrives as a follow-up user message whose
inputId is "async-question:<request id>:<call id>"; that message is shown as
the question's Answer message and leads a new Turn. A declined or unanswered
question, or a plan Hand-back, makes no Answer message; its row reads
"Asked <q> · Skipped" or "· Not answered". An answered question's row is just
"Asked <q>".

**Live**, **Waiting** and **Settled** are derived phases. Only the transcript's
last Turn can be Live or Waiting. While the session is processing, an open
last segment is Live and a last segment ended by an open Hand-back is Waiting.
Otherwise the Turn is Settled. Waiting uses the same pick rules as Live. A
Turn Waiting on a question the Question dock answers keeps the Live default.

The **Turn panel** owns whether the Turn is **Collapsed** or **Open**, and
which view an Open Turn shows. A Collapsed panel has no active view. A
**Show stop** is a message level or **Full log**, which includes every step
and messages in place. A **Message level** is one of the persisted values
`final`, `key`, `balanced` and `all`. The **Saved stop** is the session's
message-level override, or the global `defaultLevel` when there is no override.
With Jev off, the only Show stop is Full log.

A **Q&A tab** lists a Turn's Hand-backs in order, with their questions or plans
and answers, leaving out the questions the Question dock answers and answered
question sets, whose answer is their Answer message. Open Hand-backs are
answered there. Each listed Hand-back has a ? pin and log row that opens Q&A at
that entry, with Jev on or off; an answered question's ? pin and Asked row
reveal its Answer message. A Waiting Turn opens on Q&A unless the reader has
picked a view or the dock answers its question. Answering returns to the Live
default, Full log; a pick made while Waiting ends when work resumes.

The **Question dock** sits above the composer and answers a blocking question
asked alone, by the session or a child in its family. It shows one request at
a time, with a count of the rest. Such a question has no Q&A entry and no card;
its log row reads "Asking" with "Answer below", and its ? pin and row focus the
dock. Question sets and Answer anytime questions keep their cards.

**Answer mode** is the composer while the dock is up: its box is the docked
question's typed answer, and the session's draft is parked, unchanged, until
the request leaves. The draft's controls are absent. Its primary reads
"Answer", and its menu can send the typed text as a normal message instead.
Clicking an option only picks it; the primary sends. While a sent message is
being edited, the dock carries the primary itself.

A **Pick** chooses a message level, Full log, Q&A, the **Tasks tab** or the
**Usage tab**, which shows the Turn's economics and notable events. A **live pick** applies only to the
last segment while the Turn is Live or Waiting. It stops applying on settle;
a later wake Run starts fresh. A **settled pick** survives collapse, is
suspended during a wake Run and returns when the Turn settles. Picks stay in
memory for the page's lifetime, keyed by session and Turn; only the panel's
open state is persisted. With no applicable pick, the panel uses the saved
stop. Code retains the name `defaultLevel` for the global saved stop.

**Following** means the card tracks the newest message rather than a picked
message. The **Ticker** is the compact live log of the latest three steps,
with access to earlier steps. The **Show bar** is the Open panel's view
control. The **Notes line** explains hidden or unjudged messages and offers
read actions. **Opened directly** marks a message reached through a citation
or reveal even when its level would hide it. A **Reveal target** identifies
the message, step or Turn task a reveal request should open; a task's lands
on its Tasks tab row without opening it.

A **Strip** is the Turn's activity timeline, with one pointer owner for the
Collapsed dots and Open pins. A **Step** is one log row, identified by its
part UUID; compaction rules mark boundaries rather than steps. A **Pin**
identifies a message on the Open strip. Its Collapsed form is a **Dot**.
A **Step popover** describes the hovered Step without opening the log.

The **Card slot** is empty, selected or preview. The Strip owns its hanging
position and caret; the Turn panel chooses its card. A selected card hangs
below its pin, with a thumb at the same clamped position on the Strip. Only a
selected card can auto-read after the continuous-visible dwell.

A **Hover preview** temporarily fills the Card slot without changing the
selection, focus or read state. It shows a full read-only message card in
Collapsed, Open and Usage, except when that message is already selected.
Other hovered Steps get a Step popover at the pointer. Both overlays flip
above the Strip when space below is short, and Escape dismisses them.

A **Turn task** is a provider task one of the Turn's Steps launched: a Claude
background shell, subagent, workflow or monitor, or a foreground subagent. Its
launching Step's outcome decides first; otherwise the root session's lists do:
running while on the live list or inside its Settle window, unknown while the
server re-checks tasks, gone after. Tasks it started nest under it.

The **Settle window** is the 3 seconds a task still counts as running after it
leaves its root session's live list, because the SDK drops a task just before
its outcome arrives on another feed. The session store owns it; a switch to
checking is not a task leaving.

The **Tasks tab** lists a Turn's Turn tasks, grouped by kind, with the
finished ones under a collapsed **Finished**. Its badge counts the tasks still
running or unknown and is gone at none. Picking Tasks saves both the live and
the settled pick, so a Tasks pick made while Live is still there after the Turn
settles. Finished's expansion is stored with the pick.

A **Head chip** is a count in the Turn heading, either of one kind's running
or unknown tasks or of finished ones ("2 done"). Head chips show only while a
task runs or is being checked. Tapping one picks the Tasks tab at its group,
or with Finished open, straight from the panel rather than through a reveal.

## Skill Location

**Skill Location** is a provider discovery's answer to where a skill's content
lives: a file with its containment root, or content managed by the provider.
Discovery alone chooses it, using the session's account and Effective Working
Directory. Commands expose an opaque `skillRef`; content requests resolve that
reference through the same discovery and never interpret it as a file path.
Provider-managed skills without a file report that content is unavailable.

## Daemon Settings

**Daemon Settings** owns daemon settings through `get`, `changes` and
`update(f)`. Updates serialize, compute the next value from current memory, run
registered prepares for changed fields in order, save through the single
`DaemonConfigFile` writer, then update memory and publish. A failed prepare
saves and publishes nothing. A failed save leaves memory and the feed unchanged;
if a prepare already ran, `SettingsAppliedNotSaved` reports what took effect.
The whole update is uninterruptible; DaemonSettings is the sole owner of settings and runtime facts.

`changes` starts with the current value. `SubscribeDaemonSettings` exposes page
tools, PIN enabled, avatar choice, session retention, global worktree cleanup and
usage limits, suppressing structurally unchanged public values. Settings views
follow this feed. A daemon follower republishes the shell projects frame when
the new-session project changes. The page browser follows these settings,
including startup, and reports install status separately through
`SubscribePageTools`; a failed install leaves page tools on
with Retry available. Each owner saves its own section through DaemonConfigFile. Other code reads settings from memory. The CLI changes settings over RPC
when the daemon is up and writes the file only when it is down.

## Cursor Credential

A **Cursor Credential** is the effective key for one Credential Owner and the
active backend. Account environment wins; the launch environment belongs only
to the compatibility owner. A stored login must be unexpired and belong to the
same backend. Account resources alone resolve it, including auth status,
discovery, titles and turn preparation. Its fingerprint includes the active
backend; its key stays redacted until SDK access or runner wire encoding.

## Credential Owner

A **Credential Owner** is a Cursor Account or the Login Slot used before an
account exists. The adoption marker fixes which owner may use the daemon's
launch key. Changing the default or deleting that account never transfers the
key to another account. The daemon selects the backend and passes it explicitly
to runners; a runner reporting another backend is retired for upgrade.

## Keeper

The **Keeper** is the long-lived parent process `conduit serve` starts. It is
the only process that accepts connections on the server's fixed endpoints (the
main port, the onboarding port and the CLI socket), and it hands each one, unread, to the serving Daemon Generation. It never reads
requests, carries agent output or opens the store (ADR-0020).
_Avoid_: supervisor, proxy, relay.

A **Daemon Generation** is one daemon process under a Keeper, from spawn to
exit. At most one generation serves. During a Replace, the next generation's
Warm-up runs while the current one keeps serving. This is distinct from an
Owner Scope's owner generation.
_Avoid_: instance, worker.

A **Replace** moves service from the serving Daemon Generation to a new one: the
new one warms up, the Keeper holds new connections, the old one steps down, the
new one takes over, and the Held Connections pass to it. It is the only sequence
the Keeper runs; on first boot the step-down is skipped.
_Avoid_: restart, which also covers a cold start of the Keeper; reload.

**Warm-up** is a Daemon Generation loading its code and building only layers
that stay inside its own process, and it ends with `warmed`. The types keep the
Warm-up layer group from requiring anything outside it, so it can't reach the
store, Daemon Settings or a child process the serving generation owns.

**Step-down** is the serving Daemon Generation finishing in-flight requests,
closing the store (which frees the server lease), and exiting. It keeps or
stops its runners, PTY host and OpenCode as `stepDown.keepChildren` says, and
that flag is the only place this is decided.
_Avoid_: shutdown, which means a full stop.

**Takeover** is the next Daemon Generation, once the old one has exited, taking
the server lease, opening the store, loading Daemon Settings and finishing its
boot. It ends with `serving`, the point where the daemon is ready and its
background work starts.
_Avoid_: handoff, which is taken by context handoff.

A **Held Connection** is one the Keeper accepted while no Daemon Generation was
serving. It stays unread until it can be passed to the next serving generation,
and it is closed if that takes longer than 30s.
