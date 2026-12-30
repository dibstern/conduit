# Architecture Guide

Use this guide before changing daemon behavior, project routing, project services, event store, projectors, provider instances, session flow, instance management, or PTY behavior.

## Runtime Shape

| Area | Shape |
|---|---|
| CLI | `src/bin/cli.ts` is the thin entrypoint; `src/bin/cli-core.ts` routes commands. |
| Process model | `conduit serve` runs the server in the foreground. Other CLI commands use browser RPC over a protected Unix socket. `conduit service install` optionally keeps it running through launchd or systemd. |
| Daemon | Daemon lifecycle is owned by Effect domain services/layers under `src/lib/domain/daemon/*`, with low-level socket/server helpers in `src/lib/daemon/*`. `serve` enters through the Effect-backed foreground starter. |
| Multi-project model | One daemon can host many projects. Browsers reach them through one `/rpc` socket; each RPC names its `projectSlug` and the server keeps no current project. `/p/<slug>` URLs open the app; `/p/<slug>/api/status` answers a project's status and other `/p/<slug>/api/*` paths answer not found. |

## System Context Diagram

Mermaid Diagram: docs/agent-guide/system-context-diagram.mermaid

## Main Layers

| Layer | Main modules | Responsibility |
|---|---|---|
| CLI / control | `src/bin/*`, `src/lib/cli/*` | Operator-facing commands, setup, watcher, TLS helpers |
| Daemon | `src/lib/daemon/*`, `src/lib/domain/daemon/*` | Process lifecycle, persisted state, local RPC, project and instance registration |
| HTTP / WS edge | `src/lib/server/*` | Shared HTTP server, auth gate, static assets, project route dispatch, WebSocket upgrades |
| Project services | `src/lib/domain/daemon/Layers/project-services-layer.ts`, `src/lib/domain/project-services/*`, `src/lib/provider/opencode/*`, `src/lib/terminal/*` | Each project's services, provider event ingestion, OpenCode event translation and pollers, PTY upstreams. |
| Persistence | `src/lib/persistence/*`, `src/lib/domain/persistence/*` | SQLite event store, projectors (sessions, messages, turns, providers, approvals), migrations |
| Provider instances | `src/lib/provider/*` | Stateless execution engines (OpenCode, Claude Agent SDK) that stream events into the event store |
| Session domain | `src/lib/session/*` | Active session tracking, history paging, status polling, client-to-session registry |
| OpenCode instances | `src/lib/instance/*` | Managed and unmanaged OpenCode SDK/API runtimes, health checks, URL resolution, spawn/stop |
| Browser handlers | `src/lib/handlers/*` | Message-type dispatch into session, prompt, model, file, terminal, and instance actions |
| Contracts | `src/lib/contracts/*` | Implementation-free shared schemas and protocol declarations |
| Frontend SPA | `src/lib/frontend/*` | Svelte 5 app served by the daemon |

## Project Flow Diagram

Mermaid diagram: docs/agent-guide/project-flow-diagram.mermaid

## Key Boundaries

