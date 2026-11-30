import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { Effect, Layer, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import { expect, it, vi } from "vitest";
import {
	makePendingInteractionServiceLive,
	PendingInteractionServiceTag,
} from "../../../src/lib/domain/project-services/Services/pending-interaction-service.js";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { ClaudeEventPersistEffectTag } from "../../../src/lib/persistence/effect/claude-event-persist-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { makeProcessSessionRunner } from "../../../src/lib/provider/runner/process-session-runner.js";
import { makeProductionProcessTable } from "../../../src/lib/provider/runner/process-table.js";
import { connectRunner } from "../../../src/lib/provider/runner/runner-connection.js";
import { runnerBuildId } from "../../../src/lib/provider/runner/runner-protocol.js";
import type { RunnerRecoveryDependencies } from "../../../src/lib/provider/runner/runner-provider-instance.js";
import { makeRunnerReceiptStore } from "../../../src/lib/provider/runner/runner-receipts.js";
import {
	prepareRunnerDirectory,
	registerRunner,
} from "../../../src/lib/provider/runner/runner-registry.js";
import { ProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";

// conduit-test-o9z26: a daemon started on a store copied from another config
// dir saw that daemon's live runners as its own unreachable survivors and
// SIGTERMed them. Each process here is a sleeper this test spawns; none is a
// runner. Unreachable runners this config dir owns are still retired, also
// when the daemon names its config dir through a symlink.
for (const spelling of ["direct", "symlink"] as const)
	it(`retires only the unreachable runners its own config dir can show are its own (${spelling} config dir path)`, async () => {
		const project = mkdtempSync("/tmp/runner-foreign-project-");
		const configDir = mkdtempSync("/tmp/runner-foreign-own-");
		const foreignDir = mkdtempSync("/tmp/runner-foreign-other-");
		const configLink = `${configDir}-link`;
		symlinkSync(configDir, configLink);
		const daemonConfigDir = spelling === "symlink" ? configLink : configDir;
		const sleepers: ChildProcess[] = [];
		const identify = (pid: number) => {
			const seen = makeProductionProcessTable().identify([pid]).get(pid);
			if (!seen || !("startTime" in seen))
				throw new Error(`Sleeper ${pid} has no start time`);
			return { startTime: seen.startTime, startKey: seen.startKey };
		};
		const sleeper = async (
			args: readonly string[],
			script = "setInterval(() => {}, 1 << 30)",
		) => {
			const child = spawn(process.execPath, ["-e", script, ...args], {
				detached: true,
				stdio: ["ignore", "pipe", "ignore"],
			});
			sleepers.push(child);
			await once(child, "spawn");
			const pid = child.pid;
			if (pid === undefined) throw new Error("Sleeper has no pid");
			return {
				child,
				pid,
				exited: once(child, "exit"),
				start: identify(pid),
			};
		};
		// A member that outlives SIGTERM, so only a later SIGKILL ends it.
		let member: { pid: number; start: { startTime: string } } | undefined;
		const ownDirectory = prepareRunnerDirectory(project, configDir);
		const foreignDirectory = prepareRunnerDirectory(project, foreignDir);
		// Registered here: its retained evidence proves it is this config dir's.
		const registered = { runnerId: "aaaaaaaaaaa1", sessionId: "registered" };
		// Hung before registering: only its argv names this config dir's socket.
		const unregistered = {
			runnerId: "aaaaaaaaaaa2",
			sessionId: "unregistered",
		};
		// Predates evidence: its discovery file and live leader prove it is this
		// config dir's until SIGTERM, when the leader removes the file and exits.
		const legacy = { runnerId: "aaaaaaaaaaa3", sessionId: "legacy" };
		const legacySocket = join(ownDirectory, legacy.runnerId);
		// The other daemon's live runner, whose row and files were copied here.
		const foreign = { runnerId: "bbbbbbbbbbb1", sessionId: "foreign" };
		const foreignSocket = join(foreignDirectory, foreign.runnerId);
		const blocked: { pid: number; signal: string | number | undefined }[] = [];
		const delivered: { pid: number; signal: string | number | undefined }[] =
			[];
		const kill = process.kill.bind(process);
		let killGuard: ReturnType<typeof vi.spyOn> | undefined;
		const persistence = makePersistenceEffectLayer(":memory:", "test-project");
		const evidence: Record<string, unknown> = {};
		try {
			const own = {
				registered: await sleeper([]),
				unregistered: await sleeper([
					join(ownDirectory, unregistered.runnerId),
					unregistered.sessionId,
					unregistered.runnerId,
				]),
				legacy: await sleeper(
					[legacySocket, legacy.sessionId, legacy.runnerId],
					`const child = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
				process.stdout.write(child.pid + "\\n");
				process.on("SIGTERM", () => {
					require("node:fs").rmSync(process.argv[1] + ".json", { force: true });
					process.exit(0);
				});
				setInterval(() => {}, 1 << 30);`,
				),
			};
			const stdout = own.legacy.child.stdout;
			if (!stdout) throw new Error("Legacy sleeper has no stdout");
			const [line] = await once(stdout.setEncoding("utf8"), "data");
			const memberPid = Number.parseInt(String(line), 10);
			member = { pid: memberPid, start: identify(memberPid) };
			const other = await sleeper([
				foreignSocket,
				foreign.sessionId,
				foreign.runnerId,
			]);
			const ownPids = new Set([
				own.registered.pid,
				own.unregistered.pid,
				own.legacy.pid,
				memberPid,
			]);
			killGuard = vi
				.spyOn(process, "kill")
				.mockImplementation((pid, signal) => {
					if (signal === 0) return kill(pid, signal);
					if (ownPids.has(Math.abs(pid))) {
						delivered.push({ pid, signal });
						return kill(pid, signal);
					}
					// Pretend delivery so the daemon's view matches the incident.
					blocked.push({ pid, signal });
					return true;
				});
			registerRunner({
				...registered,
				socketPath: join(ownDirectory, registered.runnerId),
				driverKind: "claude",
				pid: own.registered.pid,
				buildId: runnerBuildId(),
			});
			writeFileSync(
				`${legacySocket}.json`,
				JSON.stringify({
					...legacy,
					socketPath: legacySocket,
					driverKind: "claude",
					pid: own.legacy.pid,
					buildId: runnerBuildId(),
					...own.legacy.start,
					registeredAt: Date.now(),
				}),
			);
			// The other daemon's files, then a recursive copy of them into this
			// config dir. The copies still name the other daemon's socket path.
			registerRunner({
				...foreign,
				socketPath: foreignSocket,
				driverKind: "claude",
				pid: other.pid,
				buildId: runnerBuildId(),
			});
			for (const suffix of [".json", ".evidence.json"])
				copyFileSync(
					`${foreignSocket}${suffix}`,
					join(ownDirectory, `${basename(foreignSocket)}${suffix}`),
				);
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						const receipts = yield* makeRunnerReceiptStore(sql);
						for (const [runner, owner] of [
							[registered, own.registered],
							[unregistered, own.unregistered],
							[legacy, own.legacy],
							[foreign, other],
						] as const) {
							yield* sql`INSERT INTO sessions (id, project_id, provider, created_at, updated_at)
							VALUES (${runner.sessionId}, 'test-project', 'claude', 1, 1)`;
							expect(
								yield* receipts.register(
									runner.runnerId,
									{
										sessionId: runner.sessionId,
										pid: owner.pid,
										...owner.start,
									},
									"serving",
								),
							).toBe("Registered");
						}
						const recovery: RunnerRecoveryDependencies = {
							projectId: "test-project",
							ingestion: yield* ProviderRuntimeIngestionTag,
							pending: yield* PendingInteractionServiceTag,
							persist: yield* ClaudeEventPersistEffectTag,
							timeoutHooks: {},
							resolveCallContext: () =>
								Effect.die("No turns in foreign retirement test"),
							retirePrompts: () => Effect.succeed(0),
						};
						const runner = yield* makeProcessSessionRunner(
							{
								daemonConfigDir,
								projectRootForSession: () => Effect.succeed(project),
								recoveryForSession: () => Effect.succeed(recovery),
							},
							() => Effect.die("No output in foreign retirement test"),
							{
								driverKind: "claude",
								connect: connectRunner,
								settingsDeferredCode: "unused",
								warmCommand: () => {
									throw new Error(
										"No warm commands in foreign retirement test",
									);
								},
								snapshotCommandSettings: () => ({}),
								loginChange: () => "None",
							},
						);
						yield* runner.recoverEffect;
						// Every owned runner is signalled and exits, the legacy runner's
						// member too, after SIGKILL reaches it without its leader or file.
						yield* Effect.promise(() =>
							Promise.all([
								own.registered.exited,
								own.unregistered.exited,
								own.legacy.exited,
							]),
						).pipe(Effect.timeout("10 seconds"));
						yield* Effect.try(() => kill(memberPid, 0)).pipe(
							Effect.flip,
							Effect.retry(Schedule.spaced("100 millis")),
							Effect.timeout("10 seconds"),
						);
						// The foreign row's Stop window ends without a signal (F19).
						const stopState = (runnerId: string) =>
							sql<{
								stop_state: string | null;
							}>`SELECT stop_state FROM claude_runner_cursors WHERE runner_id = ${runnerId}`.pipe(
								Effect.map((rows) => rows[0]?.stop_state),
							);
						yield* stopState(foreign.runnerId).pipe(
							Effect.filterOrFail((state) => state === "Escalated"),
							Effect.retry(Schedule.spaced("100 millis")),
							Effect.timeout("10 seconds"),
						);
						evidence["stopStates"] = {
							registered: yield* stopState(registered.runnerId),
							unregistered: yield* stopState(unregistered.runnerId),
							legacy: yield* stopState(legacy.runnerId),
							foreign: yield* stopState(foreign.runnerId),
						};
					}),
				).pipe(
					Effect.provide(
						Layer.mergeAll(
							persistence,
							ProviderRuntimeIngestionLive.pipe(Layer.provide(persistence)),
							makePendingInteractionServiceLive(),
						),
					),
				),
			);
			evidence["ownSignals"] = {
				registered: own.registered.child.signalCode,
				unregistered: own.unregistered.child.signalCode,
				legacy: own.legacy.child.exitCode,
				// Its group, signalled through the leader's pid while the member pins it.
				group: delivered
					.filter((attempt) => attempt.pid === -own.legacy.pid)
					.map((attempt) => attempt.signal),
			};
			evidence["foreignAlive"] =
				other.child.exitCode === null && other.child.signalCode === null;
			expect(blocked).toEqual([]);
			expect(evidence["ownSignals"]).toEqual({
				registered: "SIGTERM",
				unregistered: "SIGTERM",
				legacy: 0,
				group: expect.arrayContaining(["SIGTERM", "SIGKILL"]),
			});
			expect(evidence["foreignAlive"]).toBe(true);
		} finally {
			killGuard?.mockRestore();
			for (const child of sleepers)
				if (
					child.pid !== undefined &&
					child.exitCode === null &&
					child.signalCode === null
				)
					try {
						kill(child.pid, "SIGKILL");
					} catch {
						// Already gone.
					}
			// Signal the member only while its pid still names the process spawned.
			try {
				if (member && identify(member.pid).startTime === member.start.startTime)
					kill(member.pid, "SIGKILL");
			} catch {
				// Already gone.
			}
			for (const directory of [project, configDir, configLink, foreignDir])
				rmSync(directory, { recursive: true, force: true });
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				`test-results/o9z26-foreign-runner-retirement-${spelling}.json`,
				JSON.stringify({ ...evidence, blocked, delivered }, null, 2),
			);
		}
	});
