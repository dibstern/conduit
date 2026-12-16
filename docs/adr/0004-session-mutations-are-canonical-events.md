# ADR-0004: Session mutations are canonical events; upstream providers are synced from them

- Status: accepted
- Date: 2026-09-10
- Context: conduit-test-42k7 (deleted sessions reappeared in the sidebar);
  hardening epic conduit-test-48mo
- Amended: 2026-09-26, scope clarified for per-viewer read state
  (conduit-test-mh7b)
- Amended: 2026-10-16, the outcome of the conduit-test-o5vp consequence (forks
  made children so they leave the sidebar) is superseded by ADR-0007; its
  mechanism, lineage as a canonical event, still stands (conduit-test-extp)
- Amended: 2026-12-16, creation is no longer asymmetric: Conduit chooses every
  session id, and OpenCode's native create moves from session creation to the
  first turn (conduit-test-cjak5.4)

## Context

`listSessions` reads the SQLite read model, which is projected from the event
store. Session mutations, however, each picked their own backends:

- `renameSession` wrote the event store for Claude-backed sessions and called
  `api.session.update` for the rest.
- `deleteSession` called `api.session.delete` and nothing else.
- `createSession` called `api.session.create` and nothing else.

No interface anywhere stated that a session mutation has to reach the read
model. Parity between the write paths and the read path was convention, held up
by whoever last edited the method — and delete never got the memo. A user
deleted a session, OpenCode forgot it, the `sessions` row stayed, and the next
`listSessions` put it straight back in the sidebar.

The failure was invisible for a second reason. When the FK constraint from the
half-finished delete did surface, the projection runner swallowed it and
returned success, so the mutation reported that it had worked.

Three things had to be true at once for this bug to exist: mutations could
choose a backend, nothing typed the choice, and the error channel lied.

## Decision

**A session mutation is a canonical `session.*` event.** Mutations go through
one module, `src/lib/domain/relay/Services/session-command.ts`, whose interface
is `applySessionCommand(command)` plus the `SessionCommand` type. The pipeline
behind it is fixed:

1. append the canonical event to the event store,
2. project it into the read model, strictly,
3. sync upstream, best-effort.

**Commands are typed as the event payloads they become.** `SessionCommand`
indexes `EventPayloadMap`, so a mutation with no corresponding `session.*` event
cannot be expressed at all. This is what makes the conduit-test-42k7 class of
bug unrepresentable rather than merely tested for: there is no way to write a
mutation that skips the read model, because the command *is* the thing the read
model is projected from.

**Upstream providers are synced FROM events, never written directly.** Upstream
sync is an adapter — `SessionUpstreamAdapter` — with two implementations:
OpenCode maps `session.deleted` to `api.session.delete` and `session.renamed`
to `api.session.update`; Claude is a no-op, because the Claude Agent SDK has no
server-side session registry to keep in step. Two adapters, so the seam is real
rather than hypothetical. Provider branching happens once, at adapter selection,
instead of inside every mutating method.

**The local write is authoritative; upstream sync is best-effort.** A projection
failure fails the command, because a user told a session was deleted must not
find it still listed. An upstream failure is logged with operation, session id,
and cause, and the command still succeeds — Conduit's durable state is the
source of truth, and the provider is a cache of it.

`test/unit/effect/session-mutation-boundary-grep.guard.test.ts` enforces the second
half of this structurally: a direct `api.session.create|update|delete` call
anywhere in `src/` outside `session-command.ts` fails the build. There is no
allowlist to curate — the rule is the architecture, stated once. A companion
assertion pins the calls that are supposed to be inside the seam, so deleting
the adapter cannot make the rule pass vacuously.

## Scope (amended 2026-09-26)

This decision covers changes to the session itself: facts about the
conversation that a provider may also hold, such as its existence, title,
lineage and deletion. It does not cover per-viewer annotations, and read state
is the one that exists today.

"Read up to here" records where a user's attention got to, not something that
happened in the conversation. No provider has the concept, so the upstream step
of the pipeline would be a no-op for both adapters. That is the sign it sits
outside this seam rather than an exception to it. The event log is permanent,
and a note about one viewer does not belong in the conversation's history
forever. Matrix draws the same line: read markers live outside a room's event
graph.

Read state is therefore written directly to the read model, through one module,
`SessionAttention`, using the commit-and-signal `stamp`. The stamp bumps the row
version and publishes the row after commit, so every client sees the change. The
guarantee this ADR exists for still holds, by a different mechanism. The write
goes straight into the table `listSessions` reads, so it cannot miss the read
model. A boundary test, in the style of `session-mutation-boundary-grep.guard.test.ts`,
fails the build if anything outside `SessionAttention` writes `seen_version`.

Main's `session.read` and `session.unread` events predate this amendment. They
stay decodable, so the stored log still reads, but they no longer project.
Migration `0024_read_state_to_turn_ends` carries their effect over once: a
session main showed as read is seen up to its last turn end, and any other
session starts one short of it. Then it drops `read_at` and `marked_unread_at`.
A session copied in from a provider (a Claude fork) starts seen up to its last
imported turn end. `SessionAttention` writes that after the import commits.

`CanonicalEvents` marks `session.read`, `session.unread` and
`tool.input_updated` as retired. Their schemas remain available to decode old
stores, but the canonical-event constructor and append accept only live events.
Fork history omits retired rows because no projector reads them, so the fork's
read model is unchanged. The historical provider-runtime `tool.input_updated`
type and its canonical translation are removed too: neither provider emits it,
and provider-runtime events are never stored.