There is no per-project relay (deleted in 82tn.16, following t3code's one process-wide orchestrator). `ProjectServices` builds a project's parts on first use: `open` builds them once, `opened` reads them without starting anything, and `close` ends them. `test/unit/daemon/relay-retired.guard.test.ts` keeps `src/lib/relay` and every relay builder gone.

| Boundary | Meaning |
|---|---|
| Project composition | `ProjectServices` requires the daemon's `ProviderAdapters` registry and builds each project's session services, ingestion, model catalog, terminals, OpenCode readers and inbox on first use. It never constructs, recovers or shuts down driver adapters. |
| Source of truth | Durable conversation state lives in conduit's SQLite event store. Provider instances are stateless execution engines that stream events into the store. |
| Project-owned state | Project services, provider activity and client subscriptions borrow the daemon store. Projectors maintain materialized views from the append-only event log. |
| Session and turn owners | The daemon builds the engine, session managers, session setup, session workspace, drafts, `DaemonTurns` and `ProviderTurns` once. The daemon builds each project's session-manager parts from the registry through `ProjectServices`, so an unopened project works and a removed one is refused with a reason. A project's turns run through `attachProviderTurnsLive`; standalone tests with no daemon build their own owners through `ownSessionManagersLive` (`test/helpers/mock-factories.ts`) and `DaemonTurnsOrOwn` / `ProviderTurnsOrOwn` (`test/helpers/daemon-turns.ts`); `test/unit/daemon/relay-retired.guard.test.ts` keeps these fallbacks out of `src`. `ProviderTurns` keeps one project's Stop fences, account-switch holds and lifts across project reopenings, recovers that project's outbox Stops once, and runs each Stop in its session's owner scope. Only Owner Scopes opens project and session scopes, and these owners reach clients only through Event Delivery. `test/unit/daemon/owner-scopes.guard.test.ts` checks all of this. |
| Daemon-owned state | The config directory holds the protected local RPC socket, daemon config, recent projects, push settings, and all project history in one daemon store at `<configDir>/events.db`. Each project's services borrow this store. |
| Frontend delivery | Frontend assets are built separately with Vite and served as static files by the daemon's HTTP server. |

Before projects open, offline startup migration imports registered and retained per-project stores from `<configDir>/projects/<slug>/events.db`, including legacy `<project>/.conduit/events.db` sources. Runtime `SaveProject` registration prepares and imports its primary folder's history before publishing the project or opening its services. It reserves the live store's SQL connection without starting a transaction while the importer commits through its own connection. The importer normalizes private copies, commits history to the daemon store, and archives the sources as described in [ADR-0006](../adr/0006-daemon-store-import-normalises-copies-and-keeps-the-first-owner.md). A failed preparation or import makes only its project unavailable until restart retries it; committed imports with backup-only failures remain usable, as specified in [ADR-0008](../adr/0008-a-failed-import-blocks-its-project-and-removed-history-stays-hidden.md).
Each project storage directory retains its main folder in `project.json`, so re-adding that folder reuses its inactive slug and history, while other folders reserve occupied or unowned storage slugs. Removing a project closes its services and retains its rows in the daemon store; the history stays hidden until the project is registered again.

`SessionDirectory` exposes only `projectOf(sessionId)`. The daemon queries `sessions.project_id` in the shared store at lookup time and returns an owner only while that project is registered. Session IDs are primary keys, so each stored session has one owner.

Session counts live only in the daemon store. `DaemonHandle.getSessionCounts`
reads every project's count with one grouped query; daemon status and
`/api/projects` use it for opened and unopened projects alike, counting
registered projects only. `daemon.json` holds no session counts.

Read-model subscribers detect dropped advance publications after a bus overflow.
Catch-up sources read a shared window through the newest queued advance, including
unrouted advances, and send row deltas plus durable tombstones. They replace the
view with a snapshot only when tombstones cannot cover the cursor or the source
requires a rebase. `CONDUIT_TEST_ADVANCE_BUS_CAPACITY` changes only the advances
buffer capacity, and only with `NODE_ENV=test`.
Detail windows include message and part removals retained across message
recreation, so overflowing open session views catch up with deltas. Ordinary
detail resumes keep their existing policy.

## Effect Ownership Guardrails

- The codebase runs on Effect 4, pinned to an exact `effect` version. RPC, SQL, HTTP and socket modules come from `effect/*` subpaths; only platform-node and opentelemetry remain separate `@effect/*` packages.
- Daemon and project internals should be owned by scoped Effect Layers and services. Do not add app-internal `Effect.runPromise`, `Effect.runSync`, `Runtime.runPromise`, `Runtime.runSync`, or object `.runPromise` / `.runSync` calls.
- The surviving runtime boundaries are explicit compatibility edges: the local CLI RPC client, Preview Gate's `node:http` callback, OpenCode SDK fetch and `OpenCodeAPI`, Claude SDK permission callback, and the frontend transport Promise API. `test/unit/effect/runtime-boundary-grep.guard.test.ts` keeps the list.
- Project state belongs in self-constructing domain Layers under `src/lib/domain/project-services/*`, never in `Layer.succeed(Tag, alreadyConstructedInstance)` bridge composition.
- CLI commands use the same `WsRpcGroup` and daemon handlers over a filesystem-protected Unix socket with NDJSON framing. Browser PIN authentication remains required on network WebSockets.
- Browser real-time transport remains WebSocket-based. Effect RPC runs over the WebSocket protocol for migrated browser operations; raw PTY input remains the terminal data-plane path.

## Short-lived subprocesses

`Subprocess` is an Effect `Context.Reference` with one shared default owner.
`makeDaemonLive` supplies a scoped override, shared by every project.
Standalone callers use the default; tests can supply an isolated owner.
`run(command, args, { cwd, timeoutMs, key?, priority? })` returns an Effect with
`stdout`, `stderr`, and `exitCode`. Nonzero exit codes are results; spawn,
timeout, signal, output-limit and owner-shutdown failures are typed
`SubprocessError`s. Commands share four slots. Queued interactive commands run
before background commands, with FIFO ordering within each priority. Keys share
only pending work, and cancelling one waiter leaves other waiters intact.

Session git belongs to one daemon module, exposed by
`domain/daemon/Services/session-git.ts`. Its interface is `read(sessionId)`,
`changes`, `invalidate(target)`, and `runReads`, the git reads that
Background starts once the daemon is serving. Canonical folder keys share git reads across
sessions and projects. Viewed folders refresh every 5 seconds and running
folders every 15 seconds. Listed folders older than 30 seconds get a safety-net
refresh for changes outside the probe targets, at most one every 20 seconds daemon-wide,
oldest first, so idle cost does not grow with listed sessions; dormant folders
refresh on hints. Reads only refresh a folder that was never published. Hints
have a two-second leading/trailing throttle. Viewed folders can read at that
throttle; other tiers retain their cadence. Tool results request a hint without
refreshing lineage.
Run ends, presence changes and ref changes force a refresh; a worktree's ref
changes are its own branch and the default branches, not other worktrees'. One
scoped daemon fiber probes directories sequentially using async stat calls, every
500 ms viewed, 1 second running, 5 seconds listed and 10 seconds dormant. Targets
are the checkout directory, HEAD, index, packed-refs in the git and common
directories, the current branch's exact loose ref, and the reader's merge-ref
dependencies: origin/HEAD and its symbolic target chain, main and master.
Shared refs use the common directory for linked worktrees. Missing loose paths
remain targets so ref creation and packed-to-loose moves are detected. HEAD and
symbolic-ref changes update the targets, including nested branch names. Stat
changes to HEAD and refs trigger async content comparisons before forcing a
read; index and checkout-directory changes are hints. A hinted folder's presence
is checked once per hint, before the scheduler reads the clock. Releasing an
owner drops its probe targets and interrupts in-flight work without waiting for
native filesystem requests. Directory and session membership use `OwnerScopes`;
commands use the shared Subprocess owner at background priority.

Readers consume `session_git_published` in the same SQL snapshot as the session
row. Git and session/sidebar versions commit together. RPC list reads serve
the publication, including absence, and leave
membership and refresh scheduling to the daemon coordinator. A first non-RPC
read may await publication. Canonical folder identities are memoized; the owner
forgets them on presence changes. Project rows have folder identities rather than
session IDs, so they read the same published SQL view directly. Repository
identity discovery runs during registration and save, not project-list reads.

Read RPC dispatch supplies `ReadRequest`, an Effect 4 `Context.Reference` inherited
by request fibers. The owner warns at most once per minute when reads request
commands. `CONDUIT_STRICT_READ_SPAWN=1` turns this into a defect. The legacy
Promise runner also rejects before enqueueing; session git's existing best-effort
catches still return no git state. Strict mode remains opt-in while existing
read paths still refresh git state. `SessionDiffList` and `SessionDiffFile` are
named outside the read prefixes on purpose: a session diff snapshots folders into
a private store under `<configDir>/folder-timeline/`, so it spawns git, and only
while a Diff pane asks.

`Subprocess.metrics` returns a JSON-serializable snapshot of spawn counts and
cumulative wall and synchronous spawn time, globally and by command, plus active,
queued and peak active counts. Snapshots also publish on the Node diagnostics
channel `conduit:subprocess-metrics` when commands finish. Synchronous spawn time
measures only time spent calling Node's `spawn`; wall time excludes queueing and
ends after the child closes. The idle-budget E2E can subscribe before daemon
startup and retain the last snapshot. Worker-thread hosting is deferred until
that representative E2E measures the remaining main-thread cost after the
session-git changes. Short-command tests alone do not settle that decision.

`scripts/check-subprocess-boundary.mjs`, run by `pnpm lint:rules`, restricts direct
child-process imports to the owner and explicit long-lived process owners. Its
separate list of remaining one-shot callers must only shrink.

## PTY lifetime

Local terminals belong to a detached per-user PTY host, not the server. The host
entrypoint is `src/bin/pty-host.ts`, emitted by the server build as
`dist/src/bin/pty-host.js`. It imports the same stamped build ID as the server.
`LocalPtyServiceLive` connects lazily and starts the host when creating the first
terminal. Each project discovers its terminals by their owning project folder,
recorded separately from their start cwd so session worktree terminals remain
discoverable after a move or restart. Legacy creates use cwd as the owning folder.
Hosts advertise support for a separate owning folder. A retained older host can
continue serving its terminals and creating terminals in the project folder;
worktree creates fail before spawning until that host is restarted.
A project's terminal service attaches to a snapshot
of up to 50 KiB of UTF-8 scrollback followed by live output. Replay uses
`pty_output` with `replace: true`, including empty history, so the browser resets
its buffer and renderer before accepting live output. Replacing a disconnected
proxy resynchronizes browsers already attached to that terminal. A lost host
connection emits `pty_exited`; the next host list removes missing terminals with
`pty_deleted`. Replacement replay for a confirmed running local terminal carries
`restored: true`, allowing the browser to clear its exit flag. Ordinary lists
preserve exit flags, including when an older RPC response arrives after an exit
event. Unavailable input returns a `PTY_INPUT_FAILED` system error. Closing a project
detaches its proxies; it does not kill hosted shells.

Discovery errors preserve cached tabs until a successful host list or confirmed
socket absence. Closing a disconnected or undiscovered terminal first discovers
and closes the surviving hosted shell. Close and restore share a lock so a pending
attach cannot reintroduce a closed terminal.

The protected `pty.sock` and `pty-host.log` live in the Conduit
config directory, respecting `CONDUIT_CONFIG_DIR`. An atomic directory election
and a generation-specific socket ensure one host.
`pty.sock` points to that generation's socket. Paths exceeding macOS's 103 usable
socket-path bytes use a persistent user-owned hashed symlink under `/tmp` to the
config directory, budgeting for the private UUID socket too. IPC paths use
private permissions while PTY shells retain the inherited umask. The host uses
versioned NDJSON over the socket and
refuses incompatible protocol versions. A different build is replaced only if
the host atomically confirms that no terminal tabs remain, including exited tabs
with saved scrollback. Otherwise the compatible old host stays alive and the
server logs the mismatch.

`SIGINT`, `SIGTERM`, and restart RPC leave live terminals running. `conduit stop`
terminates all hosted terminals and the host. A host with no live
terminals and no connected clients exits after 30 seconds; set
`CONDUIT_PTY_HOST_IDLE_TIMEOUT_MS` to a positive timeout in milliseconds to change
the grace period. Saved exited tabs can expire with an idle host. A live terminal
keeps its host running through server downtime. Test harnesses explicitly stop
their own hosts before removing temporary configuration directories. To kill
all hosted terminals and stop the host, run
`node dist/src/bin/pty-host.js stop`. To force a host upgrade, killing its
terminals, run `node dist/src/bin/pty-host.js restart`. These commands use the
same config-directory environment override as the server. Ordinary server
restarts never require them. The NDJSON `hello`/`stop`/`stopped` control envelope
must remain stable across protocol versions: explicit forced control may retry
once with the reported host version, without exposing an incompatible terminal
connection or signaling a PID. Incompatible control framing fails safely.

## OpenCode lifecycle

The daemon-level OpenCode Instances module
(`src/lib/domain/daemon/Layers/opencode-instances-layer.ts`) owns each
instance's lifetime. Managed OpenCode starts lazily on the first `use` (a user
action such as creating a session, sending, or answering a prompt) through one
shared start. Background paths (pollers, startup) use the non-starting
`ifRunning` client and never start it. Start Instance is a `use` with an empty
scope.

