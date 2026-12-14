# ADR-0016: The commit seam is the only runtime sidebar writer

- Status: accepted
- Date: 2026-12-14
- Context: epic conduit-test-huf4.3

## Context

Callers used to stamp sidebar markers and publish session changes themselves.
Some changes were missed. Others woke readers twice or tagged an advance
"sidebar" when no sidebar row changed. Registration wrote outside the commit
permit. Attention overlays also moved recency, although their facts live in
memory and are added when rows are read.

## Decision

The commit seam in `src/lib/persistence/effect/commit-and-signal.ts` owns runtime
sidebar writes, advance contents and publication. Inside a `write` body,
callers use `stamp` for durable session content and `overlay` for a Sidebar
Overlay. Event commits go through `project`.

The seam's private content refresh and overlay writes live in
`sidebar-projection.ts`. Event projection and recovery replay use the
projection runner. The session-removal projector retains each descendant's
cleared sidebar row and project owner before deleting the session. These are
parts of the same persistence path. Schema migrations, the store-open
provenance stamp, the one-time lineage import and the per-project store import
remain offline exceptions: each writes before its rows can be read.

The seam refreshes stamped families and overlays rows at the write's highest
version. An overlay moves the row's version and leaves its content and recency
alone. A content refresh writes changed rows and takes their recency from the
root session's `updated_at`.

Advance tags follow what moved:

- "sidebar" only when a sidebar row moved.
- "sessions" when a session row was written by a projection, stamp or overlay,
  or an announced session was removed. A commit that wrote only messages,
  inputs, pages or approvals is not tagged "sessions".
- "approvals" when an announced session is removed.
- Nothing announced publishes nothing.

The seam owns one removal rule for every announced id. A session is removed
when its row is gone or its project is unregistered. Archiving clears its
sidebar row but does not remove the session. The seam publishes after COMMIT
and holds the commit permit through publication.

Registration, import and startup use unbound writes under that permit.
Registration supplies the new registered-project set. The seam uses it inside
the transaction and is the only writer of persistence's registered-project
copy. It stores that copy after COMMIT and before publication. A failed
transaction leaves the copy unchanged.

Only the session-activity bridge and account state publish
`DaemonSessionsChanged`. The bridge follows "sessions" and "sidebar" advances,
including dropped advances, and coalesces refreshes. It also follows
session-activity changes. This keeps search fresh when session changes leave
the sidebar unchanged. Account fields are decorated at read time, so account
state keeps its own publish.

[ADR-0004's amended scope](0004-session-mutations-are-canonical-events.md#scope-amended-2026-09-26)
and [ADR-0009](0009-one-daemon-wide-shell-feed.md) still hold.

## Consequences

- `test/unit/persistence/sidebar-commit-seam.guard.test.ts` pins sidebar-row
  writers, sidebar table names in runtime-built SQL, sidebar write callers,
  advance builders and `DaemonSessionsChanged` publishers. Positive controls
  require every owner and offline exception to keep matching.
- Registration cannot write sidebar rows outside the seam, so it cannot run
  outside the commit permit.
- Attention overlays and the startup announce no longer pull recency up.
  This is deliberate and matches Git's choice in g43i.4. A startup refresh
  that finds no changed content does not stamp rows.
- Overlay callers must change the in-memory fact first, then call `overlay`.
  A reader woken by the advance must see the new fact. The seam cannot check
  this ordering for callers.
- Recovery replay announces nothing itself. The seam's lost stamp announces
  the recovered ids on the next successful write.
- Once the store-open recovery has run, runtime callers recover only when the
  runner is not recovered, which is a no-op. The only remaining runtime replays
  hold the commit permit. One is the seam's, for events a raw write appended
  unprojected. The other is in the per-project store import at project add,
  which holds the permit from recovery to the end of the import because the
  import moves every projector cursor past the store's events.
