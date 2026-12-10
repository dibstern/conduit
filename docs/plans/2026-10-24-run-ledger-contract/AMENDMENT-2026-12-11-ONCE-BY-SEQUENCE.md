# Amendment 2026-12-11: each observation reaches decide once (once by sequence)

**Status: accepted by the user on 2026-12-11.** Bead `conduit-test-hj31s`. Once accepted, this
file wins over CONTRACT.md 3.4 (the repeat clause for unsolicited and main observations, D60),
3.12 (Stored shape, the `seen` kind) and 11.2 LI12. Everything else in CONTRACT.md and the earlier amendments
stands.

User-visible behaviour:

- The daemon no longer pins a core on a long session, and startup stops blocking for minutes.
- Nothing else changes. No observation the ledger acted on before is decided differently.

## Why

`decide` remembered every unsolicited and main observation it had read, in the `seen` set, so it
could answer a repeat with no events. The set was never pruned, and 3.12 stores it as one record
per member.

- `loadLedger` reads all of a session's records, and the arm loads the ledger for every stored
  event. So each event cost O(records), and a session's life cost O(n²).
- The Claude runner emits `evidence.tasks_snapshot` about every 1.5s while subagent tasks run. On
  the live store, 936k of the ledger's records were `seen`. One session held 303k records, 302k of
  them snapshot keys.
- The event loop blocked for seconds at a time. `GetStatus` missed `pnpm dev`'s 2s probe, so
  `dev:all` reported ready only after about 12 minutes.

The set guarded against nothing that can happen:

- The arm is the only source of `observe`, and it decides each stored event at most once (LI11): it
  skips an event at or below the session's `event_sequence`, which `commitLedger` writes in the
  same transaction as the records.
- Each unsolicited or main observation comes from exactly one stored event. A second arrival of the
  same observation would need a second stored event, which LI11 never feeds twice.

## The rule

**Each unsolicited and main observation reaches `decide` once, so `decide` keeps no record of the
ones it has read.**

1. `decide` reads an unsolicited or main observation on its merits every time. It does not test it
   for a repeat.
2. The ledger keeps no `seen` record kind. The guard test's schema snapshot loses it.
3. Answers and settlements are unchanged: a repeated answer is still recognised by its transmission
   or claim (3.4, 4.4), because a runner may resend one.
4. An event id reused on another label (D8) is still a different observation. Nothing changes
   there, since only same-label repeats were ever dropped.

## Options considered

| | Change | Verdict |
|---|---|---|
| **A. Drop `seen`** | decide keeps no identity set; a migration deletes the stored members | **chosen**: the set guarded nothing that LI11 does not already prevent |
| B. Keep `seen` in memory only | not stored; rebuilt empty on each load | rejected: `copyBook` still copies it per decision, and its dedupe silently stops after any reload, so it is A with extra cost |
| C. Bound or prune `seen` | keep a window per label | rejected: needs a rule for when a key may go, to guard a repeat that cannot arrive |
| D. Cache the loaded ledger | keep the per-event reload but skip the read | rejected: DECIDED removed the ledger's caches on purpose; the set still grows without bound |

## Changing the stored shape

Migration `0104_run_ledger_drop_seen` follows DECIDED's rule for a shape change: it rewrites the
records and the log together. It deletes every `seen` record and removes every `seen` change from
each `run_ledger_entries` row's `changes_json`, keeping the row and its other changes. An entry
that held only `seen` changes keeps its place in the log with no changes.

This writes ledger records outside `commitLedger`, which LI12 forbids. DECIDED requires the
rewrite and `commitLedger` only appends, so LI12 now names a shape-change migration as the one
other writer. Its guard allows `migrations.ts` alongside the store.

The first start after the release runs it once. On the developer's 3 GB store it took about 10s.

## Contract text this replaces (on acceptance)

- 3.4: "an unsolicited observation's identity is its (label, event id) pair; a repeat of the same
  pair is Accepted with no events" and main's "a repeat Accepted with no events (D60)" become
  "each reaches decide once (LI11), so decide does not test it for a repeat (D63)".
- 3.12 Stored shape: `seen` leaves the list of set members.
- 11.2 LI12: "except `commitLedger`" gains "and a migration that changes the stored shape".
- Appendix A gains A.23 for this decision.
