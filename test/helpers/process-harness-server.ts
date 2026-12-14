import { subscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import {
	appendFileSync,
	existsSync,
	readFileSync,
	renameSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Context, Effect, Fiber, HashMap, Option, Ref } from "effect";
import type {
	SubprocessDiagnostic,
	SubprocessMetrics,
} from "../../src/lib/domain/daemon/Services/subprocess.js";
import { recordDaemonBudgetMetrics } from "./daemon-budget-metrics.js";
import type { ProcessMark } from "./fake-claude-process-sdk.js";

// Event-loop stalls and read-model reads for load tests, flushed to a file the
// spec reads after each phase. Stalls are wall-clock end times and durations.
// With `profile`, also SQLite statement times, what each session-family read
// ran, and a CPU profile (below).
function recordServerMetrics(
	file: string,
	profile: boolean,
	familyWindowSql: string,
): void {
	const startedAt = Date.now();
	const stalls: { at: number; ms: number }[] = [];
	const reads: Record<string, number> = {};
	const windows = new Set<number>();
	// Per source name: reads by kind, the distinct changes its windows read, and
	// the distinct windows (`after-through`) it read.
	const sources: Record<
		string,
		{ reads: Record<string, number>; windows: Set<number>; ranges: Set<string> }
	> = {};
	const sidebarReads: { at: number; ms: number; rows: number }[] = [];
	const readModelReads: { at: number; source: string; kind: string }[] = [];
	subscribe("conduit:sidebar-read", (message) => {
		const read =
			message as import("../../src/lib/domain/project-services/Services/shell-subscription.js").SidebarRead;
		sidebarReads.push({ at: Date.now(), ms: read.ms, rows: read.rows });
	});
	let subprocess: SubprocessMetrics | undefined;
	const gitStatusReads: Record<string, number> = {};
	subscribe("conduit:subprocess-metrics", (message) => {
		const { spawn, ...metrics } = message as SubprocessDiagnostic;
		subprocess = metrics;
		if (
			spawn?.command === "git" &&
			spawn.args.includes("status") &&
			spawn.args.includes("--porcelain=v2")
		)
			gitStatusReads[spawn.cwd] = (gitStatusReads[spawn.cwd] ?? 0) + 1;
	});
	subscribe("conduit:read-model-read", (message) => {
		const read =
			message as import("../../src/lib/domain/project-services/Services/read-model-subscription.js").ReadModelRead;
		readModelReads.push({
			at: performance.timeOrigin + performance.now(),
			source: read.source,
			kind: read.kind,
		});
		const source = (sources[read.source] ??= {
			reads: {},
			windows: new Set(),
			ranges: new Set(),
		});
		reads[read.kind] = (reads[read.kind] ?? 0) + 1;
		source.reads[read.kind] = (source.reads[read.kind] ?? 0) + 1;
		if (
			(read.kind === "window" || read.kind === "overflow") &&
			read.range?.through !== undefined
		) {
			windows.add(read.range.through);
			source.windows.add(read.range.through);
			source.ranges.add(`${read.range.after}-${read.range.through}`);
		}
	});
	const timed = profile ? timeStatements(familyWindowSql) : undefined;
	const statements = timed?.statements;
	const profiler = profile ? cpuProfiler(file) : undefined;
	const tickMs = 10;
	let last = performance.now();
	setInterval(() => {
		const now = performance.now();
		const ms = Math.round(now - last - tickMs);
		if (ms >= 20) stalls.push({ at: Date.now(), ms });
		last = now;
	}, tickMs).unref();
	// Written beside the file and renamed over it: past one 8 KB write, a spec
	// polling the file would otherwise read it half written.
	setInterval(() => {
		profiler?.();
		// Appended before the flush the spec waits on, so a flush covers every
		// statement before it, and only new ones are written each time.
		if (statements?.length)
			appendFileSync(
				`${file}.statements.jsonl`,
				statements
					.splice(0)
					.map((statement) => `${JSON.stringify(statement)}\n`)
					.join(""),
			);
		writeFileSync(
			`${file}.tmp`,
			JSON.stringify({
				pid: process.pid,
				startedAt,
				flushedAt: Date.now(),
				stalls,
				reads,
				changesRead: windows.size,
				sources: Object.fromEntries(
					Object.entries(sources).map(([name, source]) => [
						name,
						{
							reads: source.reads,
							changesRead: source.windows.size,
							windowsRead: source.ranges.size,
						},
					]),
				),
				sidebarReads,
				readModelReads,
				subprocess,
				gitStatusReads,
				...(timed && { familyReads: timed.familyReads }),
				...(timed && { streamingWrites: timed.streamingWrites }),
			}),
		);
		renameSync(`${file}.tmp`, file);
	}, 250).unref();
}

// Every SQLite statement that holds the loop 1ms or more, timed around
// node:sqlite's synchronous calls, the ones the store client makes. The
// caller drains `statements`.
//
// `familyReads` is every session-family read, whatever its statements took:
// whether its window held a changed member, and how many of its statements
// read every session row. A read is its transaction, BEGIN to COMMIT, on one
// connection; the client runs one statement at a time per connection, so no
// other caller's statement lands inside it (conduit-test-y7eo.15).
function timeStatements(familyWindowSql: string): {
	statements: { at: number; ms: number; method: string; sql: string }[];
	familyReads: { at: number; changed: boolean; fullSessionScans: number }[];
	streamingWrites: {
		messageId: string;
		chunkChars: number;
		textChars: number;
		walBytes: number;
	}[];
} {
	const streamingWrites: {
		messageId: string;
		chunkChars: number;
		textChars: number;
		walBytes: number;
	}[] = [];
	const textLengths = new Map<string, number>();
	const measured = new WeakSet<object>();
	const walSize = (database: DatabaseSync) => {
		const filename = database.location();
		if (filename === null) return 0;
		const file = `${filename}-wal`;
		return existsSync(file) ? statSync(file).size : 0;
	};
	const statements: { at: number; ms: number; method: string; sql: string }[] =
		[];
	const familyReads: {
		at: number;
		changed: boolean;
		fullSessionScans: number;
	}[] = [];
	const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();
	const familyWindow = normalize(familyWindowSql);
	const transactions = new WeakMap<
		object,
		{
			changed?: boolean;
			fullSessionScans: number;
			walBefore: number;
			deltas: { messageId: string; chars: number }[];
		}
	>();
	const databases = new WeakMap<StatementSync, DatabaseSync>();
	const prepare = DatabaseSync.prototype.prepare;
	DatabaseSync.prototype.prepare = function (sql, options) {
		const statement = prepare.call(this, sql, options);
		databases.set(statement, this);
		return statement;
	};
	const prototype = StatementSync.prototype;
	for (const method of ["all", "get", "run"] as const) {
		const original = prototype[method];
		Object.defineProperty(prototype, method, {
			value: function (this: StatementSync, ...params: unknown[]) {
				const database = databases.get(this);
				if (!database) return Reflect.apply(original, this, params);
				if (!measured.has(database)) {
					measured.add(database);
					// This hook only runs in an isolated profiling harness. File growth
					// measures committed WAL frames only when automatic checkpoints are off.
					database.exec("PRAGMA wal_autocheckpoint = 0");
				}
				const started = performance.now();
				let result: unknown;
				try {
					result = Reflect.apply(original, this, params);
					return result;
				} finally {
					const ms = performance.now() - started;
					const sql = normalize(this.sourceSQL);
					if (ms >= 1)
						statements.push({
							at: Date.now(),
							ms: Math.round(ms * 100) / 100,
							method,
							sql: sql.slice(0, 160),
						});
					if (
						/^BEGIN(?: (?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?: TRANSACTION)?$/i.test(
							sql,
						)
					)
						transactions.set(database, {
							fullSessionScans: 0,
							walBefore: walSize(database),
							deltas: [],
						});
					const open = transactions.get(database);
					if (
						open &&
						/INSERT(?: OR IGNORE)? INTO events/i.test(sql) &&
						Array.isArray(result)
					) {
						for (const row of result) {
							if (
								row === null ||
								typeof row !== "object" ||
								!("type" in row) ||
								row.type !== "text.delta" ||
								!("data" in row) ||
								typeof row.data !== "string"
							)
								continue;
							const data: unknown = JSON.parse(row.data);
							if (
								data !== null &&
								typeof data === "object" &&
								"messageId" in data &&
								typeof data.messageId === "string" &&
								"text" in data &&
								typeof data.text === "string"
							)
								open.deltas.push({
									messageId: data.messageId,
									chars: data.text.length,
								});
						}
					}
					if (open && sql === familyWindow)
						open.changed = Array.isArray(result) && result.length > 0;
					else if (open && /^SELECT [^;]* FROM sessions$/i.test(sql))
						open.fullSessionScans += 1;
					else if (open && (sql === "COMMIT" || sql === "ROLLBACK")) {
						transactions.delete(database);
						const firstDelta = open.deltas[0];
						if (sql === "COMMIT" && firstDelta) {
							const chunkChars = open.deltas.reduce(
								(sum, delta) => sum + delta.chars,
								0,
							);
							let textChars = 0;
							for (const delta of open.deltas) {
								textChars =
									(textLengths.get(delta.messageId) ?? 0) + delta.chars;
								textLengths.set(delta.messageId, textChars);
							}
							streamingWrites.push({
								messageId: firstDelta.messageId,
								chunkChars,
								textChars,
								walBytes: walSize(database) - open.walBefore,
							});
						}
						if (open.changed !== undefined)
							familyReads.push({
								at: Date.now(),
								changed: open.changed,
								fullSessionScans: open.fullSessionScans,
							});
					}
				}
			},
		});
	}
	return { statements, familyReads, streamingWrites };
}

// A CPU profile from `<file>.start` to `<file>.stop`, both written by the spec
// and checked on each call. `<file>.started` says sampling has begun, and
// `stoppedAt` lets the spec place samples on the wall clock.
function cpuProfiler(file: string): () => void {
	const session = new Session();
	session.connect();
	let state: "waiting" | "profiling" | "stopped" = "waiting";
	const fail = (error: unknown) => console.error("CPU profile failed", error);
	return () => {
		if (state === "waiting" && existsSync(`${file}.start`)) {
			state = "profiling";
			session
				.post("Profiler.enable")
				.then(() => session.post("Profiler.start"))
				.then(() => writeFileSync(`${file}.started`, ""))
				.catch(fail);
		} else if (state === "profiling" && existsSync(`${file}.stop`)) {
			state = "stopped";
			const stoppedAt = Date.now();
			session
				.post("Profiler.stop")
				.then(({ profile }) => {
					writeFileSync(
						`${file}.cpuprofile.tmp`,
						JSON.stringify({ stoppedAt, profile }),
					);
					renameSync(`${file}.cpuprofile.tmp`, `${file}.cpuprofile`);
				})
				.catch(fail);
		}
	};
}

async function main(): Promise<void> {
	const root = process.argv[2];
	const dist = process.argv[3];
	if (!root || !process.send || process.env["HOME"] !== join(root, "home")) {
		throw new Error(
			"Process harness requires an isolated HOME and IPC channel",
		);
	}
	const subprocessBudget = process.env["CONDUIT_TEST_SUBPROCESS_BUDGET"];
	if (subprocessBudget) recordDaemonBudgetMetrics(subprocessBudget);
	let daemon:
		| import("../../src/lib/domain/daemon/Layers/daemon-foreground.js").ForegroundDaemonHandle
		| undefined;
	let disconnected = false;
	let disconnectDeadline: ReturnType<typeof setTimeout> | undefined;
	// The parent cannot enforce its kill deadline after it disappears. Keep a
	// local deadline, including disconnects during daemon startup.
	process.once("disconnect", () => {
		disconnected = true;
		// Active teardown drains scopes before the 2s hello and 4s Stop window.
		// Keep its finite fallback after the parent's 8s observation guard.
		disconnectDeadline = setTimeout(
			() => process.exit(1),
			daemon ? 9000 : 6000,
		);
		void daemon
			?.stop()
			.then(() => clearTimeout(disconnectDeadline))
			.catch((error: unknown) => {
				console.error(error);
				process.exit(1);
			});
	});
	if (!process.connected) process.exit(1);
	const codeRoot = dist
		? join(dist, "src")
		: fileURLToPath(new URL("../../src", import.meta.url));
	const extension = dist ? "js" : "ts";
	// Drop only fixture-selected attachments, after the real hello restores demand.
	const attachmentFault = join(root, "runner-attachment-drop.json");
	if (existsSync(attachmentFault)) {
		const net = await import("node:net");
		const { syncBuiltinESMExports } = await import("node:module");
		const connections = new Map<string, import("node:net").Socket>();
		const attempts = new Map<string, number>();
		const connect = net.default.createConnection;
		Object.assign(net.default, {
			createConnection: (
				options: string | import("node:net").NetConnectOpts,
				listener?: () => void,
			) => {
				const target =
					typeof options === "string" ? { path: options } : options;
				const socket = connect(target, listener);
				const path = "path" in target ? target.path : undefined;
				if (path && existsSync(attachmentFault)) {
					const { socketPaths }: { socketPaths: string[] } = JSON.parse(
						readFileSync(attachmentFault, "utf8"),
					);
					if (socketPaths.includes(path)) {
						connections.set(path, socket);
						const attempt = (attempts.get(path) ?? 0) + 1;
						attempts.set(path, attempt);
						appendFileSync(
							`${attachmentFault}.attempts.ndjson`,
							`${JSON.stringify({ socketPath: path, attempt, daemonPid: process.pid })}\n`,
						);
						if (attempt > 1) socket.destroy();
					}
				}
				return socket;
			},
		});
		syncBuiltinESMExports();
		const send = process.send?.bind(process);
		Object.assign(process, {
			send: (message: import("node:child_process").Serializable) => {
				if (
					typeof message === "object" &&
					message !== null &&
					"kind" in message &&
					message.kind === "runner-started" &&
					"socketPath" in message &&
					typeof message.socketPath === "string" &&
					existsSync(attachmentFault)
				) {
					const { socketPaths }: { socketPaths: string[] } = JSON.parse(
						readFileSync(attachmentFault, "utf8"),
					);
					if (socketPaths.includes(message.socketPath)) {
						connections.get(message.socketPath)?.destroy();
						appendFileSync(
							`${attachmentFault}.ndjson`,
							`${JSON.stringify({ socketPath: message.socketPath, daemonPid: process.pid })}\n`,
						);
					}
				}
				return send?.(message);
			},
		});
	}
	if (existsSync(join(root, "hold-draft-launch"))) {
		const { OrchestrationEngine } = (await import(
			pathToFileURL(
				join(codeRoot, "lib/provider", `orchestration-engine.${extension}`),
			).href
		)) as typeof import("../../src/lib/provider/orchestration-engine.js");
		const resolveCall = OrchestrationEngine.prototype.resolveCallContextEffect;
		Object.assign(OrchestrationEngine.prototype, {
			resolveCallContextEffect(
				this: InstanceType<typeof OrchestrationEngine>,
				request: Parameters<typeof resolveCall>[0],
			) {
				const caller = this;
				return Effect.gen(function* () {
					const call = yield* resolveCall.call(caller, request);
					yield* Effect.gen(function* () {
						const hold = join(root, "hold-draft-launch");
						if (
							request.sessionId !== "" ||
							!existsSync(hold) ||
							request.workspaceRoot !== readFileSync(hold, "utf8")
						)
							return;
						writeFileSync(join(root, "draft-launch-held"), "");
						while (existsSync(hold)) yield* Effect.sleep(10);
					});
					return call;
				});
			},
		});
	}
	if (existsSync(join(root, "thread-read-proof.json"))) {
		const readProbe = (): { sessionId: string; projectId: string } =>
			JSON.parse(readFileSync(join(root, "thread-read-proof.json"), "utf8"));
		const record = (
			kind: "before-borrow" | "missing-project",
			result: unknown,
		) =>
			appendFileSync(
				join(root, "thread-read-probes.ndjson"),
				`${JSON.stringify({ daemonPid: process.pid, kind, result })}\n`,
			);
		const { ClaudeDriver } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/provider/claude",
					`claude-provider-instance.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/provider/claude/claude-provider-instance.js");
		const { ProjectRegistryTag } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/daemon/Services",
					`project-registry-service.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/daemon/Services/project-registry-service.js");
		const create = ClaudeDriver.create;
		Object.assign(ClaudeDriver, {
			create: (
				deps: import("../../src/lib/provider/claude/claude-provider-instance.js").ClaudeProviderInstanceDeps,
			) =>
				Effect.gen(function* () {
					const projects = yield* ProjectRegistryTag;
					const readThread = deps.readThread;
					if (!readThread)
						throw new Error("Thread-read fixture requires the daemon reader");
					const startup = readProbe();
					if (startup.sessionId) {
						const result = yield* readThread(startup.sessionId, { limit: 1 });
						yield* Effect.sync(() => record("before-borrow", result));
					}
					let probedMissingProject = false;
					return yield* create({
						...deps,
						readThread: (sessionId, input) =>
							Effect.gen(function* () {
								const probe = readProbe();
								if (sessionId === probe.sessionId && !probedMissingProject) {
									probedMissingProject = true;
									const project = HashMap.get(
										yield* Ref.get(projects),
										probe.projectId,
									);
									if (project._tag !== "Some")
										throw new Error(
											"Thread-read probe project is not registered",
										);
									const result = yield* Ref.update(
										projects,
										HashMap.remove(probe.projectId),
									).pipe(
										Effect.andThen(readThread(sessionId, input)),
										Effect.ensuring(
											Ref.update(
												projects,
												HashMap.set(probe.projectId, project.value),
											),
										),
									);
									yield* Effect.sync(() => record("missing-project", result));
								}
								return yield* readThread(sessionId, input);
							}),
					});
				}),
		});
	}
	if (existsSync(join(root, "daemon-overrides-proof.json"))) {
		const { OrchestrationEngine } = (await import(
			pathToFileURL(
				join(codeRoot, "lib/provider", `orchestration-engine.${extension}`),
			).href
		)) as typeof import("../../src/lib/provider/orchestration-engine.js");
		const overrides = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/project-services/Services",
					`session-overrides-state.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/project-services/Services/session-overrides-state.js");
		const record = (entry: Record<string, unknown>) =>
			appendFileSync(
				join(root, "daemon-overrides.ndjson"),
				`${JSON.stringify({ ...entry, at: Date.now() })}\n`,
			);
		const resolveCall = OrchestrationEngine.prototype.resolveCallContextEffect;
		const seeded = new Set<string>();
		Object.assign(OrchestrationEngine.prototype, {
			resolveCallContextEffect(
				this: InstanceType<typeof OrchestrationEngine>,
				request: Parameters<typeof resolveCall>[0],
			) {
				const engine = this;
				return Effect.gen(function* () {
					const sessionId = request.sessionId;
					if (sessionId) {
						const fixture = JSON.parse(
							readFileSync(join(root, "daemon-overrides-proof.json"), "utf8"),
						) as {
							seedSession?: string;
							armSession?: string;
							inspectSessions?: string[];
							timeoutMs: number;
						};
						if (fixture.armSession === sessionId && !seeded.has(sessionId)) {
							seeded.add(sessionId);
							yield* overrides.setAgent(sessionId, "session-only-agent");
							yield* overrides.startProcessingTimeout(
								sessionId,
								fixture.timeoutMs,
								() => Effect.sync(() => record({ kind: "timeout", sessionId })),
							);
						}
						// Inject transient state in the real project services. Durable picks
						// would otherwise hide replacement with startup restoration.
						if (fixture.seedSession === sessionId && !seeded.has(sessionId)) {
							seeded.add(sessionId);
							yield* overrides.setAgent(sessionId, "session-only-agent");
							const timeout = (yield* Ref.get(
								yield* overrides.OverridesStateTag,
							)).processingTimeouts.get(sessionId);
							if (!timeout)
								return yield* Effect.die(
									new Error("Running turn has no timeout"),
								);
							yield* overrides.startProcessingTimeout(
								sessionId,
								fixture.timeoutMs,
								() =>
									Effect.sync(() =>
										record({ kind: "timeout", sessionId }),
									).pipe(Effect.andThen(timeout.callback())),
							);
						}
						record({
							kind: "state",
							sessionId,
							defaultAgent: yield* overrides.getDefaultAgent(),
							overrides: yield* overrides.getOverrides(sessionId),
							timeoutActive:
								yield* overrides.hasActiveProcessingTimeout(sessionId),
							entries: yield* Effect.forEach(
								fixture.inspectSessions ?? [],
								(id) =>
									Effect.gen(function* () {
										return {
											sessionId: id,
											overrides: yield* overrides.getOverrides(id),
											timeoutActive:
												yield* overrides.hasActiveProcessingTimeout(id),
										};
									}),
							),
						});
					}
					return yield* resolveCall.call(engine, request);
				});
			},
		});
	}
	if (existsSync(join(root, "daemon-session-workspace-proof"))) {
		const { SessionWorkspaceTag } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/project-services/Services",
					`session-workspace.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/project-services/Services/session-workspace.js");
		const { OrchestrationEngine } = (await import(
			pathToFileURL(
				join(codeRoot, "lib/provider", `orchestration-engine.${extension}`),
			).href
		)) as typeof import("../../src/lib/provider/orchestration-engine.js");
		const { ConfigTag } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/project-services/Services",
					`services.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/project-services/Services/services.js");
		const { projectSessionManager } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/project-services/Services",
					`session-manager-service.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/project-services/Services/session-manager-service.js");
		const resolveCall = OrchestrationEngine.prototype.resolveCallContextEffect;
		type Workspace =
			import("../../src/lib/domain/project-services/Services/session-workspace.js").SessionWorkspace;
		const owners = new Map<Workspace, number>();
		const heldLaunches = new Set<string>();
		let first: Workspace | undefined;
		Object.assign(OrchestrationEngine.prototype, {
			resolveCallContextEffect(
				this: InstanceType<typeof OrchestrationEngine>,
				request: Parameters<typeof resolveCall>[0],
			) {
				const caller = this;
				return Effect.gen(function* () {
					const workspace = yield* Effect.serviceOption(SessionWorkspaceTag);
					if (request.sessionId && workspace._tag === "Some") {
						first ??= workspace.value;
						if (!owners.has(workspace.value))
							owners.set(workspace.value, owners.size + 1);
						// Exercise the retained service without a caller-supplied root.
						const directory = yield* first.get(request.sessionId);
						const state = yield* first.claudeWorktreeState(request.sessionId);
						appendFileSync(
							join(root, "daemon-session-workspace.ndjson"),
							`${JSON.stringify({
								sessionId: request.sessionId,
								owner: owners.get(workspace.value),
								directory,
								requestedPath: state.requestedPath,
							})}\n`,
						);
						const gate = join(root, `workspace-launch-${request.sessionId}`);
						if (existsSync(gate) && !heldLaunches.has(gate)) {
							heldLaunches.add(gate);
							// Keep a caller alive beyond closing the project's services to
							// prove a removed generation's held permit cannot block its
							// replacement.
							const hold = workspace.value.withLaunch(
								request.sessionId,
								Effect.gen(function* () {
									writeFileSync(`${gate}-started`, "held");
									while (!existsSync(`${gate}-release`))
										yield* Effect.sleep("10 millis");
									writeFileSync(`${gate}-finished`, "released");
								}),
							);
							const mode = readFileSync(gate, "utf8");
							yield* (
								mode === "no-project"
									? hold.pipe(Effect.updateContext(() => Context.empty()))
									: mode === "empty-project"
										? hold.pipe(
												Effect.provideService(ConfigTag, {
													...(yield* ConfigTag),
													slug: "",
												}),
											)
										: hold
							).pipe(Effect.forkDetach);
							if (existsSync(join(root, "workspace-retention-proof"))) {
								const manager = yield* projectSessionManager;
								yield* Effect.gen(function* () {
									writeFileSync(`${gate}-retention-started`, "daemon callback");
									// AutoSettle calls the captured manager from the daemon context.
									yield* manager.deleteArchivedSessions(
										30 * 86_400_000,
										Date.now(),
									);
									writeFileSync(`${gate}-retention-finished`, "swept");
								}).pipe(
									Effect.updateContext(() => Context.empty()),
									Effect.forkDetach,
								);
							}
						}
					}
					return yield* resolveCall.call(caller, request);
				});
			},
		});
	}
	if (existsSync(join(root, "project-context-proof"))) {
		const { OrchestrationEngine } = (await import(
			pathToFileURL(
				join(codeRoot, "lib/provider", `orchestration-engine.${extension}`),
			).href
		)) as typeof import("../../src/lib/provider/orchestration-engine.js");
		const resolveCall = OrchestrationEngine.prototype.resolveCallContextEffect;
		let firstEngine: InstanceType<typeof OrchestrationEngine> | undefined;
		const engines = new Map<InstanceType<typeof OrchestrationEngine>, number>();
		Object.assign(OrchestrationEngine.prototype, {
			resolveCallContextEffect(
				this: InstanceType<typeof OrchestrationEngine>,
				request: Parameters<typeof resolveCall>[0],
			) {
				const caller = this;
				return Effect.gen(function* () {
					if (request.sessionId) {
						firstEngine ??= caller;
						if (!engines.has(caller)) engines.set(caller, engines.size + 1);
						// No caller-provided folders: the retained engine must find the
						// session's current project itself, even after another project changes.
						const call = yield* resolveCall.call(firstEngine, {
							sessionId: request.sessionId,
							...(request.account ? { account: request.account } : {}),
							prepareShellEnv: true,
						});
						appendFileSync(
							join(root, "project-context.ndjson"),
							`${JSON.stringify({
								callerEngine: engines.get(caller),
								resolutionEngine: engines.get(firstEngine),
								sessionId: request.sessionId,
								projectId: call?.projectId,
								workspaceRoot: call?.workspaceRoot,
								extraFolders: call?.extraFolders,
								projectOwner: call?.shellEnv["PROJECT_OWNER"],
								shellProof: call?.shellEnv["CONDUIT_ENV_PROOF"],
							})}\n`,
						);
					}
					return yield* resolveCall.call(caller, request);
				});
			},
		});
	}
	if (
		existsSync(join(root, "daemon-adapters-proof")) ||
		existsSync(join(root, "daemon-engine-proof"))
	) {
		const proofPath = join(
			root,
			existsSync(join(root, "daemon-engine-proof"))
				? "daemon-engine.ndjson"
				: "daemon-adapters.ndjson",
		);
		const record = (entry: Record<string, unknown>) =>
			appendFileSync(
				proofPath,
				`${JSON.stringify({ daemonPid: process.pid, ...entry })}\n`,
			);
		const { ProviderRegistry } = (await import(
			pathToFileURL(
				join(codeRoot, "lib/provider", `provider-registry.${extension}`),
			).href
		)) as typeof import("../../src/lib/provider/provider-registry.js");
		const { RunnerProviderInstance } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/provider/runner",
					`runner-provider-instance.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/provider/runner/runner-provider-instance.js");
		const { OrchestrationEngine } = (await import(
			pathToFileURL(
				join(codeRoot, "lib/provider", `orchestration-engine.${extension}`),
			).href
		)) as typeof import("../../src/lib/provider/orchestration-engine.js");
		const { ClaudeDriver } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/provider/claude",
					`claude-provider-instance.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/provider/claude/claude-provider-instance.js");
		const { CursorAccountResources } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/provider/cursor",
					`cursor-account-resources.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/provider/cursor/cursor-account-resources.js");
		const { AccountResourceScopesTag } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/daemon/Services",
					`account-resource-scopes.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/daemon/Services/account-resource-scopes.js");
		const { PersistenceProjectTag } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/persistence/Services",
					`persistence-service.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/persistence/Services/persistence-service.js");
		const resourceIdentities = new WeakMap<object, number>();
		const observedOwners = new WeakSet<object>();
		const observedScopes = new WeakSet<object>();
		const resourceGenerations = new Map<string, number>();
		const activeResources = new Map<
			string,
			{ resourceIdentity: number; generation: number }
		>();
		let nextResourceIdentity = 0;
		const createClaude = ClaudeDriver.create;
		Object.assign(ClaudeDriver, {
			create: (
				deps: import("../../src/lib/provider/claude/claude-provider-instance.js").ClaudeProviderInstanceDeps,
			) =>
				createClaude(deps).pipe(
					Effect.tap(() =>
						Effect.gen(function* () {
							const scopes = yield* Effect.serviceOption(
								AccountResourceScopesTag,
							);
							if (scopes._tag === "Some" && !observedScopes.has(scopes.value)) {
								const owner = scopes.value;
								observedScopes.add(owner);
								const invalidate = owner.invalidate;
								Object.assign(owner, {
									invalidate: (accountId: string) =>
										Effect.gen(function* () {
											record({ kind: "invalidation-start", accountId });
											while (
												existsSync(join(root, `invalidate-${accountId}.hold`))
											)
												yield* Effect.sleep("10 millis");
											yield* invalidate(accountId);
											const resource = activeResources.get(accountId);
											if (resource) {
												// invalidate returns after closing the exact account scope.
												record({
													kind: "account-scope-close",
													driver: "cursor",
													accountId,
													...resource,
													cause: "invalidation-completed",
												});
												activeResources.delete(accountId);
											}
											record({ kind: "invalidation-end", accountId });
										}),
								});
							}
							const resources = yield* Effect.serviceOption(
								CursorAccountResources,
							);
							if (
								resources._tag === "None" ||
								observedOwners.has(resources.value)
							)
								return;
							const owner = resources.value;
							observedOwners.add(owner);
							const use = owner.use;
							const observedUse: typeof owner.use = (selected, work) => {
								const accountId =
									typeof selected === "string" ? selected : "cursor-login-slot";
								return use(selected, (resource) =>
									Effect.suspend(() => {
										let identity = resourceIdentities.get(resource);
										if (identity === undefined) {
											identity = ++nextResourceIdentity;
											resourceIdentities.set(resource, identity);
											const generation =
												(resourceGenerations.get(accountId) ?? 0) + 1;
											resourceGenerations.set(accountId, generation);
											activeResources.set(accountId, {
												resourceIdentity: identity,
												generation,
											});
											record({
												kind: "account-scope-open",
												driver: "cursor",
												accountId,
												resourceIdentity: identity,
												generation,
											});
										}
										record({
											kind: "account-scope-use",
											driver: "cursor",
											accountId,
											resourceIdentity: identity,
											generation: resourceGenerations.get(accountId),
										});
										return work(resource);
									}),
								);
							};
							Object.assign(owner, { use: observedUse });
						}),
					),
				),
		});
		const identities = new WeakMap<object, string>();
		const register = ProviderRegistry.prototype.registerInstance;
		ProviderRegistry.prototype.registerInstance = function (instance) {
			if (!identities.has(instance)) {
				const identity = `${instance.providerId}-${++nextIdentity}`;
				identities.set(instance, identity);
				record({
					kind: "adapter-constructed",
					driver: instance.providerId,
					identity,
					constructorName: instance.constructor.name,
				});
				const send = instance.sendTurnEffect.bind(instance);
				const interrupt = instance.interruptTurnEffect.bind(instance);
				instance.interruptTurnEffect = (...args) =>
					Effect.gen(function* () {
						const gate = join(root, "hold-control-delivery");
						if (existsSync(gate)) {
							record({ kind: "control-gap" });
							while (existsSync(gate)) yield* Effect.sleep("10 millis");
						}
						return yield* interrupt(...args);
					});
				instance.sendTurnEffect = (input) =>
					Effect.suspend(() => {
						record({
							kind: "send",
							driver: instance.providerId,
							identity,
							sessionId: input.sessionId,
							projectId: input.projectId,
							accountId: input.account?.id,
							workspaceRoot: input.workspaceRoot,
							extraFolders: input.extraFolders,
							shellMarker: input.shellEnv?.["PROJECT_OWNER"],
						});
						return Effect.gen(function* () {
							const gate = join(root, "hold-provider-intake");
							if (
								existsSync(gate) &&
								readFileSync(gate, "utf8") === input.sessionId
							) {
								record({ kind: "provider-intake-gap" });
								while (existsSync(gate)) yield* Effect.sleep("10 millis");
							}
							return yield* send(input).pipe(
								Effect.catch((error) => {
									if (error.code !== "runner_detached")
										return Effect.fail(error);
									return Effect.gen(function* () {
										const gate = join(root, "hold-detachment-error");
										if (existsSync(gate)) {
											record({ kind: "detachment-error-gap" });
											while (existsSync(gate)) yield* Effect.sleep("10 millis");
										}
										record({ kind: "detachment-error-released" });
										return yield* Effect.fail(error);
									});
								}),
							);
						});
					});
				const shutdown = instance.shutdownEffect.bind(instance);
				instance.shutdownEffect = () =>
					Effect.suspend(() => {
						record({ kind: "shutdown", driver: instance.providerId, identity });
						return shutdown();
					});
				if (instance instanceof RunnerProviderInstance) {
					const attach = instance.attachSessionsEffect.bind(instance);
					instance.attachSessionsEffect = (...args) =>
						Effect.gen(function* () {
							record({
								kind: "attachment",
								driver: instance.providerId,
								sessionIds: args[0],
							});
							const gate = join(root, "hold-attachment");
							if (
								instance.providerId === "claude" &&
								existsSync(gate) &&
								args[0].includes(readFileSync(gate, "utf8"))
							) {
								record({ kind: "attachment-gap" });
								while (existsSync(gate)) yield* Effect.sleep("10 millis");
								if (existsSync(join(root, "fail-attachment")))
									return yield* Effect.die(
										new Error("Fixture attachment failure"),
									);
							}
							yield* attach(...args);
							if (existsSync(join(root, "repeat-attachment"))) {
								yield* attach(...args);
								record({
									kind: "attachment-repeated",
									driver: instance.providerId,
									sessionIds: args[0],
								});
							}
						});
					const recover = instance.recoverProjectContextsEffect.bind(instance);
					instance.recoverProjectContextsEffect = (...args) =>
						Effect.suspend(() => {
							record({
								kind: "recovery-start",
								driver: instance.providerId,
								identity,
							});
							return recover(...args).pipe(
								Effect.tap(() =>
									Effect.sync(() =>
										record({
											kind: "recovery-end",
											driver: instance.providerId,
											identity,
										}),
									),
								),
							);
						});
				}
			}
			return register.call(this, instance);
		};
		let nextIdentity = 0;
		const engines = new WeakMap<object, number>();
		let nextEngineIdentity = 0;
		const engineIdentity = (engine: object) => {
			let identity = engines.get(engine);
			if (identity === undefined) {
				identity = ++nextEngineIdentity;
				engines.set(engine, identity);
				record({ kind: "engine-observed", engineIdentity: identity });
			}
			return identity;
		};
		subscribe("conduit.orchestration.engine", (message) => {
			const event = message as { event: string; engine: object };
			record({
				kind: `engine-${event.event}`,
				engineIdentity: engineIdentity(event.engine),
			});
		});
		const { OwnerScopes } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/daemon/Services",
					`owner-scopes.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/daemon/Services/owner-scopes.js");
		const { SessionDirectory } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/daemon/Services",
					`session-directory.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/daemon/Services/session-directory.js");
		// The daemon's owner scope handles are stable per generation, so each
		// handle's identity names the scope a command ran under (82tn.10.9).
		const scopeIdentities = new WeakMap<object, number>();
		let nextScopeIdentity = 0;
		const scopeIdentity = (handle: object) => {
			const known = scopeIdentities.get(handle);
			if (known !== undefined) return known;
			scopeIdentities.set(handle, ++nextScopeIdentity);
			return nextScopeIdentity;
		};
		const ownerScopesOf = (sessionId: string) =>
			Effect.gen(function* () {
				const owners = yield* Effect.serviceOption(OwnerScopes);
				const directory = yield* Effect.serviceOption(SessionDirectory);
				if (Option.isNone(owners) || Option.isNone(directory))
					return {
						unavailable: Option.isNone(owners)
							? "OwnerScopes"
							: "SessionDirectory",
					};
				const projectId = yield* directory.value.projectOf(sessionId);
				if (Option.isNone(projectId)) return { unavailable: "project" };
				return {
					projectId: projectId.value,
					project: scopeIdentity(
						yield* owners.value.projectScope(projectId.value),
					),
					session: scopeIdentity(yield* owners.value.sessionScope(sessionId)),
				};
			}).pipe(
				Effect.catch((error) => Effect.succeed({ unavailable: error._tag })),
			);
		const dispatch = OrchestrationEngine.prototype.dispatchEffect;
		Object.assign(OrchestrationEngine.prototype, {
			dispatchEffect(
				this: InstanceType<typeof OrchestrationEngine>,
				command: import("../../src/lib/provider/orchestration-engine.js").OrchestrationCommand,
			) {
				const engine = this;
				return Effect.gen(function* () {
					record({
						kind: "engine-command",
						engineIdentity: engineIdentity(engine),
						commandId: command.commandId,
						commandType: command.type,
						ownerScopes: yield* ownerScopesOf(
							command.type === "send_turn"
								? command.input.sessionId
								: (command.sessionId ?? ""),
						),
					});
					return yield* dispatch.call(engine, command);
				}).pipe(
					Effect.onExit((exit) =>
						Effect.sync(() =>
							record({
								kind: "engine-command-exit",
								commandId: command.commandId,
								outcome: exit._tag,
							}),
						),
					),
				);
			},
		});
		const drain = OrchestrationEngine.prototype.drainSideEffects;
		const ownsPending = OrchestrationEngine.prototype.ownsPendingSend;
		OrchestrationEngine.prototype.ownsPendingSend = function (...args) {
			const owned = ownsPending.apply(this, args);
			record({
				kind: "pending-send-owner",
				sessionId: args[0],
				commandId: args[1],
				owned,
			});
			return owned;
		};
		const { ProjectServices } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/daemon/Services",
					`project-services.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/daemon/Services/project-services.js");
		const { InputDraftsTag } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/project-services/Services",
					`input-drafts.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/project-services/Services/input-drafts.js");
		const { AccountDirectory } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/domain/daemon/Services",
					`account-directory.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/domain/daemon/Services/account-directory.js");
		let gateInstalled = false;
		OrchestrationEngine.prototype.drainSideEffects = function (...args) {
			return Effect.gen({ self: this }, function* () {
				const detach = join(root, "detach-relay");
				if (existsSync(detach)) {
					const slug = readFileSync(detach, "utf8");
					renameSync(detach, `${detach}.done`);
					const projects = yield* Effect.serviceOption(ProjectServices);
					if (projects._tag === "Some") {
						yield* projects.value.close(slug);
						record({ kind: "relay-gap", projectId: slug });
					}
				}
				if (!gateInstalled) {
					const accounts = yield* Effect.serviceOption(AccountDirectory);
					if (accounts._tag === "Some") {
						const resolve = accounts.value.resolve;
						const gated: typeof resolve = (...args) =>
							Effect.gen(function* () {
								const gate = join(root, "hold-claimed-account");
								if (existsSync(gate)) {
									const db = new DatabaseSync(
										join(root, "config", "events.db"),
									);
									const claimed = db
										.prepare(
											"SELECT status FROM provider_command_outbox WHERE command_id = ?",
										)
										.get(readFileSync(gate, "utf8"));
									db.close();
									const entered = join(root, "claimed-account-entered");
									if (
										claimed?.["status"] === "running" &&
										!existsSync(entered)
									) {
										writeFileSync(entered, "");
										record({ kind: "claimed-account-gap" });
										while (existsSync(gate)) yield* Effect.sleep("10 millis");
									}
								}
								return yield* resolve(...args);
							});
						Object.assign(accounts.value, { resolve: gated });
					}
					const drafts = yield* Effect.serviceOption(InputDraftsTag);
					if (drafts._tag === "Some") {
						const invalidate = drafts.value.invalidateList;
						Object.assign(drafts.value, {
							invalidateList: () =>
								Effect.gen(function* () {
									const gate = join(root, "hold-import-publication");
									if (existsSync(gate)) {
										record({ kind: "import-gap" });
										while (existsSync(gate)) yield* Effect.sleep("10 millis");
									}
									return yield* invalidate();
								}),
						});
					}
					const service = yield* Effect.serviceOption(ProjectServices);
					if (service._tag === "Some") {
						const open = service.value.open;
						const gated: typeof open = (slug) =>
							Effect.gen(function* () {
								const gate = join(root, `hold-relay-${slug}`);
								if (existsSync(gate)) {
									record({ kind: "relay-gap", projectId: slug });
									while (existsSync(gate)) yield* Effect.sleep("10 millis");
								}
								return yield* open(slug);
							});
						Object.assign(service.value, { open: gated });
						gateInstalled = true;
					}
				}
				const project = yield* Effect.serviceOption(PersistenceProjectTag);
				record({
					kind: "outbox-drain",
					engineIdentity: engineIdentity(this),
					...(project._tag === "Some"
						? { projectId: project.value.projectId }
						: {}),
				});
				return yield* drain.apply(this, args);
			});
		};
	}
	if (existsSync(join(root, "claude-end-session-failure-fixture"))) {
		const { OrchestrationEngine } = (await import(
			pathToFileURL(
				join(codeRoot, "lib/provider", `orchestration-engine.${extension}`),
			).href
		)) as typeof import("../../src/lib/provider/orchestration-engine.js");
		const dispatch = OrchestrationEngine.prototype.dispatchEffect;
		Object.assign(OrchestrationEngine.prototype, {
			dispatchEffect(
				this: InstanceType<typeof OrchestrationEngine>,
				command: import("../../src/lib/provider/orchestration-engine.js").OrchestrationCommand,
			) {
				return Effect.suspend(() => {
					if (command.type === "end_session")
						appendFileSync(
							join(root, "end-session-commands.ndjson"),
							`${JSON.stringify({
								sessionId: command.sessionId,
								unbind: command.unbind ?? false,
							})}\n`,
						);
					return dispatch.call(this, command);
				});
			},
		});
		const { ClaudeDriver } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/provider/claude",
					`claude-provider-instance.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/provider/claude/claude-provider-instance.js");
		const { ProviderInstanceFailure } = (await import(
			pathToFileURL(join(codeRoot, "lib/provider", `errors.${extension}`)).href
		)) as typeof import("../../src/lib/provider/errors.js");
		const create = ClaudeDriver.create;
		Object.assign(ClaudeDriver, {
			create: (
				deps: import("../../src/lib/provider/claude/claude-provider-instance.js").ClaudeProviderInstanceDeps,
			) =>
				create(deps).pipe(
					Effect.tap((instance) =>
						Effect.sync(() => {
							const endSession = instance.endSessionEffect.bind(instance);
							instance.endSessionEffect = (sessionId, call, control) =>
								Effect.gen(function* () {
									const hold = join(root, `hold-end-session-${sessionId}`);
									if (existsSync(hold)) {
										writeFileSync(
											join(root, `end-session-held-${sessionId}`),
											"held\n",
										);
										while (existsSync(hold)) yield* Effect.sleep("20 millis");
									}
									if (!existsSync(join(root, `fail-end-session-${sessionId}`)))
										return yield* endSession(sessionId, call, control);
									appendFileSync(
										join(root, "end-session-failures.ndjson"),
										`${JSON.stringify({ sessionId })}\n`,
									);
									return yield* Effect.fail(
										new ProviderInstanceFailure({
											providerId: "claude",
											operation: "endSession",
											cause: new Error(
												"Fixture end_session failure leaves the runner alive",
											),
										}),
									);
								});
						}),
					),
				),
		});
	}
	const metricsFile = process.env["CONDUIT_TEST_SERVER_METRICS"];
	if (metricsFile)
		recordServerMetrics(
			metricsFile,
			process.env["CONDUIT_TEST_SERVER_PROFILE"] === "1",
			(
				(await import(
					pathToFileURL(
						join(
							codeRoot,
							"lib/persistence",
							`session-family-query.${extension}`,
						),
					).href
				)) as typeof import("../../src/lib/persistence/session-family-query.js")
			).sessionFamilyWindowQuery,
		);
	const readCapabilitiesFixture =
		(): import("../../src/lib/provider/claude/claude-capabilities-probe.js").ProbeResult => {
			const resultPath = join(root, "capabilities-probe-result.json");
			return existsSync(resultPath)
				? (JSON.parse(
						readFileSync(resultPath, "utf8"),
					) as import("../../src/lib/provider/claude/claude-capabilities-probe.js").ProbeResult)
				: { models: [], agents: [], commands: [] };
		};
	if (
		existsSync(join(root, "capabilities-probe-gated")) ||
		existsSync(join(root, "capabilities-probe-result.json"))
	) {
		const { ClaudeDriver } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/provider/claude",
					`claude-provider-instance.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/provider/claude/claude-provider-instance.js");
		const { makeClaudeCapabilitiesService } = (await import(
			pathToFileURL(
				join(
					codeRoot,
					"lib/provider/claude",
					`claude-capabilities-service.${extension}`,
				),
			).href
		)) as typeof import("../../src/lib/provider/claude/claude-capabilities-service.js");
		const { configuredClaudeConfigDir } = (await import(
			pathToFileURL(
				join(codeRoot, "lib/provider/claude", `claude-sdk-env.${extension}`),
			).href
		)) as typeof import("../../src/lib/provider/claude/claude-sdk-env.js");
		const create = ClaudeDriver.create;
		Object.assign(ClaudeDriver, {
			create: (
				deps: import("../../src/lib/provider/claude/claude-provider-instance.js").ClaudeProviderInstanceDeps,
			) =>
				Effect.gen(function* () {
					const service = yield* makeClaudeCapabilitiesService({
						launchConfig: () => ({
							folderSource: "account",
							configDir: configuredClaudeConfigDir(
								process.env["CLAUDE_CONFIG_DIR"] ?? join(root, "claude"),
							),
						}),
					});
					let consumerId = 0;
					return yield* create({
						...deps,
						capabilitiesService: {
							get: (workspaceRoot) =>
								Effect.gen(function* () {
									// Session creation validates the pick before the test arms discovery.
									if (!existsSync(join(root, "capabilities-probe-armed")))
										return readCapabilitiesFixture();
									const id = ++consumerId;
									const request = yield* Effect.forkChild(
										service.get(workspaceRoot),
									);
									yield* Effect.yieldNow;
									// The parent is running after a yield, so a pending child is suspended.
									const status =
										request.pollUnsafe() === undefined ? "Suspended" : "Done";
									writeFileSync(
										join(root, `capabilities-consumer-${id}.json`),
										JSON.stringify({ workspaceRoot, status }),
									);
									return yield* Fiber.join(request);
								}),
						},
					});
				}),
		});
	}
	const { __setProbeOverrideForTesting } = (await import(
		pathToFileURL(
			join(
				codeRoot,
				"lib/provider/claude",
				`claude-capabilities-probe.${extension}`,
			),
		).href
	)) as typeof import("../../src/lib/provider/claude/claude-capabilities-probe.js");
	let probeAttempts = 0;
	__setProbeOverrideForTesting(async (workspaceRoot) => {
		if (existsSync(join(root, "capabilities-probe-gated"))) {
			writeFileSync(join(root, "capabilities-probe-started"), workspaceRoot);
			writeFileSync(
				join(root, "capabilities-probe-attempts.json"),
				JSON.stringify({ count: ++probeAttempts, workspaceRoot }),
			);
			while (!existsSync(join(root, "capabilities-probe-release")))
				await new Promise<void>((done) => setTimeout(done, 10));
		}
		return readCapabilitiesFixture();
	});
	const { startForegroundDaemon } = (await import(
		pathToFileURL(
			join(
				codeRoot,
				"lib/domain/daemon/Layers",
				`daemon-foreground.${extension}`,
			),
		).href
	)) as typeof import("../../src/lib/domain/daemon/Layers/daemon-foreground.js");
	const configDir =
		process.env["CONDUIT_TEST_DAEMON_CONFIG_DIR"] ?? join(root, "config");
	const activeDaemon = await startForegroundDaemon({
		port: Number(process.env["CONDUIT_TEST_PORT"] ?? 0),
		host: "127.0.0.1",
		configDir,
		claudeConfigDir: process.env["CLAUDE_CONFIG_DIR"] ?? join(root, "claude"),
		staticDir: dist ? join(dist, "frontend") : join(root, "static"),
		smartDefault: false,
		// An unreachable unmanaged placeholder also keeps the project's
		// OpenCode pollers away from a developer's localhost:4096 instance.
		opencodeUrl:
			process.env["CONDUIT_TEST_OPENCODE_URL"] ?? "http://127.0.0.1:0",
		keepAwake: false,
		logLevel:
			process.env["LOG_LEVEL"] === "info"
				? "info"
				: process.env["LOG_LEVEL"] === "warn"
					? "warn"
					: "error",
	});
	daemon = activeDaemon;
	if (disconnected) {
		await activeDaemon.stop();
		clearTimeout(disconnectDeadline);
		process.exit(0);
	}
	// Restarts must preserve a test's deliberate project removal.
	const defaultProjectRegistered = join(root, "default-project-registered");
	if (
		process.env["CONDUIT_TEST_REGISTER_PROJECT"] === "1" &&
		!existsSync(defaultProjectRegistered)
	) {
		const changes = watch(configDir);
		try {
			process.send({
				channel: "conduit-process-test",
				...({
					kind: "startup-phase",
					phase: "add-project-start",
					pid: process.pid,
					at: Date.now(),
				} satisfies ProcessMark),
			});
			await activeDaemon.addProject(join(root, "process-test"));
			process.send({
				channel: "conduit-process-test",
				...({
					kind: "startup-phase",
					phase: "add-project-returned",
					pid: process.pid,
					at: Date.now(),
				} satisfies ProcessMark),
			});
			let recordedCheck = false;
			while (true) {
				const stored = JSON.parse(
					readFileSync(join(configDir, "daemon.json"), "utf8"),
				) as { projects: { folders: string[] }[] };
				const matches = stored.projects.some((project) =>
					project.folders.includes(join(root, "process-test")),
				);
				if (!recordedCheck) {
					process.send({
						channel: "conduit-process-test",
						...({
							kind: "startup-phase",
							phase: "persisted-project-check",
							pid: process.pid,
							at: Date.now(),
							expectedFolder: join(root, "process-test"),
							folders: stored.projects.flatMap((project) => project.folders),
							matches,
						} satisfies ProcessMark),
					});
					recordedCheck = true;
				}
				if (matches) break;
				await once(changes, "change");
			}
			writeFileSync(defaultProjectRegistered, "registered\n");
		} finally {
			changes.close();
		}
	}
	process.send({
		channel: "conduit-process-test",
		...({
			kind: "startup-phase",
			phase: "ready-attempt",
			pid: process.pid,
			at: Date.now(),
		} satisfies ProcessMark),
	});
	process.send({
		channel: "conduit-process-test",
		kind: "ready",
		port: activeDaemon.port,
		pid: process.pid,
		projects: (await activeDaemon.getProjects()).map(
			(project) => project.folders[0],
		),
		instances: (await activeDaemon.getInstances()).map((instance) => ({
			managed: instance.managed,
			url: instance.url,
		})),
	});
	await activeDaemon.stopped;
	// Runtime disposal leaves timers alive; match the real daemon child entry.
	process.exit(0);
}

main().catch((error: unknown) => {
	console.error(error);
	process.exit(1);
});
