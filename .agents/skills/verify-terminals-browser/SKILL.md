---
name: verify-terminals-browser
description: Formally check that a Browser Tab request reaches only its session's own live Server. A TLA+ model of the tab proxy's check-then-connect path, plus a replay against the real proxy code. Use when changing public-proxy.ts (`inspect`, `relay`, `splice`, `route`), session-network-policy.ts (`sessionPolicy`, `decideConnection`), `liveServerOn`, `listenerOn`, or the Preview Gate's `admit`/connect path, or when asked whether a tab or the Preview Gate can reach a process that isn't the session's Server.
---

# Verify the Browser Tab Server gate

A Browser Tab may reach this session's live Servers on loopback and nothing else on the host. The tab's SOCKS proxy checks each request before relaying it: the Run Ledger must list the Server for the session, and the port's listener must still match its ServerKey (pid and startedAt). This skill checks the order of that check and the upstream connect against everything else that can happen to the port in between.

Two checks, both run by `check.sh` (see "Run"):

1. **The model** (`ServerGate.tla`). TLC explores every interleaving of the proxy's steps with the outside world: the Server stops or listens again, another process takes the port, the port watcher drops or records the Server.
2. **The replay** (`replay-server-gate.ts`). The real `publicProxy` and `sessionPolicy`, with curl as the browser and two real listeners on one port, replays the model's steps in the model's order.

The skill's title says terminals, but it covers no PTY code yet. See "Not covered".

## Rules

| Rule | Plain sentence | Harm if broken |
|---|---|---|
| `OwnCheckBeforeRelay` | A request goes upstream only after its own check saw this session's Server listed and holding the port. | A page reaches whatever now holds a port the session's Server once held, or a port it never held. |
| `OnlyServerReceives` | A request's bytes reach only this session's Server. | A page, which may be hostile content an agent opened, gets another process's responses and sends it the tab's cookies for that origin. Session isolation fails. |

## Baseline at the sync commit

- `OwnCheckBeforeRelay` and `TypeOK` hold.
- **`OnlyServerReceives` breaks. This is a known finding, not a regression.** The shortest path, in code terms:
  1. The tab connects. `sessionPolicy`'s `policy` reads the ledger and the listener (`liveServerOn`), and `decideConnection` answers Connect. `inspect` replies SOCKS success.
  2. The page sends a request. The `requests` check reads the ledger: the Server is listed.
  3. `listenerOn(port)` takes its snapshot: the Server holds the port. The check passes.
  4. The Server stops listening.
  5. Another process binds the same port.
  6. `relay` (or `splice` for an upgrade) connects to `target.host:port`. The kernel hands the connection to the other process, and the request goes to it.

  The check and the connect are two steps, and nothing reads who accepted the connection. The Preview Gate has the same order: `admit` calls `liveServerOn`, then `request(...)` or `connect(...)` opens a fresh connection (`preview-gate-layer.ts`). The window is the listener scan's tail (`identify` after `listening()`) plus the connect (libproc on macOS, /proc on Linux, longest on the ps and lsof fallback; not measured). Reaching it needs another process to bind that exact port inside the window. That happens when two dev servers share a default port and one restarts.
  - Replayed against the real code: **yes**. The replay's `window` and `upgrade` scenarios deliver `/a` and the WebSocket upgrade to the other process. The replay forces the window open with a hook, so it shows that the order is unsafe. It does not show how often the window opens in practice. The Preview Gate path is not replayed.
  - Rechecked at `64731b8cc` with the real `listenerOn` (a scratch script, not kept): a child process listens, `listenerOn(port)` returns its pid, it exits, a second child binds the port, and the next connect reaches the second child. Nothing after the snapshot reads who accepted.
  - `ServerGateFixed.cfg` sets `PeerCheck = TRUE`, a sketch of a fix: once the upstream connection opens, read the peer pid of that socket, which cannot change while it is open, and destroy it without writing when it isn't the vouched ServerKey. All rules hold there. The sketch is not implemented.

## Does my change touch this?