An instance has demand while a `use` scope is open, or while OpenCode reports a
busy or retrying session, or a pending permission or question, in any
subscribed directory. The module derives this from its shared event stream and
reconcile results; nothing registers holds and no Conduit projection is read.
The stream is open exactly while there is demand or a grace timer runs.

An open OpenCode draft retains a scoped `borrow` through `SubscribeDraftModels`.
It starts the selected instance and refreshes that instance's catalog on every
connection, without binding a project or creating a session. Switching harness,
closing or sending the draft, or disconnecting the browser releases its hold.
The same instance owner stops a server started exclusively for inventory 30
seconds after its last hold releases. A real `use` or observed session activity
permanently returns that start to the ordinary idle policy. A server already
running when borrowed keeps the ordinary policy too. Account ids name concrete
servers throughout routing and demand tracking. A borrow released during
startup still arms grace when the shared start finishes.

The account snapshot's default selects the OpenCode instance for new drafts.
`openCodeStartSelection` in the contracts falls back to managed OpenCode while
the selected server is unreachable, without changing the saved default.
Without a selected default, the first configured OpenCode endpoint is used,
excluding no-server placeholders; with no endpoint, managed OpenCode is used.
Backend driver-default resolution uses the same rule and live runtime health.
The browser waits
for the instance and default snapshots before holding an initial pick.
Draft inventory errors surface even when an older
in-memory catalog exists; passive discovery retains its cached fallback.

