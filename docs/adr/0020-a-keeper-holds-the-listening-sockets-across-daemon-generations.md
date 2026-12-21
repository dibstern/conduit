# ADR-0020: A Keeper holds the listening sockets across daemon generations

- Status: accepted
- Date: 2026-12-21
- Context: epic conduit-test-sxfe9
- Narrows: ADR-0012

## Context

A restart takes about 4.5s from the trigger until everything is back: the
browser has reconnected, the session list and open session have rendered,
and surviving runners are streaming again. For about 2.35s of that, nothing
is listening while the new daemon loads its code and boots. Browsers then
wait for their next backoff retry. Making the boot faster gets about 50%.
Getting to about 1s means the old daemon has to keep serving while the new
one warms up, which needs one process that owns the listening sockets
across daemon generations.

ADR-0012 decided that "No new supervisor process is added" and rejected
two kinds of supervisor. One owned the runtimes and proxied their traffic,
and so added a streaming hop and an upgrade problem of its own. The other
owned the store, and so became the application core.

None of the competitors keeps an old server serving through a restart. In
the survey for conduit-test-sxfe9, they listen first, defer work, and
retry quickly.

## Decision

**`conduit serve` runs a Keeper**: a tiny, Effect-free, long-lived parent
of the daemon.

**The Keeper is the only acceptor** on the server's fixed endpoints: the
main port (with TLS on, the plain-HTTP redirect shares it), the onboarding
port and the CLI socket. It hands each accepted connection, unread, to the
serving daemon generation, and it holds connections while no generation is
serving. Daemons under a Keeper never listen on these. Their short-lived
loopback listeners (the public proxy, the preview gate) stay in the daemon.

**The Keeper never reads request bytes**, never carries agent output or
terminal bytes, and never opens the store.

**The server stays the only SQLite writer.** The existing server lease
stays the only authority on store access.

**ADR-0012's "No new supervisor process is added" now reads: "No
supervisor owns the runtimes, proxies their traffic, or owns the store."**
Both of its rejected options stay rejected.

ADR-0012's reasons, checked against the Keeper:

- **A streaming hop: does not apply.** Each connection crosses from the
  Keeper to the daemon once. After that, its bytes flow directly.
- **Owning the store: does not apply.** The Keeper never touches it.
- **Its own upgrade problem: applies.** Changing the Keeper's code needs
  a cold restart. The daemon steps down with runners kept, the Keeper exits
  75, and HTTP connections are refused for about 2–3s while it restarts.
  This cost is limited by keeping the Keeper small and rarely changed, and
  by keeping Daemon Settings out of it.

**Exit codes and service units are unchanged:**

- 0 is a full stop, and the server stays stopped.
- 75 is a signal or a Keeper update, and the server is restarted.
- 1 is a failed start.

systemd still needs `KillMode=process`.

Rejected:

- **Sending the listening socket from the old daemon to the new one.**
  Both processes then accept from the shared listener until the old one
  closes it, so a connection can land on a daemon that is stepping down.
- **Listening first in the new daemon (t3code, paseo).** Code loading and
  boot stay on the user's clock, and that gets only about 50%.
- **A Keeper that reads `daemon.json` so it can bind HTTP at its own
  start.** It would tie the rarely changed Keeper to a file format that
  changes often.
- **A warm/cold policy or a schema token deciding whether a replace
  overlaps.** Takeover happens only after the old generation exits, and
  the server lease excludes concurrent owners, so every replace can run
  the same sequence.
- **A Keeper that queues requests until ready (t3code).** That would give
  pending requests two owners. Holding unread connections leaves the
  daemon as the only reader.

## Consequences

- A replace costs only step-down plus takeover. The target is under 1s.
- A new build that fails warm-up leaves the old generation serving.
- When the Keeper itself starts, at login or after a Keeper update, HTTP
  connections are still refused for about 2–3s. The CLI socket is held
  from the start, because its path comes from the config directory.
- dev.mjs's own crash-restart goes away. Restarts go through
  `RestartWithConfig`, and the Keeper restarts crashed generations with
  backoff.
- In-process tests keep listening directly, through a self-listen adapter
  that stands in for the Keeper.
- The build record holds the Keeper's pid and is the only record of the
  server's pid. daemon.json drops `pid`, and `conduit service uninstall`
  reads the build record.
