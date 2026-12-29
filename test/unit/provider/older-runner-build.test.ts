// conduit-test-hyx7k.14: an older runner build reports its tasks as lists that name no run, and
// Conduit reads them safely. The outputs are what the build at 39e01abad, the last before run ids,
// sent for the captured trace concurrent-background-work-turn.jsonl. They go through the real spool
// and connection into the real ingestion and store. That build never confirms its tasks.
// How it could fail:
// 1. an output no longer decodes, or its evidence is refused, so the runner's backlog stops;
// 2. a bare list entry or a bare wake opens a Task Run, or ends one;
// 3. with a task live the runner reads idle, so Conduit retires it and kills the task;
// 4. a daemon restart forgets that the current list has a task the ledger cannot name;
// 5. its empty list leaves the tasks Unknown, or the mark, so its idle runner is never retired;
// 6. after a daemon restart an idle runner's repeated empty list, sent at each turn's end, is taken
//    for no news, so its tasks read Unknown for good;
// 7. its lists' display fields (detail, first seen, Child Session, parent) are stored as facts.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { loadLedgerView } from "../../../src/lib/persistence/effect/run-ledger-store.js";
import { connectClaudeRunner } from "../../../src/lib/provider/claude/claude-runner-connection.js";
import { ClaudeRunnerSocket } from "../../../src/lib/provider/claude/claude-runner-protocol.js";
import { makeRunnerAuthority } from "../../../src/lib/provider/runner/runner-authority.js";
import {
	RUNNER_PROTOCOL_VERSION,
	runnerFailure,
} from "../../../src/lib/provider/runner/runner-protocol.js";
import { makeRunnerReceiptStore } from "../../../src/lib/provider/runner/runner-receipts.js";
import { RunnerSpool } from "../../../src/lib/provider/runner/runner-spool.js";
import type { SessionOutput } from "../../../src/lib/provider/runner/session-runner.js";
import { makeTestProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";

const SESSION = "session-1";
const RUNNER = "r-1";

const outputs: readonly SessionOutput[] = readFileSync(
	join(
		import.meta.dirname,
		"../../fixtures/older-runner-build/concurrent-background-work-turn.jsonl",
	),
	"utf8",
)
	.trim()
	.split("\n")
	.map((line) => JSON.parse(line));
/** Up to its first empty list the trace has a shell or an agent live in the background. */
const allEnded = outputs.findIndex(
	(output) =>
		output.type === "event" &&
		output.event.type === "evidence.tasks_snapshot" &&
		JSON.stringify(output.event.data) === '{"label":"","tasks":[]}',
);

/** The older build's side of the socket: a spool that says hello and never confirms. */
const olderRunner = async (directory: string) => {
	const spool = new RunnerSpool(join(directory, "runner.spool"), () => 0);
	const socketPath = join(directory, "runner.sock");
	const peers = new Set<ClaudeRunnerSocket>();
	let closing = false;
	const server = createServer((socket) => {
		const peer = new ClaudeRunnerSocket(
			socket,
			(message) => {
				if (message.type === "hello")
					peer.write({
						type: "hello",
						protocolVersion: RUNNER_PROTOCOL_VERSION,
						stampsRunIds: true,
						buildId: "39e01abad",
						runnerId: RUNNER,
						sessionId: SESSION,
					});
				else if (message.type === "replay")
					spool.attach(peer, message.acknowledgedSequence);
				else if (message.type === "output-reply") spool.reply(message);
			},
			() => {
				peers.delete(peer);
				if (!closing) spool.disconnect(peer);
			},
		);
		peers.add(peer);
	});
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	return {
		socketPath,
		spool,
		close: () =>
			new Promise<void>((resolve) => {
				closing = true;
				for (const peer of peers) peer.destroy();
				server.close(() => resolve());
			}),
	};
};

const openDaemon = (directory: string) =>
	ManagedRuntime.make(
		makeTestProviderRuntimeIngestionLive().pipe(
			Layer.provideMerge(
				makePersistenceEffectLayer(
					join(directory, "events.db"),
					"test-project",
				),
			),
		),
	);

/** Attaches the daemon to the runner as its starter does: its process start, then the backlog. */
const attach = (
	daemon: ReturnType<typeof openDaemon>,
	directory: string,
	socketPath: string,
	reattached: boolean,
) =>
	daemon.runPromise(
		Effect.gen(function* () {
			const ingestion = yield* ProviderRuntimeIngestionTag;
			const store = yield* EventStoreEffectTag;
			const commit = yield* makeCommitAndSignal;
			const receipts = yield* makeRunnerReceiptStore(
				yield* SqlClient.SqlClient,
			);
			const authority = yield* makeRunnerAuthority(receipts);
			const { grants } = yield* authority.adopt(
				[{ runnerId: RUNNER, sessionId: SESSION }],
				"live",
			);
			const grant = grants.get(RUNNER);
			if (!grant) return yield* Effect.die("The runner must have a grant");
			yield* connectClaudeRunner({
				socketPath,
				sessionId: SESSION,
				runnerId: RUNNER,
				deps: { workspaceRoot: directory, daemonConfigDir: directory },
				receipts,
				checkpoint: (operation) =>
					authority
						.guarded(grant, { kind: "evidence" }, operation)
						.pipe(Effect.map(Option.isSome)),
				runFork: (effect) => daemon.runFork(effect),
				onHello: (hello) =>
					commit
						.write((project) =>
							receipts
								.processStarted(RUNNER, hello.querySeq ?? 0, reattached, false)
								.pipe(
									Effect.flatMap((events) => store.appendBatch(events)),
									Effect.flatMap(project),
								),
						)
						.pipe(
							Effect.mapError((cause) => runnerFailure("start", cause)),
							Effect.asVoid,
						),
				emit: (output) =>
					output.type === "event"
						? authority
								.guarded(
									grant,
									{ kind: "output" },
									ingestion
										.ingest(output.event)
										.pipe(
											Effect.mapError((cause) =>
												runnerFailure("ingest", cause),
											),
										),
								)
								.pipe(Effect.as({}))
						: Effect.succeed({}),
				onClose: () => {},
			});
		}),
	);

describe("an older runner build (hyx7k.14)", () => {
	let directory: string;
	let runner: Awaited<ReturnType<typeof olderRunner>>;
	let daemon: ReturnType<typeof openDaemon>;

	beforeEach(async () => {
		directory = mkdtempSync(join(tmpdir(), "older-runner-"));
		runner = await olderRunner(directory);
		daemon = openDaemon(directory);
		const children = outputs.flatMap((output) =>
			output.type === "ensure-subagent-session"
				? [output.input.childSessionId]
				: [],
		);
		await daemon.runPromise(
			Effect.gen(function* () {
				const store = yield* EventStoreEffectTag;
				const commit = yield* makeCommitAndSignal;
				yield* commit.write((project) =>
					store
						.appendBatch(
							[SESSION, ...children].map((id) =>
								makeSessionCreatedEvent(id, { provider: "claude" }),
							),
						)
						.pipe(Effect.flatMap(project)),
				);
			}),
		);
		await attach(daemon, directory, runner.socketPath, false);
	});
	afterEach(async () => {
		await runner.close();
		await daemon.dispose();
		rmSync(directory, { recursive: true, force: true });
	});

	/** Every output is acknowledged: a refused one fails here with the daemon's reason. */
	const report = (said: readonly SessionOutput[]) =>
		Effect.runPromise(
			Effect.forEach(said, (output) => runner.spool.emit(output)).pipe(
				Effect.andThen(runner.spool.drainEffect()),
			),
		);
	const restartDaemon = async () => {
		await daemon.dispose();
		daemon = openDaemon(directory);
		await attach(daemon, directory, runner.socketPath, true);
	};
	const read = async () => {
		const view = await daemon.runPromise(loadLedgerView(SESSION));
		return {
			tasks: view?.tasks.tag,
			taskRuns: view?.taskRuns ?? [],
			mayAct: view?.anythingMayAct,
		};
	};

	it("takes its whole recorded run, and no task run comes of it", async () => {
		await report(outputs);
		expect(await read()).toEqual({
			tasks: "none",
			taskRuns: [],
			mayAct: false,
		});
	});

	it("has its lists stored without what they show: only facts about each task (hyx7k.5)", async () => {
		await report(outputs);
		const stored = await daemon.runPromise(
			Effect.flatMap(
				SqlClient.SqlClient,
				(sql) => sql<{ data: string }>`
					SELECT data FROM events WHERE type = 'evidence.tasks_snapshot'`,
			),
		);
		const tasks = stored.flatMap(({ data }) => JSON.parse(data).tasks);
		expect(JSON.stringify(outputs)).toContain('"childSessionId"');
		expect(new Set(tasks.flatMap(Object.keys))).toEqual(
			new Set(["key", "taskType", "description", "ambient"]),
		);
	});

	it("is not retired while a task of its is live, before and after a daemon restart", async () => {
		const live = { tasks: "unknown", taskRuns: [], mayAct: true };
		await report(outputs.slice(0, allEnded));
		expect(await read()).toEqual(live);
		await restartDaemon();
		expect(await read()).toEqual(live);
	});

	it("is retired once idle, though its tasks ended while the daemon was away", async () => {
		await report(outputs.slice(0, allEnded));
		await restartDaemon();
		await report(outputs.slice(allEnded));
		expect(await read()).toEqual({
			tasks: "none",
			taskRuns: [],
			mayAct: false,
		});
	});

	it("is retired once its next turn repeats its empty list to a restarted daemon", async () => {
		await report(outputs);
		await restartDaemon();
		// Accepted: until it lists again Conduit cannot know, so it keeps the runner.
		expect(await read()).toEqual({
			tasks: "unknown",
			taskRuns: [],
			mayAct: true,
		});
		await report(outputs.slice(allEnded, allEnded + 1));
		expect(await read()).toEqual({
			tasks: "none",
			taskRuns: [],
			mayAct: false,
		});
	});
});