`CONDUIT_TEST_OPENCODE_BORROW_IDLE_TIMEOUT_MS` is a test-only positive integer
millisecond override for that 30-second inventory grace. It leaves
`CONDUIT_OPENCODE_IDLE_TIMEOUT_MS` unchanged. The process harness exposes it as
`opencodeBorrowIdleTimeoutMs`; the draft borrow guards use 1,000 milliseconds.

When demand reaches zero a grace timer arms (10 minutes;
`CONDUIT_OPENCODE_IDLE_TIMEOUT_MS` overrides it). New demand cancels it. On
expiry the connect-time reconcile runs again, so a missed busy event is caught,
and the instance stops only if demand is still zero. While a session is busy
the reconciler polls `/session/status`, so a missed idle event only delays the
stop. An idle stop closes the stream, then terminates a managed instance's
process group; external instances only lose their stream. A `use` during a stop
waits for it, then starts again. Stop Instance stops regardless of demand.

`SIGINT`, `SIGTERM` and restart RPC leave managed OpenCode running. The next
server re-adopts it and reconciles; with no demand its grace timer arms.
`conduit stop` terminates it.

## Communication Flow

| Flow | Path |
|---|---|
| Browser to project | Browser loads the SPA over HTTP, `RequestRouter` serves auth/setup/health/info/themes/project routes, and the daemon upgrades `/rpc` into the routed `WsRpcWebSocketHandler`. Each RPC names its project; `ProjectServices` opens that project's parts and `src/lib/handlers/*` serve it from session, instance, file, terminal, and bridge services. |
| Provider to event store to browser | Provider instances stream events into the SQLite event store. Projectors update materialized views (sessions, messages, turns). Pollers reconcile provider-side status. Event Delivery streams normalized events to the clients subscribed to each Audience. |
| CLI to daemon | Commands such as `status`, `stop`, `AddProject`, and `SetPin` use the browser RPC contract over the protected Unix socket; the daemon updates config and registries, registers new projects, whose services open on first use, and rebroadcasts instance status changes. |

## Running the server

Start `conduit serve` in a terminal, or use `conduit service install` for an
optional login service. New service units run `conduit serve` through the login
shell. The hidden `--foreground` alias keeps older units working.

The server owns the HTTP/WS edge, project registry, config persistence, event
store writes and projections, outbox and reactor, attachment to Claude runners,
and supervision of the PTY host and managed OpenCode. Claude runners own their
lifetime; closing a project detaches started runners and stops unfinished spawns.
Explicit full stop and project
removal terminate registered runners after the project closes. The server refuses
an occupied configured port before acquiring runtime resources.

`pnpm dev:all` rebuilds on save and moves the running Conduit onto the new build
while sessions keep running. The server answering on its config dir, dev:all's
own foreground child or a supervised service, is asked to Replace its Daemon
Generation (`RestartWithConfig`), so its Keeper and endpoints stay. With no
server it starts a foreground child. Ctrl-C stops that child and leaves a
service running. Failed builds leave the current server running. It also runs
Vite, proxied to that server, for instant UI hot reload. For a child server,
pass options with `pnpm dev:all -- --port 2700`.

`scripts/dev.mjs` runs one cycle (build, restart, wait) at a time, and a newer
change cuts short the running cycle's waits. A Replace is done once the build
record names the new build. A server still on another build after the Keeper's
Warm-up and Step-down deadlines (`CONDUIT_WARM_UP_MS`, `CONDUIT_STEP_DOWN_MS`)
and 5s more prints `still on build X` with the tail of `daemon.log`, and
dev:all waits for the next change. The Keeper restarts a crashed Daemon
Generation itself, so dev:all starts its child again only when that Keeper
exits 75 (a Keeper update). A started server is up once it answers `GetStatus`
from the expected PID, so a slow boot only prints progress. Every stop is
bounded: a signal, 10s grace, then `SIGKILL`. A server that does not answer
within 10s, or refuses the Replace, is wedged: dev:all's own child is stopped
and started again, and launchd/systemd's service on this config dir gets
`SIGKILL` for its supervisor to respawn, never `SIGTERM` (a supervisor leaves a
clean exit stopped) and never a replacement child. An unsupervised server
dev:all did not start is stopped and replaced by a child. Concurrent dev:all
runs on one port keep the latest arrival. A second Ctrl-C kills every process
group dev:all started and exits 130.
`test/integration/daemon/dev-startup.test.ts` covers these paths with real
builds and servers frozen with `SIGSTOP`.

`SIGINT` and `SIGTERM` mark DaemonSettings as shutting down and dispose the server while preserving
independent runners, terminals and managed OpenCode for re-adoption. The process
exits 0 after shutdown; a second `SIGINT` exits immediately. `conduit stop` uses
RPC for a full stop of the server and those processes. With no server it exits 0.

