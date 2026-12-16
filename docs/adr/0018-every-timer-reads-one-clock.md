# ADR-0018: Every timer reads one clock

- Status: accepted
- Date: 2026-12-17
- Context: design bead conduit-test-819ve.10, epic conduit-test-819ve
  (architecture review 2026-12-09, candidate E)

## Context

Conduit stamps every time it stores (a tool row's start and end, a Run's
start, a snooze's wake, a goal's end) with the daemon host's wall clock. The
browser compares those stamps with its own `Date.now()`. A phone whose clock
is 30 seconds off shows a running tool card 30 seconds out, or clamps it to
0s. The browser's clock store (`src/lib/frontend/stores/clock.svelte.ts`) is
the shared one-second tick, but it has no correction for that difference. It
also caches `Date.now()` once a second, so a read just after the page clock
moves returns the old time (the acceptance race in the bead memory
`acceptance-page-clock-jump-races-tick`).

About a dozen browser reads still bypass the store. Some keep a timer of their
own: the background task list's `taskClock`, the cleared goal's `goalNow`, the
usage settings tab's 30-second interval, and the snooze wake timer in
`session.svelte.ts`. Others snapshot `Date.now()` once when they mount: the
session row, command, draft, sheet, snooze and context menu `now` props, the
snooze picker and sheet, turn economics, deep search and
`groupSessionsByAttention`.

On the server, a live tool row's start and its Outcome's end both take
`event.metadata.providerCreatedAt ?? event.createdAt`. No adapter sets
`providerCreatedAt` on a tool event (only OpenCode's `message.created` carries
it), so both are already the receive time. The fallback lets a future adapter
stamp one end with the provider's clock and the other with the daemon's.
Delisted, Lost and RunEnded stamp the triggering event's `createdAt`. A
snapshot tool part ends at its part end (`part.time.end`, else its start,
else the message's time). Claude, Codex and Cursor runners and managed
OpenCode run on the daemon's host, but an external OpenCode URL can name
another host, whose part times are on another clock. A snapshot that ends a
row a live `tool.started` began therefore mixes two clocks.

`tool.completed` also carries the provider's `duration`. The projector writes
it to `message_parts.duration` and a fork copies it, but nothing reads it: the
history adapter and the browser use end minus start. It is
a second answer to "how long" with no reader.

## Decision

1. **Browser timers.** The clock store owns the browser's only correction:
   an offset to the server's clock. It measures the offset on each control
   socket open with a unary RPC that returns the daemon's `Clock` time,
   halving the round trip. It keeps the offset at 0 if the daemon does not
   know the RPC. It measures again whenever the page becomes visible, because
   a phone's wall clock is corrected most often on wake, while the socket can
   stay open. `clock.now` returns `Date.now()` plus the offset, read fresh
   on every access. The one-second tick only tells readers to recompute, which
   also removes the acceptance race. Code that needs the time once, in an
   event handler or a default prop, calls the store's untracked `serverNow()`.
   Every read that compares with a stored time uses one of the two, and no
   component keeps an interval or `Date.now()` snapshot of its own. Reads that
   compare two browser times stay on `Date.now()` or `performance.now()`: socket
   staleness, the debug log, the Browser Tab's hint, animations and saved
   transcripts' `openedAt`.
2. **Server stamps.** Every tool row time is the daemon's clock. A live
   tool event stamps its own `createdAt` for the start and for an Outcome's
   end, and the `providerCreatedAt` fallback on tool events goes. Delisted,
   Lost and RunEnded keep the triggering event's `createdAt`. A snapshot that
   ends a row a live event started (`started_at` is set) ends it at the
   snapshot's own `createdAt`: when conduit learned of the end, as Delisted and
   Lost do. Only a row the snapshot itself creates (no `started_at`) takes its
   part times, start and end from the same part, because for history they are
   the only evidence. Each row's start and end are thus on one clock.
3. **Duration.** End minus start is the only answer to "how long". The tool
   row's `duration` column is deleted, and `tool.completed` stops carrying it.
   The Cursor runner keeps its own span, which it needs for a snapshot's part
   end. A turn's `duration` (`turn.completed`) is out of scope.

## Single owner

- The server's time: the daemon's `Clock`. The browser offset is a
  measurement of it, owned by the clock store only.
- A tool row's start: the message projector. Its end: the Tool Call End
  module. Both use the daemon's clock.
- How long a tool ran: nobody stores it. It is end (or the clock store's now)
  minus start, worked out when it is read.

## Rejected

- Reading the offset from the HTTP `Date` header. It has 1-second resolution
  and needs a request of its own.
- Inferring the offset from stored events' `createdAt`. Events lag by an
  unknown amount, so the estimate drifts late.
- Adding the server's time to `SubscribeServerStatus`. That stream sends one
  value per change. A time in it is stale on every later value, and it mixes
  a measurement into a snapshot of facts.
- Keeping the provider's time for live tool stamps. No adapter sends it on a
  tool event, and a stamp from it on only one end mixes clocks.
- Translating a snapshot's provider span onto a live-started row
  (`started_at + part.time.end - part.time.start`). It adds a third stamping
  rule and depends on both part times being present, where the receive time
  matches what Delisted and Lost already do.
- Keeping a snapshot's part end on a live-started row. An external OpenCode
  host's clock is not the daemon's.
- Anchoring the offset to `performance.now()` instead of measuring again. It
  ignores wall-clock corrections, but some platforms pause it during system
  sleep, so a phone would fall behind after every wake.
- Keeping `duration` as the end for a tool that never reports an end. Run end,
  Lost and Delisted already end every row. A stored span beside the end is a
  second owner.

## Consequences

- A running tool card, a background task's age and a snooze's wake are right
  on a browser whose clock is off.
- Acceptance scenarios that move the page clock see the new time on the next
  read, not on the next tick.
- Old events keep their `duration` field. The decoder ignores it.