Yes if the diff touches any symbol in the coverage record below, or changes:
- when `allowed` / the `requests` check runs relative to `relay` or `splice`, or what it compares (`still?.host === address`);
- what `liveServerOn` matches (ledger entry, `pid`, `startedAt`) or when it reads the ledger relative to `listenerOn`;
- whether the process table's `listening()` or `identify` start caching, or `listenerOn` stops treating an unreadable listener as a failed scan;
- whether the SOCKS answer waits for the policy, or whether `requests` is set on every Connect;
- the Preview Gate's `admit` or its `request`/`connect` calls.

Header rules in `decideRequest` (Sec-Fetch, Origin, Referer), DNS pinning and the public rules are not in the model. A change there does not need this skill.

## Run

One command, from a checkout with dependencies installed (`pnpm install`). It runs both checks, then lists the covered files that changed since the sync commit:

```bash
pnpm verify:formal verify-terminals-browser
```

`bash .agents/skills/verify-terminals-browser/check.sh` runs the checks alone. TLC 1.7.4 comes from `scripts/tlc.sh`, which says how to install it when it is missing. The whole run takes about 5 seconds.

`check.sh` prints one `ok` or `MISMATCH` line per row and compares each against the baseline above:
- `ServerGate.cfg` (two requests on one keep-alive connection, about 2,000 states): `OwnCheckBeforeRelay` holds; `OnlyServerReceives` breaks with a 9-step shortest path.
- Teeth: the same config with `ReqDecides` always connecting (`check.sh` edits a scratch copy of the model) breaks `OwnCheckBeforeRelay` in 7 steps. If the edit stops applying after a change to `ReqDecides`, the row reports an error; update the edit in `check.sh`.
- `ServerGateFixed.cfg` (the fix sketch, `PeerCheck = TRUE`): both rules hold.
- The replay: `OwnCheckBeforeRelay` holds in the real code and the `OnlyServerReceives` finding reproduces.

Exit codes:
- 0: every row matched the baseline.
- 1: a guard or teeth row broke. Either the real code lost its recheck or the model changed. See "Real bug or modeling error".
- 2: a known finding no longer reproduces. If a fix landed, update this skill (see "Update").
- 3: TLC or the replay errored or is missing, or the replay's output changed.

Read every TLC result, and draw the chart, with the pstack `/statechart` skill. `ServerGateChart.cfg` (one request, 192 states) with the view `view.mjs` is for drawing only; `check.sh` does not run it. A different shortest path for `OnlyServerReceives` shows up as a `MISMATCH` and means the model or the code changed.

## Real bug or modeling error

The model and the replay describe the same steps. When they disagree, one of them is wrong:
- The model breaks a rule and the replay passes. Replay the model's path step by step. Move the port with the replay's `Move` hook at the step where the model's environment acts. If the real code still behaves, the model is wrong: an action is not atomic in the code, or a guard is missing. Fix the model.
- The replay fails and the model passes. The model no longer matches the code. Update the action that stands for the changed code, then rerun.
- Both fail. A real bug. Report the model's numbered path in code terms, as in the baseline section above.

## Update when the change is intended

1. Edit the action that stands for the changed code. Each action's comment names its code. Keep one model step per code step that other processes can interleave with: a ledger read, a listener snapshot, a JS decision, a kernel connect.
2. Never weaken `OwnCheckBeforeRelay` or `OnlyServerReceives` to make a run pass. If a fix closes the finding, set the baseline to all rules holding, move the fix out of `PeerCheck` into the plain actions, change the replay's exit codes so the fixed behaviour is exit 0, and update the rows in `check.sh` to match.
3. Rerun `check.sh`. Redraw the chart with `/statechart` if the states changed.
4. Move the sync commit in the coverage record forward only after you have confirmed that the model and the replay describe the code at the new commit.

## Coverage record