Bare `conduit` registers the current project over RPC and prints its URL. When
the server is unavailable it prints guidance to run `conduit serve` or
`conduit service install` and exits 1.

### Activity and drain

An external scheduler may power the machine off, so it needs to know that
nothing is running and that nothing new can start. The idle threshold and the
power operation stay with the scheduler.

`Admission` (`domain/daemon/Services/admission.ts`) is the daemon-wide gate and
the only owner of drain state. Every new start goes through `Admission.start`,
which refuses it with `draining` or counts it until it is stored, in one
synchronous step. The doors are:

- the RPC table: `startsWork` in `server/ws-rpc.ts` names the RPCs that start a
  turn, session, terminal or server. Add a new one there.
- launches and sends from MCP and from inside a session, in `session-orchestration.ts`.
- scheduled starts: the continuation sweep and the limit policies in `daemon-turns.ts`.
  These wait for the drain to end, and their durable state survives a stop.

Answers, approvals, Stop, reads and inputs already queued still pass, so
admitted work can finish. Work that outlives its start and that no stored row
shows, such as a title, a goal summary or a setup script, is counted with
`Admission.count`. Automatic recaps are skipped during a drain.

`WorkerActivity` (`domain/daemon/Services/worker-activity.ts`) counts what is
live. A part that fails or takes over 5s reads `null`, which makes the snapshot
incomplete and never idle. It compares an event mark from before and after the
counts, so work that moves while it reads is never idle either. OpenCode servers
Conduit does not manage are not asked for their terminals.

Drain state is in memory. A restart opens the gate, changes `generation` and
makes `CheckDrain` answer `drain-not-current` for the old id. `GetActivity`
needs `read`. `BeginDrain`, `CheckDrain` and `CancelDrain` need `maintenance`,
and there is no MCP tool for them, so an agent or a drive token can't drain.
`test/integration/daemon/drain.test.ts` races a browser send and an MCP launch
against a drain; `harness-drain.spec.ts` covers the banner and
`harness-environment-drain.spec.ts` a paired machine's notice.

## Browser Routes

Browser session addresses are `/s/<id>` on the app origin and
`/s/<id>?env=<environmentId>` for a paired machine. `/` opens the session
list without selecting or creating a session. Unknown or offline targets
must never resolve against the app origin's daemon.

The browser connects directly to each daemon's `/rpc`. Each daemon keeps
its own store and sees only its own IDs. The browser scopes IDs by machine
and grant in `stores/environment-session.svelte.ts`. The RPC client rejects
mixed owners and removes that scope at the wire boundary. Each Machine
in `transport/environments.svelte.ts` owns its subscriptions, clock offset
and connection lifetime. Capture the originating connection's abort signal
for delayed work. A changed selection never retargets an outstanding action.

Pairing requires a PIN-protected Tailscale Serve origin. The host issues
a one-use invitation scoped to its tailnet or a preselected app origin.
After confirmation, the exchange binds the grant to the exact requesting
origin, including its port. The browser trades the invitation
for a device credential and requests a fresh purpose-bound ticket for every
RPC socket, Browser Tab stream, attachment read or Page navigation.
`server/environment-access.ts` owns admission and per-method rights. Keep
credentials out of links, logs and the server-side session store. Revocation
retires the grant and closes its connections. Delegating access requires
an explicit Admin grant with all Standard permissions. Recheck the issuing
grant after Serve verification. Changing or retiring it invalidates its
unused invitations. Redeemed grants are independent. Paired Admins cannot
edit their own grant or reset the host identity. The ordinary same-origin
browser and CLI retain their existing authentication paths.

A worker pool replaces the invitation with a grant signed by the machine that
serves the app. `Services/worker-pool.ts` is the only owner of
`worker-pool.json`: the Ed25519 signing key, the approved inventory file and
origins, and each identity seen while allowed. It rereads the file on every
`ManageWorkerPool` call. A worker trusts one origin, key and rights ceiling,
saved from `--enroll-from`. To enroll, the browser gets a one-use challenge
from the worker, sends only its digest to the app's machine, and returns the
signed grant to the worker. The grant names the worker's environment and origin,
the app origin, the browser's sign-in and the challenge, so it works once, there.
The device's rights are what both machines allow. Revoking such a device also
blocks its sign-in from enrolling again. `transport/worker-pool.svelte.ts` adds
and forgets machines as the pool changes. An unreadable inventory changes
nothing. The inventory alone never authorizes a connection.
`harness-environment-pool.spec.ts` covers the whole journey and
`test/integration/daemon/worker-pool.test.ts` the refusals.

With `externalServe` set, a system service owns Tailscale Serve and Conduit
never runs the Tailscale CLI. `external-serve.ts` verifies the root-written
status file. `EnvironmentAccess.reachable` guards every HTTP request and
WebSocket upgrade with a live check, so it never trusts the status shown in
Settings. A request counts as local only when it comes from loopback, names a
loopback host and carries no forwarding headers. A sweep every two seconds
closes remote sockets once the check fails.

`GET /api/projects` remains only as a liveness probe, used by
`test/integration/flows/daemon-lifecycle.integration.ts`,
`test/unit/effect/http-router-layer.test.ts`, and the router/server tests under
`test/unit/server/`. Browser project lists and project removal use daemon RPC.
The dashboard's `DELETE /api/projects/:slug` endpoint has been removed.

The sidebar Scope is one project selected by `?p=<slug>` locally or
`?p=~<environmentId>~<slug>` remotely, or all projects when `p` is absent. Search, paging and live rows filter by project slug. Project
arrangement shows one heading per project using its title, even when projects
share Repository Identity. Identity belongs to folders and remains visible in
the project dialog. Project Groups and their settings have retired; old group
scope URLs are replaced with an unscoped URL at the router boundary. Existing
configuration ignores retired settings and drops them on the next save.

