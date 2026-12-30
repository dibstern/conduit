/**
 * The PortWatcher (CONTRACT.md 8.7, 2.1 rows 181-182): a main-side fiber that scans the user's
 * listening TCP ports, attributes each to the session whose agent marker is innermost in its
 * process ancestry, and records `server_seen` once a port has held its ServerKey for the hold time
 * and `server_gone` when a ledger entry's ServerKey no longer listens in a successful scan. A
 * `conduit server mark` runs the same scan and records `server_seen{declared}` at once. It compares each scan
 * against the ledger's Servers, read in the write that appends the evidence, never against a copy;
 * its own state is the hold candidates and first-scan readiness, in memory. A failed scan records
 * nothing. SessionActivity reads the Servers each write leaves from the Run Ledger's hand-over.
 *
 * One per daemon (CONTRACT.md 2976), over the shared store: it serves the sessions of registered
 * projects, so a removed project's servers are neither recorded nor killed (82tn.14).
 */
import { basename } from "node:path";
import {
	Clock,
	Config,
	Context,
	Data,
	Effect,
	Layer,
	type Scope,
} from "effect";
import { SqlClient } from "effect/sql";
import * as Failure from "../../../effect/failure-classification.js";
import { makeUnboundCommitAndSignal } from "../../../persistence/effect/commit-and-signal.js";
import { UnboundEventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import { loadLedger } from "../../../persistence/effect/run-ledger-store.js";
import { canonicalEvent } from "../../../persistence/events.js";
import {
	latestTaskRun,
	type SessionLedgerState,
	viewLedger,
} from "../../../provider/run-ledger/run-ledger-decider.js";
import type {
	LedgerView,
	Server,
	ServerKey,
	TaskKey,
} from "../../../provider/run-ledger/run-ledger-model.js";
import {
	HostProcessTable,
	ProcessTableError,
} from "../../../provider/runner/process-table.js";

class PortScanError extends Data.TaggedError("PortScanError")<{
	readonly reason: string;
	readonly cause?: unknown;
}> {}

interface Scanned {
	readonly sessionId: string;
	readonly server: ServerKey;
	readonly command: string;
	readonly cwd: string;
	/** The Claude background task its stdout file names. */
	readonly taskId?: string;
	/** The commands of its process and that process's ancestors. */
	readonly chain: readonly string[];
}

interface SessionLedger {
	readonly state: SessionLedgerState;
	readonly view: LedgerView;
}
const loadSession = (sessionId: string) =>
	loadLedger(sessionId).pipe(
		Effect.map(
			(ledger): SessionLedger | undefined =>
				ledger && { state: ledger.state, view: viewLedger(ledger.state) },
		),
	);

/**
 * 8.7: the one Task Run not ended in this directory whose command a process of the server's chain runs,
 * bare or under a shell's -c; none when several match. Only Codex runs carry a cwd.
 */
const runServing = (
	view: LedgerView,
	{ cwd, chain }: Pick<Scanned, "cwd" | "chain">,
) => {
	const [only, another] = (view.taskRuns ?? []).filter(
		(run) =>
			run.state !== "ended" &&
			run.cwd === cwd &&
			chain.some(
				(command) =>
					command === run.description ||
					command.endsWith(` -c ${run.description}`) ||
					command.endsWith(` -lc ${run.description}`),
			),
	);
	return another === undefined ? only?.key : undefined;
};

/** 8.7 Task link: the latest run of the task whose output file the server writes, else runServing's. */
const taskLink = (
	ledger: SessionLedger | undefined,
	server: Pick<Scanned, "taskId" | "cwd" | "chain">,
): { readonly taskKey?: TaskKey } => {
	if (ledger === undefined) return {};
	const taskKey =
		server.taskId === undefined
			? runServing(ledger.view, server)
			: latestTaskRun(ledger.state, server.taskId);
	return taskKey === undefined ? {} : { taskKey };
};

/**
 * Whether a detected server is recorded again for its link: its command's Task Run opened after it was
 * seen, an earlier build linked it to its task with no run, or its task opened a later run. It never
 * moves to another task's run.
 */
const relinks = (
	{ source, taskKey: linked }: Server,
	{ taskKey: found }: { readonly taskKey?: TaskKey },
) =>
	source === "detected" &&
	found !== undefined &&
	found.runId !== linked?.runId &&
	(linked === undefined || found.taskId === linked.taskId);

/** A Claude background task's stdout file (8.7): `.../tasks/<task id>.output`. */
const TASK_OUTPUT = /\/tasks\/([^/]+)\.output$/;

/**
 * A mark (8.7 Declared): `conduit server mark` names its caller by the CLI's pid; Codex's mark
 * tool by the session of the runner that answered it.
 */
export type MarkRequest = {
	readonly port: number;
	readonly role: "serving" | "awaited";
} & ({ readonly pid: number } | { readonly sessionId: string });

/** Not a registered project's session, recorded, or refused with the reason the CLI prints. */
export type MarkOutcome =
	| { readonly kind: "unclaimed" }
	| { readonly kind: "marked" }
	| { readonly kind: "rejected"; readonly reason: string };

export class PortWatcher extends Context.Service<
	PortWatcher,
	{
		/** A mark (8.7 Declared), run through the watcher's own scan and write. */
		readonly mark: (
			request: MarkRequest,
		) => Effect.Effect<MarkOutcome, unknown>;
		/** Readiness (8.7): true once a successful scan and one hold have passed. */
		readonly known: () => boolean;
		/** Scans every interval until interrupted; Background starts it once the daemon is serving. */
		readonly watch: Effect.Effect<never, never, Scope.Scope>;
	}
>()("PortWatcher") {}

const keyOf = (key: ServerKey) => `${key.pid}:${key.startedAt}:${key.port}`;
// 8.7 markers: Claude's carries the Conduit id; Codex's thread id and OpenCode's session id (stamped
// by the managed plugin's shell.env hook, beside the instance's own id) resolve through the binding.
const AGENT_MARKERS = [
	"CONDUIT_SESSION_ID",
	"CODEX_THREAD_ID",
	"CONDUIT_OPENCODE_SESSION_ID",
] as const;

export class ServerStopError extends Data.TaggedError("ServerStopError")<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

const stopFailed = (error: ProcessTableError) =>
	new ServerStopError({ message: error.reason, cause: error.cause });

/**
 * The one kill routine (8.7 Stop) for Stop and ended sessions: the server's process group, unless
 * its leader is conduit, a runner host, an agent CLI or a shell, then the server's process tree.
 * SIGTERM, then SIGKILL after 5s. Before each signal it re-reads the process table and sends
 * nothing once the pid no longer has the key's start time. It fails when a signal is refused or
 * the server is still running a second after SIGKILL.
 */
export const killServer = (server: ServerKey) =>
	Effect.gen(function* () {
		const table = yield* HostProcessTable;
		// The running processes while the key's pid still runs with its start time, else undefined.
		// An exited child its parent has not reaped yet is not running.
		const running = Effect.map(
			Effect.mapError(table.list(), stopFailed),
			(listed) => {
				const procs = new Map(
					[...listed].filter(([, proc]) => proc.state === "running"),
				);
				const proc = procs.get(server.pid);
				return proc && Date.parse(proc.startTime) === server.startedAt
					? procs
					: undefined;
			},
		);
		const signal = (name: NodeJS.Signals) =>
			Effect.gen(function* () {
				const procs = yield* running;
				const pgid = procs?.get(server.pid)?.pgid;
				if (procs === undefined || pgid === undefined) return false;
				const leader = procs.has(pgid)
					? (yield* Effect.mapError(table.details([pgid]), stopFailed)).get(
							pgid,
						)?.command
					: undefined;
				const ownGroup =
					leader !== undefined &&
					!/^-?(?:a|ba|c|da|k|tc|z)?sh$|^fish$/.test(
						basename(leader.split(" ")[0] ?? ""),
					) &&
					!/\b(?:conduit|claude|codex|opencode|cursor-agent)\b/.test(leader);
				const tree = [server.pid];
				for (const pid of tree)
					for (const [child, { ppid }] of procs)
						if (ppid === pid && !tree.includes(child)) tree.push(child);
				for (const target of ownGroup ? [-pgid] : tree)
					yield* Effect.try({
						try: () => process.kill(target, name),
						catch: (cause) =>
							new ServerStopError({
								message: `Could not send ${name} to ${target}`,
								cause,
							}),
					}).pipe(
						// Exited since the table was read.
						Effect.catchIf(
							(error) =>
								error.cause instanceof Error &&
								"code" in error.cause &&
								error.cause.code === "ESRCH",
							() => Effect.void,
						),
					);
				return true;
			});
		if (!(yield* signal("SIGTERM"))) return;
		yield* Effect.sleep(5000);
		if (!(yield* signal("SIGKILL"))) return;
		yield* Effect.sleep(1000);
		if ((yield* running) !== undefined)
			return yield* new ServerStopError({
				message: `The server on port ${server.port} is still running after SIGKILL`,
			});
	});

/**
 * The ServerKey listening on `port` now and the address that reaches it, or undefined: the user's
 * earliest-started listener, as a scan names one entry per port (8.7). The Preview Gate reads it before each upstream connection.
 */
export const listenerOn = (port: number) =>
	Effect.gen(function* () {
		const table = yield* HostProcessTable;
		// The address each pid listens on, so the gate reaches the listener it checked.
		const hosts = new Map<number, string>();
		for (const [pid, sockets] of yield* table.listening()) {
			const socket = sockets.find((socket) => socket.port === port);
			if (socket !== undefined) hosts.set(pid, socket.host);
		}
		const listeners = table.identify([...hosts.keys()]);
		// A listener whose process cannot be read is not evidence that nothing listens.
		for (const [pid, { state }] of listeners)
			if (state === "unknown")
				return yield* new ProcessTableError({
					reason: `process ${pid} unreadable`,
				});
		const [pid, startedAt] =
			[...listeners]
				.flatMap(([pid, seen]) =>
					seen.state === "running"
						? [[pid, Date.parse(seen.startTime)] as const]
						: [],
				)
				.sort(([a, at], [b, bt]) => at - bt || a - b)[0] ?? [];
		const host = pid === undefined ? undefined : hosts.get(pid);
		return pid === undefined || startedAt === undefined || host === undefined
			? undefined
			: { server: { pid, startedAt, port } satisfies ServerKey, host };
	});

/**
 * Whether the process `key` names still runs: that pid with that start time, and not a zombie. A
 * pid reused by a later process has another start time, so it reads as gone. A failed read fails.
 */
export const stillRuns = (key: {
	readonly pid: number;
	readonly startedAt: number;
}) =>
	Effect.gen(function* () {
		const seen = (yield* HostProcessTable).identify([key.pid]).get(key.pid);
		if (seen?.state === "unknown")
			return yield* new ProcessTableError({
				reason: `process ${key.pid} unreadable`,
			});
		return (
			seen?.state === "running" && Date.parse(seen.startTime) === key.startedAt
		);
	});

/**
 * `codexThreadOf` reads the thread a session's Codex identity file holds: a locally created Codex
 * session binds no native id in SQL, and its provider is the account's id, not "codex". `projects`
 * reads the registered project ids: only their sessions' servers are recorded, marked or killed.
 */
export const makePortWatcherLive = (
	codexThreadOf: (sessionId: string) => string | undefined,
	projects: Effect.Effect<readonly string[]>,
) =>
	Layer.effect(
		PortWatcher,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const store = yield* UnboundEventStoreEffectTag;
			const commit = yield* makeUnboundCommitAndSignal;
			const served = Effect.map(projects, (ids) => JSON.stringify(ids));
			const intervalMs = yield* Config.Int(
				"CONDUIT_PORT_WATCH_INTERVAL_MS",
			).pipe(Config.withDefault(2000));
			const holdMs = yield* Config.Int("CONDUIT_PORT_WATCH_HOLD_MS").pipe(
				Config.withDefault(10_000),
			);
			const table = yield* HostProcessTable;

			// A mark scans for its caller's session and its port's listener, marked or not.
			const scan = (mark?: MarkRequest) =>
				Effect.gen(function* () {
					const listening = yield* table.listening();
					const none = new Map<number, ServerKey>();
					if (listening.size === 0 && mark === undefined)
						return { scanned: [], servers: none };
					const procs = yield* table.list();
					// 8.7: one entry per port, the earliest-started process; one process's IPv4 and IPv6
					// listeners are one server. A pid gone since its sockets were listed is not listening.
					const servers = new Map<number, ServerKey>();
					for (const [pid, sockets] of listening) {
						const proc = procs.get(pid);
						if (proc === undefined) continue;
						const startedAt = Date.parse(proc.startTime);
						for (const { port } of sockets) {
							const held = servers.get(port);
							if (
								held === undefined ||
								startedAt < held.startedAt ||
								(startedAt === held.startedAt && pid < held.pid)
							)
								servers.set(port, { pid, startedAt, port });
						}
					}
					const chainOf = (pid: number) => {
						const chain: number[] = [];
						for (let at = pid; at > 1 && !chain.includes(at); ) {
							chain.push(at);
							at = procs.get(at)?.ppid ?? 0;
						}
						return chain;
					};
					const target = mark && servers.get(mark.port);
					const chainPids = new Set([
						...[...servers.values()].flatMap((server) => chainOf(server.pid)),
						...(mark && "pid" in mark ? chainOf(mark.pid) : []),
					]);
					// Each chain process's command, environment, cwd and stdout. A platform binary's
					// environment may not be visible where an ancestor's is.
					const details = yield* table.details([...chainPids]);
					const envs = new Map<number, ReadonlyMap<string, string>>();
					for (const [pid, { environment }] of details)
						if (AGENT_MARKERS.some((name) => environment.has(name)))
							envs.set(pid, environment);
					// A Codex thread's session in any project (they share this store, as a
					// CONDUIT_SESSION_ID marker names its session in any project): the binding's native
					// id, else an open session whose Codex identity holds the thread (any account; none or
					// several: unattributed).
					// A malformed identity file is no thread, never a failed scan.
					const readThread = (sessionId: string) => {
						try {
							return codexThreadOf(sessionId);
						} catch {
							return undefined;
						}
					};
					const codexSession = (thread: string) =>
						sql<{ id: string; sid: string | null }>`SELECT session.id,
						COALESCE(binding.provider_sid, session.provider_sid) AS sid
					FROM sessions AS session
					LEFT JOIN session_providers AS binding ON binding.id = (
						SELECT id FROM session_providers WHERE session_id = session.id AND status = 'active'
						ORDER BY activated_at DESC, id DESC LIMIT 1)
					WHERE (COALESCE(binding.provider_sid, session.provider_sid) = ${thread}
							OR (COALESCE(binding.provider_sid, session.provider_sid) IS NULL
								AND session.settled_at IS NULL AND session.archived_at IS NULL))`.pipe(
							Effect.mapError(
								(cause) =>
									new PortScanError({ reason: "marker lookup", cause }),
							),
							Effect.map((rows) => {
								const owners = rows.filter(
									({ id, sid }) => sid === thread || readThread(id) === thread,
								);
								return owners.length === 1 ? owners[0]?.id : undefined;
							}),
						);
					// The innermost agent set the marker whose value holds for the fewest marked ancestors.
					const resolve = (pid: number) => {
						const chain = chainOf(pid).flatMap((at) => envs.get(at) ?? []);
						const inner = chain[0];
						if (inner === undefined) return Effect.void;
						const reach = (name: string) => {
							const changed = chain.findIndex(
								(env) => env.get(name) !== inner.get(name),
							);
							return changed < 0 ? chain.length : changed;
						};
						const [name] = AGENT_MARKERS.filter((marker) =>
							inner.has(marker),
						).sort((a, b) => reach(a) - reach(b));
						const id = inner.get(name ?? "") ?? "";
						if (name === "CONDUIT_SESSION_ID") return Effect.succeed(id);
						if (name === "CODEX_THREAD_ID") return codexSession(id);
						const provider = inner.get("CONDUIT_OPENCODE_INSTANCE_ID");
						if (provider === undefined) return Effect.void;
						// The binding's native id within its provider (as findOpenCodeSession reads it), in
						// any project; none or several sessions leave the server unattributed.
						return sql<{
							id: string;
						}>`SELECT session.id FROM sessions AS session
					LEFT JOIN session_providers AS binding ON binding.id = (
						SELECT id FROM session_providers WHERE session_id = session.id AND status = 'active'
						ORDER BY activated_at DESC, id DESC LIMIT 1)
					WHERE COALESCE(binding.provider, session.provider) = ${provider}
						AND COALESCE(binding.provider_sid, session.provider_sid, session.id) = ${id}
					LIMIT 2`.pipe(
							Effect.map((rows) =>
								rows.length === 1 ? rows[0]?.id : undefined,
							),
							Effect.mapError(
								(cause) =>
									new PortScanError({ reason: "marker lookup", cause }),
							),
						);
					};
					const marked: { server: ServerKey; sessionId: string }[] = [];
					for (const server of servers.values()) {
						const sessionId = yield* resolve(server.pid);
						if (sessionId !== undefined) marked.push({ server, sessionId });
					}
					const caller =
						mark && ("pid" in mark ? yield* resolve(mark.pid) : mark.sessionId);
					if (marked.length === 0 && target === undefined)
						return { scanned: [], servers, caller };
					const describe = (
						server: ServerKey,
					): Omit<Scanned, "sessionId" | "chain"> => {
						const found = details.get(server.pid);
						const taskId = TASK_OUTPUT.exec(found?.stdout ?? "")?.[1];
						return {
							server,
							command: found?.command ?? "",
							cwd: found?.cwd ?? "",
							...(taskId === undefined ? {} : { taskId }),
						};
					};
					return {
						scanned: marked.map(
							({ server, sessionId }): Scanned => ({
								sessionId,
								...describe(server),
								chain: chainOf(server.pid).map(
									(pid) => details.get(pid)?.command ?? "",
								),
							}),
						),
						servers,
						caller,
						target: target && describe(target),
					};
				});

			// Servers of ended sessions this watcher is killing, by key.
			const stopping = new Set<string>();
			// Hold candidates: each port's ServerKey and when this watcher first saw it there.
			const held = new Map<number, { key: string; since: number }>();
			let firstScanAt: number | undefined;
			let known = false;
			// When watch began, which a hold of failed scans counts from.
			let startedAt = 0;
			// Warn once per run of failures: a host whose process table cannot be read fails every scan.
			let failing = false;

			// A live server keeps its row Open (8.3) and was recorded by a server_seen, so those rows
			// and the scan's markers name every session a scan or mark can change.
			const sessionsWithServers = (
				ids: readonly string[],
				projectIds: string,
			) =>
				sql<{ id: string; provider: string }>`
				SELECT id, provider FROM sessions
				WHERE project_id IN (SELECT value FROM json_each(${projectIds}))
					AND (id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
						OR id IN (SELECT l.session_id FROM run_ledger_sessions l WHERE l.state = 'Open'
							AND EXISTS (SELECT 1 FROM events e WHERE e.session_id = l.session_id
								AND e.type = 'evidence.server_seen')))
				ORDER BY id`;

			// 8.7 Declared: rejected, recording nothing, when nothing listens on the port or the port
			// belongs to another session; recorded at once, skipping the hold. A caller that is no
			// registered project's session is unclaimed.
			const mark = (request: MarkRequest) =>
				Effect.gen(function* () {
					const { scanned, caller, target } = yield* scan(request);
					const [owned] =
						caller === undefined
							? []
							: yield* sql<{
									ended: number;
									provider: string;
								}>`SELECT (settled_at IS NOT NULL
								OR archived_at IS NOT NULL
								OR EXISTS (SELECT 1 FROM events WHERE session_id = sessions.id
									AND type = 'session.deleted')) AS ended, provider
								FROM sessions WHERE id = ${caller}
									AND project_id IN (SELECT value FROM json_each(${yield* served}))`;
					if (caller === undefined || owned === undefined)
						return { kind: "unclaimed" } as const;
					const rejected = (reason: string) =>
						({ kind: "rejected", reason }) as const;
					// 8.7: an ended session has no servers; a mark would record one the next scan drops.
					if (owned.ended) return rejected("This session has ended");
					if (target === undefined)
						return rejected(`Nothing is listening on port ${request.port}`);
					const another = rejected(
						`Port ${request.port} belongs to another session`,
					);
					if (
						scanned.some(
							({ server, sessionId }) =>
								server.port === request.port && sessionId !== caller,
						)
					)
						return another;
					const now = yield* Clock.currentTimeMillis;
					return yield* commit.write((project) =>
						Effect.gen(function* () {
							const entryIn = (view: LedgerView | undefined) =>
								view?.servers?.get(request.port);
							// An unmarked server another session declared is that session's, in any project:
							// the daemon's projects share this store. Every owner is checked before the
							// caller's write, which this transaction would commit.
							for (const { id } of yield* sql<{
								id: string;
							}>`SELECT l.session_id AS id FROM run_ledger_sessions l
								WHERE l.state = 'Open' AND l.session_id != ${caller}
									AND EXISTS (SELECT 1 FROM events e WHERE e.session_id = l.session_id
										AND e.type = 'evidence.server_seen')`) {
								const entry = entryIn((yield* loadSession(id))?.view);
								if (
									entry !== undefined &&
									keyOf(entry.key) === keyOf(target.server)
								)
									return another;
							}
							const ledger = yield* loadSession(caller);
							const entry = entryIn(ledger?.view);
							// A repeated mark (a model's retry) is already recorded.
							if (
								entry?.source === "declared" &&
								entry.role === request.role &&
								keyOf(entry.key) === keyOf(target.server)
							)
								return { kind: "marked" } as const;
							const { taskId, ...server } = target;
							yield* project(
								yield* store.appendBatch([
									canonicalEvent(
										"evidence.server_seen",
										caller,
										{
											...server,
											...taskLink(ledger, { ...target, chain: [] }),
											source: "declared",
											role: request.role,
										},
										{ provider: owned.provider, createdAt: now },
									),
								]),
							);
							return { kind: "marked" } as const;
						}),
					);
				});

			const step = Effect.gen(function* () {
				const { scanned, servers: listening } = yield* scan();
				const now = yield* Clock.currentTimeMillis;
				for (const port of held.keys())
					if (!scanned.some((entry) => entry.server.port === port))
						held.delete(port);
				for (const { server } of scanned) {
					const key = keyOf(server);
					if (held.get(server.port)?.key !== key)
						held.set(server.port, { key, since: now });
				}
				yield* commit.write((project) =>
					Effect.gen(function* () {
						const events = [];
						for (const session of yield* sessionsWithServers(
							scanned.map((entry) => entry.sessionId),
							yield* served,
						)) {
							const ledger = yield* loadSession(session.id);
							const servers = ledger?.view.servers;
							const mine = scanned.filter(
								(entry) => entry.sessionId === session.id,
							);
							const meta = { provider: session.provider, createdAt: now };
							// Gone when its ServerKey no longer listens, so an unmarked server a mark
							// declared stays while it listens (8.7 Declared).
							for (const entry of servers?.values() ?? []) {
								const live = listening.get(entry.key.port);
								if (live === undefined || keyOf(live) !== keyOf(entry.key))
									events.push(
										canonicalEvent(
											"evidence.server_gone",
											session.id,
											{ server: entry.key },
											meta,
										),
									);
							}
							for (const seen of mine) {
								const { server, command, cwd } = seen;
								const link = taskLink(ledger, seen);
								const entry = servers?.get(server.port);
								const since = held.get(server.port)?.since ?? now;
								if (
									(entry === undefined ||
										keyOf(entry.key) !== keyOf(server) ||
										relinks(entry, link)) &&
									now - since >= holdMs
								)
									events.push(
										canonicalEvent(
											"evidence.server_seen",
											session.id,
											{
												server,
												command,
												cwd,
												...link,
												source: "detected",
											},
											meta,
										),
									);
							}
						}
						if (events.length > 0)
							yield* project(yield* store.appendBatch(events));
					}),
				);
				// 8.7: ended sessions have no servers. Only registered projects' sessions count, so a
				// marker this daemon cannot resolve is never read as ended; the hold does not apply.
				const projectIds = yield* served;
				const ended = yield* sql<{ id: string }>`
				SELECT value AS id FROM json_each(${JSON.stringify(scanned.map((entry) => entry.sessionId))})
					WHERE value IN (SELECT id FROM sessions
							WHERE project_id IN (SELECT value FROM json_each(${projectIds}))
							AND (settled_at IS NOT NULL OR archived_at IS NOT NULL))
						OR EXISTS (SELECT 1 FROM events WHERE session_id = value
							AND type = 'session.deleted'
							AND project_id IN (SELECT value FROM json_each(${projectIds})))`;
				for (const { sessionId, server } of scanned) {
					const key = keyOf(server);
					if (stopping.has(key) || !ended.some((row) => row.id === sessionId))
						continue;
					stopping.add(key);
					yield* killServer(server).pipe(
						Effect.catchCause((cause) =>
							Effect.logWarning("PortWatcher could not stop a server", cause),
						),
						Effect.ensuring(Effect.sync(() => stopping.delete(key))),
						Effect.forkScoped,
					);
				}
				firstScanAt ??= now;
				known ||= now - firstScanAt >= holdMs;
				failing = false;
			}).pipe(
				Effect.catchCause((cause) =>
					Failure.isInterruptedOnly(cause)
						? Effect.interrupt
						: Effect.gen(function* () {
								// CONTRACT.md 2987-2988 ("auto-settle waits") is silent on a host with no
								// readable process table: when every scan fails through the
								// first hold, servers read as absent rather than holding auto-settle forever.
								const now = yield* Clock.currentTimeMillis;
								known ||=
									firstScanAt === undefined && now - startedAt >= holdMs;
								if (failing) return;
								failing = true;
								yield* Effect.logWarning("PortWatcher scan failed", cause);
							}),
				),
				Effect.andThen(
					Effect.flatMap(Clock.currentTimeMillis, (now) =>
						Effect.sleep(intervalMs - (now % intervalMs)),
					),
				),
			);
			return {
				mark: (request: MarkRequest) =>
					mark(request).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
				known: () => known,
				watch: Effect.gen(function* () {
					startedAt = yield* Clock.currentTimeMillis;
					return yield* Effect.forever(step);
				}).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			};
		}),
	);