Sync commit: `64731b8cc` (both checks run and confirmed against this commit). Changes read since `943eeaa8d` (`169c4378c`, `d02f03efb`) left the modeled path as it was:
- `d02f03efb`: `listenerOn` no longer runs lsof or reads /proc itself. It reads the host process table (`src/lib/provider/runner/process-table.ts`): `listening()`, a fresh read of this user's listening sockets with no cache, then `identify` of the pids on the port for their start times, and it picks the earliest-started. A listener `identify` cannot read fails the scan with `ProcessTableError`, and a pid gone by then drops out; `liveServerOn` maps both to no listener, a refusal. The two reads, and `listening()` reading one process at a time, still give a result that matches the port's holder at one instant (barring PID reuse, not covered), so `ConnScans`/`ReqScans` stay one step. `sessionPolicy`, `liveServerOn` and the Preview Gate only lost their `Subprocess` wiring; `admit` is still before `request(...)`/`connect(...)`.
- `169c4378c`: the port watcher's scan loop starts from `watch` once the daemon serves instead of at layer build. `LedgerForgets`/`LedgerRecords` are free environment steps, so when the loop starts changes nothing modeled.

Proven on a scratch break, rerun at the sync commit: making `requests` skip the `still?.host === address` recheck makes the replay exit 1 (in `recheck`, `/b` reaches the other process). The same break in the model (`ReqDecides` always goes to `connecting`) breaks `OwnCheckBeforeRelay` in 7 steps; `check.sh` reruns that break as its teeth row. After the revert the replay exits 0 again.

Covered files: `src/lib/domain/daemon/Services/public-proxy.ts`, `src/lib/domain/daemon/Services/session-network-policy.ts`, `src/lib/domain/daemon/Services/session-activity.ts`, `src/lib/domain/persistence/Services/port-watcher.ts`, `src/lib/domain/daemon/Layers/preview-gate-layer.ts`, `src/lib/provider/runner/process-table.ts` (`listening`, `identify`).

| Model element | Code |
|---|---|
| `ConnReadsLedger`, `ReqReadsLedger` | `liveServerOn` (`src/lib/domain/daemon/Services/session-activity.ts`): `activity.background.serversOf(...).find(...)` |
| `ConnScans`, `ReqScans` | `liveServerOn` → `listenerOn` (`src/lib/domain/persistence/Services/port-watcher.ts`): `HostProcessTable`'s `listening()` then `identify`, one listener snapshot; a failed scan or an unreadable listener reads as no listener |
| `ConnDecides` | `sessionPolicy`'s `policy` + `decideConnection` (`src/lib/domain/daemon/Services/session-network-policy.ts`); `route` and `handle` → `inspect` replying SOCKS success (`src/lib/domain/daemon/Services/public-proxy.ts`) |
| `ReqDecides` | `sessionPolicy`'s `requests` (`still?.host === address`, then `decideRequest`, for navigations only); `inspect`'s `allowed` → `relay` / `splice` or 403 |
| `ReqConnects` | `relay` (`httpRequest`/`httpsRequest`, `agent: false`) and `splice` (`connect`/`tlsConnect`) in `public-proxy.ts`; the Preview Gate's `request(...)` and `connect(...)` after `admit` (`src/lib/domain/daemon/Layers/preview-gate-layer.ts`) |
| `ReqChecksPeer` | No code. The fix sketch, `PeerCheck = TRUE` only |
| `ServerStops`, `ServerListensAgain`, `OtherTakesPort`, `OtherStops` | The OS: listeners outside conduit |
| `LedgerForgets`, `LedgerRecords` | Port watcher scans updating the Run Ledger's servers (`port-watcher.ts`) |

Replay covers `publicProxy` and `sessionPolicy` with the real code. It stands in for `liveServerOn` with a truthful read of who listens, because both listeners share one pid in the replay. `liveServerOn`'s pid/startedAt match is tested in `test/unit/daemon/session-activity.test.ts` and `test/integration/daemon/session-network-policy.test.ts`.

## Not covered

- The PTY host, `PtyHostClient`, `LocalPtyService`, the terminal service and the frontend terminal store. No check here covers terminals.
- The Browser Tabs registry, lock and Driver epochs, the tab stream viewer socket, the Page Browser and its install.
- `decideRequest`'s header rules, `servedBySession`, the public address rules, DNS pinning, TLS interception and certificates.
- PID reuse, and the accuracy of `listenerOn`'s scan (the process table's libproc, /proc and ps/lsof adapters; their own tests in `test/fixture/` cover that).
- How likely the window is. The model shows the order is unsafe. It does not show how often the window opens.
- Bounds: one connection, up to two requests, one other process, one port. Several connections at once are not explored.