## Page tools

Agents check HTML pages with `html_preview` and publish them with
`html_render`; Codex, Claude, Cursor and OpenCode all declare both. Daemon
Settings turn page tools on or off (`pageTools`, on by default). Shared numbers and headers live in
`src/lib/contracts/page-constants.ts`.

- **Runner bridge.** A Codex runner declares both tools on `thread/start`
  when page tools are on (`codex-page-tools.ts`). Calls reach the daemon as
  `conduit-tool-call` on the runner connection and are answered by
  `PageToolCalls` (`src/lib/page-tool/page-tool-calls.ts`), which re-reads Daemon
  Settings per call. A Run's stop or its session's deletion cancels calls in
  flight; a cancelled call stores nothing.
- **Claude.** The runner's in-process `conduit` MCP server carries both tools
  (`claude-runner-launch.ts`), allow-listed and read-only so every permission
  mode runs them unprompted. The translator stores them under their bare names
  and keeps only the JSON reply; the screenshots, which Claude also repeats in
  `tool_use_result`, are never stored.
- **Cursor.** A Cursor runner registers both tools as SDK custom tools
  (`cursor-page-tools.ts`), whose replies may carry images. Cursor reports them
  as MCP `custom-user-tools` calls; `cursor-tool-events.ts` maps them back to
  the canonical names, keeps only the reply's text and reads the preview or
  page id from it.
- **OpenCode.** Conduit's managed OpenCode plugin
  (`opencode-worktree-plugin.ts`) declares both tools and sends each call over
  the protected socket as `OpenCodePageTool`, which checks the caller, the
  managed instance and the session binding, then runs the Page Tool under the
  session's active Run. The reply's screenshots go to the model as file
  attachments; the translator reads the preview or page id from the output, and
  stored snapshots drop every tool part's attachments.
- **Page Tool** (`Services/page-tool.ts`). `publish` runs `prepare-page.ts`
  (inline images from the session's Effective Folders, reject layouts a growing
  frame cannot hold, hash), then runs the Page Check in both themes in the Page
  Browser (`preview-page.ts` `checkPage`), which also measures the page's
  height at each of `PAGE_MEASUREMENT_WIDTHS_PX`. It stores the page as an
  attachment and records `page.published`, with those heights and the check
  html_render answers with, in one transaction. Publishing the same page twice
  returns the first record. `preview` prepares the page the same way, loads it
  in each appearance asked for (`previewPage`), then stores the screenshots and
  records `page.previewed`. Each load settles in stages (load event, fonts,
  network quiet, finite animations, two frames) within `PAGE_SETTLE_BUDGET_MS`,
  each holding back `PAGE_SETTLE_STAGE_RESERVE_MS` per later stage so one that
  times out leaves the rest their turn. The Page Check then runs in the page
  (`layout-check.ts`, `drawing-check.ts`).
- **Pages route.** `GET /p/:slug/pages/:hash/:build` is authenticated, serves
  only `text/html` attachments for the current `SERVER_BUILD_ID`, and wraps them
  with conduit's head (`src/lib/page/wrap-page.ts`: theme tokens, fonts, a
  height bridge). `PAGE_ROUTE_HEADERS` send `PAGE_CSP`: a CSP sandbox with
  scripts and forms but never same-origin, no `connect-src`, no frames,
  `frame-ancestors 'self'`. `PageCard.svelte` frames it with the same sandbox
  and resizes only on messages from its own frame. Until the first one, it is
  as tall as the stored height for the widest measured width the card fits
  (else the narrowest) in the current theme; a page published without heights
  starts at `PAGE_CARD_DEFAULT_HEIGHT_PX`. It passes conduit's theme
  in the frame URL's `#theme=` fragment and posts later changes to that frame
  (`PAGE_HOST_CONTEXT_CHANGED_METHOD`). A page taller than
  `PAGE_INLINE_MAX_HEIGHT_PX` clips with a fade behind Show full page.
- **Page Browser** (`Services/page-browser.ts`, `Layers/page-browser-layer.ts`).
  One shared chrome-headless-shell, launched by playwright-core on the first job
  with Chromium's process sandbox required (sandbox-off flags are rejected),
  closed after `PAGE_BROWSER_IDLE_SHUTDOWN_MS`, relaunched after a crash. Each
  job gets a fresh context on a made-up origin, and its network goes through a
  per-launch public-only SOCKS5 proxy (`Services/public-proxy.ts`). Each launch
  is recorded under `<configDir>/page-browser/processes/` so the next daemon
  kills a browser this one left behind. `html_preview` and `html_render` run
  their jobs on it. A tab lease (`lease`) holds a long-lived context behind a
  proxy of its own, whose caller-supplied policy decides each connection,
  loopback included. Leases take no job slots, keep the browser from idling
  out, and see `crashed` when it dies; the next lease relaunches it.
- **Browser Tabs** (`Services/browser-tabs.ts`, `Layers/browser-tabs-layer.ts`).
  One registry for the daemon's tabs. Each session's tabs share one lease,
  acquired in the session's Owner Scope and released with its last tab, its
  removal or its detach. One lock covers open, close and popup adoption; every
  other change is synchronous, so Owner Scope finalizers never wait on it. Caps:
  `BROWSER_TABS_PER_SESSION_MAX` per session, `BROWSER_TABS_MAX` in the daemon,
  popups included. A Driver switch names the epoch it saw, and only one switch
  per epoch lands. Tabs unused for `BROWSER_TAB_IDLE_CLOSE_MS` close. When the
  browser dies the tabs stay listed as `crashed` until closed. The lease comes
  from `leaseSessionBrowserContext`, so tabs follow the session network policy.
  `SubscribeBrowserTabs` streams the
  list to every connection. Agent actions (`act`, `visit`) take the tab's
  one-permit semaphore, so each tab runs one at a time, and are refused while
  the user drives. An action whose caller stops or times out keeps the permit
  until Playwright settles it, so a click can't land after the next action. The agent's tools (`page-tool/browser-tool-calls.ts`) bound
  each act to `BROWSER_ACTION_TIMEOUT_MS`, which keeps an approved call inside
  the approval bridge's budget, and a Stop answers a Run's calls in flight at
  once, leaving its tabs open.