What this gives up is a history of when things were read. Nothing consumes one.
If something ever needs it, `SessionAttention` is the single place to add it.

## Consequences

- Adding a session mutation means adding a `session.*` canonical event and a
  projector handler for it. That is more ceremony than calling the provider
  SDK, and it is the point: the ceremony is what keeps the read model honest.
- Mutations that upstream must learn about get an adapter branch. The compiler
  requires the mapping to be total over `SessionCommand`, so a new command
  cannot silently skip upstream.
- Creation is symmetric (amended 2026-12-16). Conduit chooses every session
  id, so `session.created` has no upstream sync to perform for any provider.
  Until 2026-12-16 OpenCode chose the id of an OpenCode-backed session, and
  creation called it first.
- Migration was incremental. Delete moved onto the seam first as a tracer
  bullet (conduit-test-48mo.6), rename and create followed
  (conduit-test-48mo.7), and the per-call-site allowlist collapsed into the
  single path rule once nothing was left on it (conduit-test-48mo.8).
- The delete cascade belongs to the schema, not the handler. Every foreign key
  into `sessions` and `turns` carries `ON DELETE CASCADE`, so the
  `session.deleted` handler is one `DELETE FROM sessions`. It used to resolve
  descendants with a recursive CTE and issue nine deletes per descendant,
  deepest-first, because `sessions.parent_id` had no `ON DELETE` rule: get the
  order wrong and the parent delete trips the foreign key, the projection
  runner swallows the failure, and the session stays in the sidebar. Ordering
  that must be correct in two projectors and an eviction path is ordering that
  will eventually be wrong in one of them (conduit-test-48mo.5, which also
  closed conduit-test-wxwn, where the eviction path iterated a flat session-id
  list and never resolved descendants at all).
- The two session projectors are one handler table. `sessions` is written by a
  sync projector and an Effect projector that implemented the same nine event
  types twice as parallel if-chains, kept in step by hand. Adding `session.deleted`
  meant editing four places, none of which the compiler checked. They now share
  one typed handler table. Each key determines its handler's event payload,
  and `handles` derives from those keys rather than a separately written union
  (conduit-test-48mo.4).
- The handlers return statements instead of executing them. A handler is
  `(event) => readonly SessionStatement[]`, a pure function; each runtime then
  runs the list its own way. Sharing the *execution* instead would have meant
  abstracting over `void` and `Effect<void>`, which TypeScript cannot express
  without higher-kinded types — the reason an earlier attempt at this stalled.
  Nothing effectful crosses the interface, so the problem does not arise, and
  the two projectors collapse to a three-line loop each. Every live canonical
  event must be handled by at least one projector or listed in `UNPROJECTED`
  with a reason.
  The compiler rejects missing or stale entries, and each projector body only
  receives events from its handled list.
- `events` deliberately has no foreign key to `sessions`, so no cascade can
  reach it. The event log outlives the read-model rows projected from it; that
  is what makes a rebuild possible, and it is why 0004 dropped that key.
- OpenCode's native create happens at a session's first turn (amended
  2026-12-16). The OpenCode adapter creates the native session under Conduit's
  id, in the session's folder and with its current title, through
  `OpenCodeSessionIds.createNative`, which records the binding in the same
  step. A launched session without a binding has no native session, so rename
  sync, abort, probe, fork and the view-started pollers skip OpenCode for it.
  This replaces `createOpenCodeSession`, which called `api.session.create` and
  applied `session.created` in one function because OpenCode chose the id.
  Pairing the native create with its record still matters, for the same
  reason: a native session Conduit never recorded is the shape of the bug that
  started this.
- Fork lineage is a canonical event too, and a separate one. `setForkEntry`
  wrote relay state and `fork-metadata.json` and nothing else, so
  `sessions.parent_id` stayed null for every fork — and the root-session query
  filters on exactly that column, so a fork surfaced in the sidebar as a
  top-level session (conduit-test-o5vp). The alternative the ticket raised,
  making the sidecar the acknowledged source of truth and dropping the columns,
  is not available: `getSession` and `client-init` read `parent_id` with no
  fallback. So lineage is `session.forked`, distinct from `session.created`
  because Conduit learns the two facts from different places — the forked
  session's existence off the provider event stream, its fork point from the
  fork call — and because a lineage-only payload is all `setForkEntry` has.
  The sidecar survives as a cache, and as the only home for the display-only
  fork-point timestamp, which has no column.
- `api.session.fork` moved into the seam for the same reason `api.session.create`
  is there: it is id-generating. It also had to. `session.forked` projects as an
  `UPDATE`, and nothing appended `session.created` for a forked session — the
  row appeared only if the provider event stream happened to mention it — so the
  lineage write would have found no row and reported success. `forkOpenCodeSession`
  applies `session.created` in the same function as the fork call, and the
  boundary rule now matches `fork` alongside `create|update|delete`; it did not,
  which is how this call site sat outside the seam unnoticed.
- Upstream sync is skipped entirely when no OpenCode API is wired. The seam
  takes `OpenCodeAPITag` as an optional service: a Claude-only relay has no
  session registry anywhere, and requiring the tag would put OpenCode in the
  type of every local session create.
