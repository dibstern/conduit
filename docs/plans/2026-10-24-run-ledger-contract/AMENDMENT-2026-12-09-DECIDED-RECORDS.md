# Amendment 2026-12-09: the ledger stores what it decided, not what it was told (decided records)

**Status: accepted by the user on 2026-12-09.** Bead `conduit-test-4dgrf`. Anchors are main
`b131da1a`. Once accepted, this file wins over CONTRACT.md 3.1 (`evolve`), 3.2 (`LedgerEvent is one
entry and evolve is record`), 3.12 (Load, LI4 paragraph), 11.2 LI4 and the 2 rows named in
"Ownership" below. Everything else in CONTRACT.md and the earlier amendments stands.

User-visible behaviour:

- A session never changes state after a restart or a release. What the sidebar showed before the
  restart is what it shows after it.
- `ses_003b6997…` and `ses_3a5cead4…` stop showing as Running: their steers are joined into the
  turns that ran them, as main already records.
- Boot no longer replays ledger history, so it cannot freeze on a long or stale log (`cc3tu`).
- Nothing else changes. Every rule the ledger applies today applies the same way to new events.

## Why

The Run Ledger stores **commands** and rebuilds its state by running today's rules over them.

- `run_ledger_entries` holds `{kind: "fact", command, now, policy, ids}` for each input the
  decider accepted, plus three decisions (`end`, `unlaunch`, `release`). `loadLedger` calls
  `replay`, which re-runs `apply` (observe, control, settle: the whole rule set) over the commands.
- A command the rules of the day ignored is never stored. When a later rule makes that command
  matter, the rebuilt state lacks it, and the live state and the reloaded state disagree.
- That is `conduit-test-4dgrf`. Steers in those two sessions were folded live under the rules
  before `3e7e51d2`, which ignored their host's `run.started`. After `3e7e51d2` the join happens at
  that `run.started`, which was never stored, so the reload keeps the steer's Run open for ever.
  Replaying the stored log with the missing fact inserted ends both Runs (diagnosis on the bead).
- The same mechanism caused `cc3tu` (boot froze replaying an entry the decider no longer records)
  and forced two replay performance passes (`08d9c6c3`, `f20de22c`). Three in-memory caches
  (`cache`, `folds`, the `warmed` fill) exist only to avoid replaying, and they hid the drift
  until a restart dropped them.