- **Session network policy** (`Services/session-network-policy.ts`).
  `leaseSessionBrowserContext(sessionId)` leases a Browser Tab context that
  reaches the public internet and only this session's live Servers.
  `decideConnection` takes each proxy connection: only the literal hosts
  `localhost`, `127.0.0.1` and `::1` reach a Server, and only while the Run
  Ledger lists it for the session and the port's listener still matches its
  ServerKey. The proxy then connects to the address that listener holds.
  `liveServerOn` in `session-activity.ts` does that check, and the Preview Gate
  uses it too. Every other loopback port is refused, and so are the daemon's
  HTTP port and any listener in the daemon's own process. A name resolving to
  loopback, a private address or a link-local address falls to the public
  rules, which refuse it. `decideRequest` takes each request to a Server: it
  allows a top-level navigation (`Sec-Fetch-Dest: document`), a request with a
  `Sec-Fetch-Site` of `same-origin`, `same-site` or `none`, or a request whose
  Origin (or, without one, Referer) is a live Server of the session. Anything
  else is refused as `public-initiator`. The proxy parses each HTTP/1.1
  request and WebSocket upgrade, checks the Server still holds the port (each
  request opens its own upstream connection), and asks the rule. For HTTPS and
  WSS it first opens the browser's TLS with a certificate made for each browser
  launch (`proxy-certificate.ts`). The browser trusts that one key through
  `--ignore-certificate-errors-spki-list`, and only the daemon holds it. The
  proxy then speaks TLS to the Server without checking the Server's
  certificate, since the ServerKey check already named who holds the port.
  Public HTTPS is never opened. Every path a page can take, workers,
  SharedWorkers and redirect hops included, crosses the proxy, so one check
  covers HTTP and HTTPS alike (conduit-test-6zn97.25). Refusals reach the
  lease's `refusals` with host, port and reason. Two costs: the browser's leg
  to an HTTPS Server is HTTP/1.1, so a Server that only speaks HTTP/2 fails,
  and the tab accepts a Server's self-signed certificate.
- **Tab stream** (`server/browser-stream-socket.ts`,
  `Layers/browser-tab-viewer.ts`, `Layers/browser-tab-page.ts`). The upgrade
  router serves `BROWSER_STREAM_PATH` beside `/rpc` with the same origin and
  PIN checks; each connection is one viewer (`full`, `mini` or `thumbnail`) of
  one tab. A tab screencasts only while someone watches, and thumbnails alone
  get a smaller cast. Each viewer has one slot per message tag, so a viewer
  that stops reading holds one frame and never slows the others; the socket
  awaits each send before taking the next. Input applies only while you drive
  (`copy` is always answered). A pointer up and every focus change report
  `editableFocus` with the field's box. A full viewer's size sizes a Fill tab,
  `viewerTheme` drives appearance `follow`, a watched tab is never idle, and a
  top-level navigation the lease's proxy refused carries `refused` on the
  `navigation` message. `NavigateBrowserTab`, `SetBrowserViewport` and
  `SetBrowserTabAppearance` are the tab's RPCs.
- **Browser Tools** (`BROWSER_TOOLS` in `contracts/browser.ts`,
  `provider/conduit-tools.ts`, `page-tool/browser-tool-calls.ts`). Twelve
  `browser_*` tools, declared by Codex, Claude, Cursor and OpenCode the same
  way as the page tools and gated by the `browserTools` Daemon Settings switch
  (on by default), which the daemon re-reads per call. Each tool's entry
  carries two rules. `refusedWhileYouDrive` (act, evaluate, navigate, dialog,
  resize, set_appearance, close) answers with who drives instead of running.
  `needsApproval` (act, evaluate, dialog) goes through conduit's own permission
  prompt on every provider: plan and ask modes ask, dontAsk refuses, the rest
  run. Each result names its tab and Page Visit, which the completed event
  stores as refs. An act publishes the agent pointer to the tab's full viewers.
- **Browser frontend** (`frontend/components/browser/`,
  `stores/browser-tabs.svelte.ts`). `BrowserViewer` holds one tab stream
  socket. `BrowserView` is the full viewer (the Browser view, `Alt+6` on
  desktop, a views card on the phone). It carries the URL row and the Driver
  toggle, and while you drive it sends the mouse, wheel and keys, or the
  phone's touch, to the page. `BrowserPlayer` floats a mini viewer over the
  chat while no Browser view shows the tab. `BrowserPlace` lists every
  project's tabs, and `OpenWhereMenu` asks whether a Server opens in conduit's
  browser or a new browser tab. `BrowserStatePage` stands in for the frame
  when there is no tab, the tab crashed, the page was refused, or the stream
  is reconnecting.
- **Select menus and page dialogs** (`browser-tab-page.ts`,
  `BrowserSelectMenu.svelte`, `BrowserPageDialog.svelte`). The headless page
  draws neither a native select menu nor a dialog, so the tab stream sends
  them as `selectMenu` and `dialog` slots and the full viewer draws a
  stand-in over the page. A select menu opens under its field, or over it when
  the options don't fit below, takes your keys while open, and sends
  `selectChoice` back, which counts only while you drive. A Driver change
  closes it. A dialog (alert, confirm, prompt,
  leave-page or HTTP sign-in) is pinned over the top of the page and answered
  with `dialogAnswer`. While the agent drives, the stand-in says it is
  answering (`browser_dialog`) and offers Take control. Only you can accept an
  HTTP sign-in, since the credentials are yours.
- **Page Browser install** (`Services/page-browser-install.ts`). Whether page
  tools are on or off, downloads the pinned Chrome for Testing build
  (`chrome-headless-shell-pin.ts`) at server start into
  `<configDir>/page-browser/`, checks its SHA-256 and unpacks it through
  `zip-guard.ts`. An `install.lock` lets one server per config directory install
  (`waiting` for the others). Failures retry after
  `PAGE_BROWSER_INSTALL_RETRY_DELAYS_MS`, then stay `failed` until Retry or a
  restart. A Daemon Settings browser path replaces the download (`custom`).
  Test daemons download only from `CONDUIT_TEST_PAGE_BROWSER_MIRROR`.
- **Status.** The Daemon Settings Browser row reads settings from
  `SubscribeDaemonSettings` and install status from `SubscribePageTools`.
  `SetPageTools` and `SetPageBrowserPath` persist through `DaemonSettings.update`;
  a scoped follower applies changes at startup and after each update. Install
  failures leave page tools on, and `RetryPageBrowserInstall` retries them.
  When the browser in use cannot start,
  the Page Browser reports why through `recordLaunch`, and status shows `failed`
  with `failures: 0` and an actionable reason from
  `src/lib/page-browser/launch-failure.ts`: a missing shared library with its
  apt package (`PAGE_BROWSER_LIBRARY_PACKAGES`), a sandbox refused as root, or
  user namespaces blocked. Retry clears it; the next job launches again.

## Provider Runtime Notes

- `ProviderAdapters` owns one Claude, OpenCode and Cursor adapter for the daemon's lifetime. `DaemonOrchestration` owns one engine, command read model, reactor and outbox drain for every project. Commands resolve their project through `SessionDirectory`; streamed output and interactions use the current project services lent through `ProviderAdapters.registerProject`. Recovering projects finish startup and the shared adapter recovery pass before the daemon drain starts. Then `DaemonOrchestration.start` forks Background into its own scope: the work that launches helpers: the port watcher's scans, session git reads, runner upgrades, the user avatar lookup, project shell environment capture and the default Codex account check. Only the repository identity refresh still launches git before serving, because `GetProjects` at ready returns refreshed identities. A reopened project borrows the same engine and reattach only their own retained sessions. Registered projects awaiting their services keep their commands pending without an attempt; explicitly unavailable projects receive durable `project_unavailable` refusals, and removed projects receive `project_inactive`. Runtime project registration prepares imported controls only for that project's rows, preserving other projects' live claims. While a save holds the existing project save lock, imported rows awaiting registry publication also stay pending; control refusal uses registration truth rather than the sidebar's filtered project list. Unstarted refused sends persist their failed user message and error atomically with the refusal. Claimed intake counts as started even before its start projection; unavailable projects retain it for recovery, while removal retires the verified session runner before cancelling its command. Runners awaiting project services keep their output unacknowledged until reattachment. Run ownership admits one terminal per run; later Claude background message accounting uses nonterminal `message.completed` events. Test fixtures with no daemon build their own engine and drain (`makeOrchestrationRuntimeLayer` in `test/helpers/provider-adapters.ts`). Project disposal releases adapter attachments; daemon shutdown closes the shared engine and adapters.
- Adapter constructors take daemon services and SDK dependencies, never a project folder, extra folders or shell environment. Session launches and project discovery receive an explicit `ProviderCall`. It carries the project and session IDs, admitted account, effective workspace root, extra folders and frozen shell environment. The shared engine resolves these fields before adapter entry; durable commands re-resolve environment values rather than storing credentials. Account-scoped one-shot text generation uses its selected account and an isolated scratch folder.
- Account resources have a separate lifetime from adapters and sessions. `AccountResourceScopes` lazily shares one resource per exact account ID and generation. Concurrent callers join the same open; invalidation interrupts that account's work and waits for its resource to close. A later open gets a new generation. Turns, pending prompts and background work hold demand through `use`; idle resources close after grace. Cursor uses these scopes for its SDK credential stores. OpenCode's account servers belong to `OpenCodeInstances`, whose scoped `use` is the adapter's only client route. Removing an account leaves other account resources and the three adapters alive.
- `AccountDirectory` resolves Claude login folders when loading and changing accounts. Relative folders use the daemon's launch cwd; `~` and `~/` use its home. An account without a configured folder keeps the captured launch login and its SDK-default or configured kind. The original configured spelling remains in persisted settings. Runs, discovery and scratch text generation receive the same absolute account folder, regardless of project or query cwd. The legacy config resolver uses the same rule.
- Session-owned provider state remains in the event store when account resources close. Claude query rebinding and Claude account-scope adoption are separate migration slices, 82tn.9.3 and 82tn.9.4. The current driver contract exposes cross-account native continuation only for Claude; Cursor and OpenCode reject `ContinueSession`. The process proof records that limitation explicitly.
- Do not assume a fixed OpenCode HTTP server or debug port. Managed OpenCode test instances can run on dynamic ports, and the active base URL should come from daemon/project config, logs, or test output.
- OpenCode integration goes through the OpenCode SDK/API client in `src/lib/instance/*` and `src/lib/provider/opencode-provider-instance.ts`.
- Claude integration goes through the Claude Agent SDK provider instance in `src/lib/provider/claude/*`; Claude flows normally expose SDK events rather than a separate localhost debug server.
- The SQLite event store is the durable handoff between provider instances and browser clients. Provider instances should not become another source of UI state.