- This module is the hottest in the repo: 106 commits touched the decider and its arm since
  2026-11-01. Each rule change is a chance to reinterpret every stored log. LI4 ("replaying entries
  through `evolve` gives the live state") holds only while the rules stand still.

Main's own event store does not have this problem: its events are decided facts
(`session.created`, `message.created`) and its projectors copy them into tables (ADR 0004). The
ledger is the one place that stores inputs and re-decides.

## The rule

**Ledger state changes only by a decision, and the stored log holds each decision's outcome.**

1. `decide` holds every rule. It returns the records the decision changed.
2. `evolve` holds no rule. It writes those records into the state, by key.
3. A main event is decided at most once. Nothing re-decides a stored decision: not boot, not a
   projection catch-up, not a release.
4. Views (`viewLedger`) are pure reads of the state and may change with the code. A view change
   alters what a reader sees, never the state.
5. A wrong decision already stored is fixed by a new decision (a correction), never by editing or
   re-running the log.

## Options considered

Each fixes 4dgrf. They differ in what is stored and how much code moves.

| | Stored | `evolve` | Cost | Verdict |
|---|---|---|---|---|
| A. Domain events | `RunJoined`, `SendIssued`, ... one type per kind of change | one function per type; each frozen for ever | rewrite all 3,662 decider lines as event plus evolve pairs | rejected |
| **B. Decided records** | each decision's changed records, keyed | one generic upsert, about 20 lines | decide wraps today's rules and diffs; storage moves | **chosen** |
| C. State only | the current records, no log | none | smallest | runner-up |
| D. Keep commands, add rule versions or refold | commands | today's | small now, recurring | rejected by the user |
| E. Decisions as main events | `ledger.*` rows in `events` | a main projector | the arm cannot append main events inside `project` (nested commit), and main's catch-up would re-run the arm | rejected |

**Why B over A.** A's `evolve` is real code per event type. Rules creep into it, and each type must
be frozen for ever, so A rebuilds the drift it removes one level down. A also rewrites every rule.
B's `evolve` cannot hold a rule because it only writes records, and today's rules stay where they
are. B's cost is that the stored records follow the Book's data shape (see "Changing the stored
shape").

**Why B over C.** C is simpler, but it keeps no history. This diagnosis needed the history, and
without a log there is nothing to check the state against. If the log ever grows too large, it can
be pruned and B becomes C with no other change.

**Competitors.** None stores commands.

- t3code is B: `run.updated` carries the whole `OrchestrationV2Run`, and the projection rows are
  upserted in the same transaction (`EventSink.ts:463-476`, `ProjectionStore.ts:2955-3000`). It
  never replays in production, prunes events after about a day, fixes bad data with repair
  migrations (046 and others), and checks rebuild equivalence with a `ProjectionReplay` test
  oracle.
- opencode stores decided events typed `${type}.${version}` and projects them inline. Its busy
  state lives in memory, and a shape change wipes data.
- paseo is C: one JSON record per agent, read-time compatibility folds, and a startup sweep that
  moves running records to closed.

## Ownership

Every piece of ledger state has one owner and one writer.

| State | Owner | Writer | Readers |
|---|---|---|---|
| Ledger decisions (history) | Run Ledger: `run_ledger_entries`, new shape | the store's `commit`, called only by the arm and by correction migrations | parity check, diagnosis |
| Current ledger state | the same log; `run_ledger_records` is its projection | `commit`, in the same transaction, from the same changes | the store's `load` |
| Per-session index row (`state`, `alarm_at`, `active_run_id`, last decided event) | projection of `viewLedger(state)` | `commit` | scheduler, sweeps, `active_run_id` readers |
| The inputs (what happened) | main's `events` | main's writers | the arm, by `sequence < event.sequence` only |
| A steer's host Run | main's `provider_runs.joined_into` | main's `run.started` arm | the conversion's join correction (read once) |
| Confirm gate for `end_session` | Run Ledger (the gate record) | `decide` | the arm's `held` mirror; no longer read back as input |
| The outbox and its status | main (3.12) | 3.12's writers | the reactor |
| Hand-over to the tasks reader (`handedOver`) | the arm, in memory, per process | the arm | none |

Removed, so they own nothing: the arm's `cache` map, `loadLedger`'s `folds` WeakMap, the `warmed`
cache fill, the entry `stamp`, `replay`, and the `now`, `policy` and `ids` a fact carried for
replay.

The provider stays only on `run_ledger_sessions`. Records never repeat it or the session id.

## The module

### Interface

The Run Ledger keeps its seam (3.1) and gains a store. Callers and tests cross only these:

```ts
// run-ledger-decider.ts: unchanged signatures.
initialSessionLedgerState(sessionId, provider): SessionLedgerState
decide(state, command, ctx): Decision<LedgerEvent>   // Accepted.events has 0 or 1 event
evolve(state, event): SessionLedgerState              // writes records; holds no rule
viewLedger(state): LedgerView

// run-ledger-store.ts: the only module that reads or writes run_ledger_* tables.
load(sessionId): Effect<Ledger | undefined, SqlError, SqlClient>
commit(ledger, decision, cause): Effect<Ledger, SqlError, SqlClient>  // inside the caller's transaction
loadView(sessionId): Effect<LedgerView | undefined, SqlError, SqlClient>
```

Interface facts a caller must know:

- `LedgerEvent` and `SessionLedgerState` stay opaque. Only the decider and the store see records.
- `commit` must run inside the transaction of the main write whose event it decides (D58). It
  appends one log row, applies the same changes to `run_ledger_records`, and rewrites the index row
  when its value changes. A rollback discards all three.
- `cause` is `{ event: sequence }` for a main event or `{ correction: reason }`. It is stored for
  people and the parity check and is never read by `evolve`.
- `load` is O(records of one session) and replays nothing.

### What hides behind it

- **decide.** Copy the Book, run today's rules on the copy (`apply`, then `reconcile` to a
  fixpoint, exactly as now), and diff the copy against the original by record. The event is the
  list of changed records. The internal steps (`fact`, `end`, `unlaunch`, `release`) stay internal;
  `ended` and `effects` are returned as today. The diff is O(state), the same order as the copy
  `record` already makes.
- **evolve.** For each change: set the record at its key, or delete it. Rebuild the derived
  lookups (`tokens`) from the records it touched.
- **The store.** Encoding, the record Schema, Book assembly from rows, the three tables.

### Deletion test

- Delete the store and its SQL, decoding and Book assembly spread over the arm, the readers that
  call `loadLedgerView` today, the parity check and the migrations. It earns its keep.
- Delete `evolve` and nothing is lost but the generic upsert, which is the point: it is too small to
  hide a rule.
- Delete `replay`, `folds`, `cache` and `warmed` and nothing reappears elsewhere. They existed only
  because loading re-ran the rules.

### Seam and tests

- SQLite is local-substitutable (DEEPENING category 2). The store has no port and no in-memory
  adapter: one adapter would be a hypothetical seam. Tests use in-memory SQLite.
- The decider's property traces (11.2) cross the same four functions and survive unchanged.
- The store is tested at its interface: decide, commit, load gives the same view; a rolled-back
  commit leaves nothing; a correction appends and never edits.
- Tests that reach into `replay` or the caches are deleted with them.

## Stored shape

- **Records.** The persisted state is the 3.3 stored state, split into keyed records:
  `session` (the scalars: entry and seq counters, `freshSince`, `coveredBefore`, `current`, `stop`,
  `confirm`, `snapshotEntry`, `retireConfirmed`, `lastNotified`), and one kind per collection:
  `run` (by runId), `input`, `send` (by issue index), `mainRun`, `seen`, `runner`, `retirement`,
  `interaction`, `wake`, `nativeCommand`, `lostWork`, `lostDecided`, `server` (by port). A
  collection whose order matters carries its ordinal, because `runs` loses members on a join.
- **The Schema.** One Effect Schema per record kind is the persisted shape. The Book's types derive
  from it. The store decodes every row with it and rejects an unknown row (3.12).
- **Change.** `{ kind, key, value }`, where `value: null` deletes.
- **Log row.** `run_ledger_entries(session_id, entry_seq, event_sequence, cause_json, changes_json)`,
  one row per decision. `entry_seq` stays the per-session counter the scheduler reads. `stamp` is
  dropped.
- **Records table.** `run_ledger_records(session_id, kind, key, value_json)`, primary key
  `(session_id, kind, key)`. Each log row's changes are its upserts and deletes.
- **Index row.** `run_ledger_sessions` gains `event_sequence`, the last main event decided, which
  replaces reading it from the last entry.

## Loading and caches

- The arm loads the session's records on each event it handles. No fold, no cache.
- The startup hand-over of Open sessions (8.1) stays. It loads each Open session and hands its view
  to the tasks reader. It fills nothing.
- **The one cache this design allows, only if measurement asks for it:** parsed records per
  session, checked against a counter bumped in the same transaction. It holds stored rows, never a
  fold, so it cannot disagree with a reload under new rules. Land it only with a benchmark showing
  load cost matters (3.12 already says this for checkpoints).

## Invariants and the parity check

- **LI4 (restated).** Applying a session's log through `evolve` from the initial state gives its
  `run_ledger_records`, and `viewLedger` of those records gives its index row. This holds by
  construction rather than by luck, so a failure means a store bug.
- **LI9 (new).** Each main event is decided at most once: the arm skips an event at or below the
  session's `event_sequence`.
- **LI10 (new).** No code path writes ledger records except `commit`.
- **The check.** `scripts/verify-replay-parity.ts` gains a ledger pass that asserts LI4 for every
  session and reports each mismatch with its session and record. The ledger's integration tests
  assert LI4 after every scenario.

## Changing the stored shape

- A rule change touches `decide` only. Nothing stored moves.
- An additive record field is optional in the Schema, with its default at decode.
- Any other shape change ships a migration that rewrites log rows and records together, in one
  transaction, so storage only ever holds the current shape. There is no read-time upcaster chain.
- A guard test snapshots the encoded record Schema. Changing it fails the test until the same
  change adds a migration or marks the field optional.
- A change to how `viewLedger` derives the index row ships a migration that recomputes the index
  rows from records. That recomputes a projection; it decides nothing. The parity check catches a
  forgotten one.

## Corrections

A rule bug that stored wrong decisions is fixed by a correction: a migration computes the right
records and calls `commit` with `cause: { correction: "<bead>: <reason>" }`. The log then shows
both what was decided and when and why it was corrected. Nothing edits or deletes a log row, and
nothing re-runs today's rules over the log to "heal" it.

## Conversion

One startup migration converts every session.

1. Rename the old `run_ledger_entries` to `run_ledger_commands_legacy`. Nothing reads it except
   steps 2 and 3. A follow-up drops it once the new log has run clean.
2. **Genesis.** Fold each session's legacy commands with today's rules (the current `replay`, kept
   inside the migration's module until the legacy table is dropped) and `commit` the records with
   `cause: { correction: "conversion" }`. This is the state every session already shows after a
   restart, so conversion changes nothing a user sees.
3. **Join correction.** For each session with a Run that is not Ended while main's
   `provider_runs.status = 'joined'` names a `joined_into` host, refold its legacy commands with the
   host's `run.started` inserted at that event's position (the step the old rules dropped), and
   `commit` the records that differ with
   `cause: { correction: "conduit-test-4dgrf: steer join dropped before 3e7e51d2" }`. Main owns the
   join (section 2), so this reads the one owner's answer. It finds no session IDs by hand. On the
   live store it should touch exactly the two sessions on the bead; the migration logs every
   session it corrects.
4. The daemon-store import (`daemon-store-import.ts`) copies `run_ledger_commands_legacy` and
   `run_ledger_records`, and an imported old-shape store runs this conversion.

## Dismiss reads the gate, not the outbox

`commandFor` maps `input.cancelled` and `escalation.dismissed` to `dismiss_escalation` only if the
outbox row is `held` right now (`run-ledger-arm.ts` 570-584). That reads another owner's current
state, not the event, so the same event could fold differently at another time.

- `commandFor` maps both events to `dismiss_escalation` always.
- `decide` returns Accepted with no events (not Rejected) when the gate holds no `end_session` step
  for that command.

The gate is the owner. The outbox's `held` status mirrors it for the reactor and is no longer read
back. Every other read in `commandFor` is of main's events bounded by `sequence < event.sequence`,
which is fixed history.

## Tradeoffs

- **Storage follows the Book's shape.** A Book refactor that changes a record needs a migration.
  Rule churn, the common case, needs none.
- **Fixes do not apply to the past by themselves.** A rule fix changes new decisions only.
  Repairing old ones takes a correction migration. That is the price of history that never
  changes under you, and it is the trade t3code makes.
- **The log stores whole records.** A send re-stored on every change costs more bytes than a
  command did. The log can be pruned later without changing the design.
- **Load reads O(records)** on every event. Today a warm cache makes that free and a cold one costs
  a full replay. Measure before adding the one allowed cache.
- **The conversion trusts today's rules once,** for steps 2 and 3. That is what every session
  already shows after a restart, so nothing a user sees regresses.

## Out of scope (follow-up beads)

- Drop `run_ledger_commands_legacy` and the legacy fold once the new log has run clean.
- `ses_f99839f97cfb…`: Open, `anythingMayAct` true, no active Run. A separate anomaly.
- The arm writes outbox status (`held`, `pending`, `cancelled` for `end_session`, arm 1222-1243),
  but 3.12 does not list it among the outbox's writers. Either list it or move the hold into the
  reactor's claim.

## Contract text this replaces (on acceptance)

- 3.1: `evolve` writes a decision's records and holds no rule; `Accepted.events` has at most one
  event.
- 3.2: "`LedgerEvent` is one entry and `evolve` is `record`" becomes "`LedgerEvent` is one
  decision's changed records; `record` and `reconcile` run only inside `decide`".
- 3.12 Load: replaced by "Loading and caches" above. The LI4 paragraph is replaced by the restated
  LI4, LI9 and LI10.
- Section 2: replace the row "Per-session ledger row" and add the rows for the log and the records
  table from "Ownership" above.
- Appendix A gains A.22 for this decision.
