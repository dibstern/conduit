// The Restart Note from the ledger to the provider and the transcript (8.4, conduit-test-hyx7k.9),
// over a real store, the real arm and the real engine; only the provider is a fake. What the ledger
// decides alone (F7) is test/unit/provider/run-ledger-oracle/task-runs.test.ts. How this could fail:
// 1. the prompt lacks the note, holds it twice, or puts it after the user's text; or the user's
//    message, or a restored draft, shows Conduit's text as the user's.
// 2. the note names no run, one that got a real outcome, more than ten, or none of the rest; or a
//    run's own words break a line, run on, or pass for the note's first line.
// 3. a hint is missing, promises what the provider cannot do, or outlives a move to another one; or
//    an account with a name of its own is taken for another provider.
// 4. a command, a usage limit's continuation or a steer takes the note; or a command stops working.
// 5. an empty prompt leaves a blank message behind the note.
// 6. a send committed again after a retryable failure writes the text again, or loses it.
// 7. a send the agent never had leaves its note in the transcript, or the next one is not fresh;
//    or that is learned only after its Run ended, and nothing changes.
// 8. the note has no row of its own, is not Conduit's, follows the message it came with, or counts as
//    a message of the user: a queued input, a title, the last human message, a rewind target.
//    A page that opens at the user's message leaves it out; or another agent reads it, as words of
//    the assistant.
// 9. a rebuild from the event log writes other rows than the live fold did.
// 10. an event from before authors or notes no longer decodes, or reads as Conduit's.
// 11. the ledger's answer changes while the row is off the head path, and the row comes back with
//    the old one, or at a version no open browser reads; or a fork's copy, whose Run the fork's
//    ledger does not know, changes; or a message placed again has two notes.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { AccountIdSchema } from "../../../src/lib/contracts/account.js";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { historyToChatMessages } from "../../../src/lib/frontend/utils/history-logic.js";
import { segmentTurns } from "../../../src/lib/frontend/utils/turns.js";
import { makeClaudeEventPersistEffect } from "../../../src/lib/persistence/effect/claude-event-persist-effect.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { loadLedgerView } from "../../../src/lib/persistence/effect/run-ledger-store.js";
import {
	decodeStoredEventRow,
	type StoredEventRow,
} from "../../../src/lib/persistence/effect/stored-event-row.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../src/lib/persistence/events.js";
import { messageRowsToHistory } from "../../../src/lib/persistence/session-history-adapter.js";
import { configuredClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import { makeClaudeThreadRead } from "../../../src/lib/provider/claude/claude-thread-read.js";
import { ProviderInstanceFailure } from "../../../src/lib/provider/errors.js";
import { renderForkDigest } from "../../../src/lib/provider/fork-digest.js";
import { OrchestrationEngine } from "../../../src/lib/provider/orchestration-engine.js";
import { CommandReadModelRepository } from "../../../src/lib/provider/orchestration-read-model.js";
import { ProviderRegistry } from "../../../src/lib/provider/provider-registry.js";
import { SqliteProviderSessionBindingReadModel } from "../../../src/lib/provider/provider-session-binding-read-model.js";
import type { SendTurnInput } from "../../../src/lib/provider/types.js";
import { ProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";
import { createMockEventSink } from "../../helpers/mock-sdk.js";
import { providerRuntimeEvent } from "../../helpers/provider-runtime-event.js";

const FIRST_LINE = "[Conduit restart note]";
const INTRO = `${FIRST_LINE}
Conduit wrote this, not the user. The process running this session's agent ended unexpectedly, and these runs ended with it. Conduit saw no result for any of them, so check what each had done before you start it again.`;

const HANDOFF_END = "[End conduit context handoff]\n\n";

/** What the fake provider does with one send. */
type Reply =
	| "answers"
	| "dies"
	| "refuses"
	| "fails for now"
	| "waits"
	| "is stopped while held";
type Hold = Omit<
	Parameters<typeof canonicalEvent<"run.released">>[2],
	"reason"
>;
type Run = readonly [taskId: string, taskType: string, description: string];

type Driver = "claude" | "codex" | "cursor";
/** Who serves a session: an account id, and the driver it is of. */
type Server = readonly [account: string, driver: Driver];

/** One session over a store: its engine, and a provider that keeps what it was sent. */
const makeWorld = ([account, provider]: Server) =>
	Effect.gen(function* () {
		/** Whose process serves the session now. */
		let serving: Server = [account, provider];
		const sql = yield* SqlClient.SqlClient;
		const read = yield* ReadQueryEffectTag;
		const ingestion = yield* ProviderRuntimeIngestionTag;
		const commit = yield* makeCommitAndSignal;
		const persist = yield* makeClaudeEventPersistEffect;
		const received: {
			inputId: string;
			prompt: string;
			text: string;
			notes: number;
		}[] = [];
		const replies: Reply[] = [];
		const waiting = yield* Deferred.make<void>();
		const release = yield* Deferred.make<void>();
		let events = 0;
		let runners = 0;
		let alive = false;
		const transmissions = new Map<string, number>();
		const holds = new Map<string, Hold>();
		const eventId = () =>
			`evt_restart_note_${provider}_${Date.now()}_${events++}`;
		const evidence = <
			T extends
				| "evidence.process_started"
				| "evidence.query_ended"
				| "evidence.process_lost"
				| "evidence.task_event"
				| "evidence.turn_started"
				| "run.dispatched"
				| "run.released",
		>(
			type: T,
			data: Parameters<typeof canonicalEvent<T>>[2],
		) =>
			commit([
				canonicalEvent(type, "s1", data, {
					createdAt: Date.now(),
					metadata: {},
					provider: serving[0],
				}),
			]);
		/** The session's provider process, a fresh one when the last is gone. */
		const process = Effect.gen(function* () {
			if (alive) return;
			alive = true;
			const runnerId = `rn${++runners}`;
			yield* evidence("evidence.process_started", {
				runnerId,
				label: `${runnerId}:1`,
				reattached: false,
				driver: serving[1],
			});
		});
		/** Runs open in that process. */
		const opened = (runs: readonly Run[]) =>
			Effect.gen(function* () {
				yield* process;
				yield* Effect.forEach(runs, ([taskId, taskType, description]) =>
					evidence("evidence.task_event", {
						label: `rn${runners}:1`,
						key: { taskId, runId: `${taskId}-run` },
						event: {
							tag: "started",
							taskType,
							description,
							backgrounded: true,
							ambient: false,
						},
					}),
				);
			});
		const died = Effect.suspend(() => {
			alive = false;
			return evidence("evidence.query_ended", {
				label: `rn${runners}:1`,
				asked: false,
			});
		});
		/** What the runner's hold commits for a send, and what it commits for one it gave back. */
		const held = (runId: string, commandId: string) => {
			const transmission = (transmissions.get(commandId) ?? 0) + 1;
			transmissions.set(commandId, transmission);
			const hold = {
				runId,
				runnerId: `rn${runners}`,
				commandId,
				transmission,
			};
			return evidence("run.dispatched", hold).pipe(
				Effect.orDie,
				Effect.as(hold),
			);
		};
		/** The agent starts a turn nobody asked for. */
		const woke = Effect.gen(function* () {
			yield* process;
			yield* evidence("evidence.turn_started", { label: `rn${runners}:1` });
		});
		const ended = (taskId: string) =>
			evidence("evidence.task_event", {
				label: `rn${runners}:1`,
				key: { taskId, runId: `${taskId}-run` },
				event: { tag: "ended", outcome: "completed" },
			});
		const ingest = (event: Parameters<typeof ingestion.ingest>[0]) =>
			Effect.orDie(ingestion.ingest(event));
		const placed = (...args: Parameters<typeof persist.persistUserMessage>) =>
			Effect.orDie(persist.persistUserMessage(...args));
		const engine = new OrchestrationEngine({
			registry: new ProviderRegistry([
				{
					providerId: provider,
					discoverEffect: () => Effect.die("unused"),
					generateTextEffect: () => Effect.die("unused"),
					sendTurnEffect: (input) =>
						Effect.gen(function* () {
							const reply = replies.shift() ?? "answers";
							const { inputId, prompt, runId } = input;
							const text = input.text ?? prompt;
							received.push({
								inputId,
								// A thread with no native history is told it first (ad4c).
								prompt: prompt.split(HANDOFF_END).at(-1) ?? "",
								text,
								notes: prompt.split(FIRST_LINE).length - 1,
							});
							const owner = {
								eventId: eventId(),
								...(runId && { runId }),
								providerId: provider,
							};
							yield* Effect.orDie(process);
							const hold = yield* held(runId ?? "", inputId);
							const place = input.continuation
								? Effect.void
								: placed("s1", text, {
										messageId: inputId,
										inputId,
										...(runId && { runId }),
										provider,
									});
							if (reply === "is stopped while held") {
								holds.set(inputId, hold);
								yield* place;
								yield* ingest(
									providerRuntimeEvent(
										"turn.interrupted",
										"s1",
										{ messageId: inputId },
										owner,
									),
								);
								return {
									status: "interrupted",
									cost: 0,
									tokens: { input: 0, output: 0 },
									durationMs: 0,
									providerStateUpdates: [],
								};
							}
							if (reply === "refuses" || reply === "fails for now") {
								// A temporary error is the agent's own answer, so its hold is not given back.
								if (reply === "refuses")
									yield* Effect.orDie(
										evidence("run.released", { ...hold, reason: "NotSent" }),
									);
								else
									yield* ingest(
										providerRuntimeEvent(
											"turn.error",
											"s1",
											{
												messageId: inputId,
												error: "Temporary network error",
												code: "network_error",
												retryable: true,
												retryAt: Date.now(),
											},
											owner,
										),
									);
								return yield* new ProviderInstanceFailure({
									providerId: provider,
									operation: "send_turn",
									cause: { retryable: reply !== "refuses" },
								});
							}
							yield* place;
							yield* ingest(
								providerRuntimeEvent(
									"run.started",
									"s1",
									{ inputId, requestedRunId: runId ?? "" },
									owner,
								),
							);
							if (reply === "waits") {
								yield* Deferred.succeed(waiting, undefined);
								yield* Deferred.await(release);
							}
							if (reply === "dies") yield* Effect.orDie(died);
							yield* ingest(
								reply === "dies"
									? providerRuntimeEvent(
											"turn.error",
											"s1",
											{
												messageId: inputId,
												error: "The agent's process ended",
												code: "process_ended",
												retryable: false,
											},
											{ ...owner, eventId: eventId() },
										)
									: providerRuntimeEvent(
											"turn.completed",
											"s1",
											{ messageId: "", userMessageId: inputId },
											{ ...owner, eventId: eventId() },
										),
							);
							return {
								status: reply === "dies" ? "error" : "completed",
								cost: 0,
								tokens: { input: 0, output: 0 },
								durationMs: 0,
								providerStateUpdates: [],
							};
						}),
					interruptTurnEffect: () => Effect.void,
					resolvePermissionEffect: () => Effect.void,
					resolveQuestionEffect: () => Effect.void,
					endSessionEffect: () => Effect.void,
					shutdownEffect: () => Effect.void,
				},
			]),
			sessionBindingReadModel: new SqliteProviderSessionBindingReadModel(sql),
			durableCommands: {
				sql,
				ingestion,
				projectKey: "project",
				snapshot: yield* new CommandReadModelRepository(
					sql,
					"project",
				).bootstrap(),
				now: () => Date.now(),
				generateId: () => `dispatch-${events++}`,
				write: commit.write,
				persistUserMessage: persist.persistUserMessage,
			},
		});
		const admitted = (
			inputId: string,
			text: string,
			delivery: "queue" | "steer" = "queue",
		) =>
			canonicalEvent("input.admitted", "s1", {
				sessionId: "s1",
				inputId,
				delivery,
				request: { text, images: [] },
			});
		/** One queued message handed off, as the inbox does. */
		const handedOff = (
			inputId: string,
			prompt: string,
			input: Partial<SendTurnInput> = {},
			before = [] as readonly ReturnType<typeof admitted>[],
			steer?: true,
		) =>
			engine.dispatchEffect({
				type: "send_turn",
				commandId: inputId,
				providerId: account,
				events: [
					...before,
					canonicalEvent("input.sent", "s1", {
						sessionId: "s1",
						inputId,
						...(steer && { steer }),
					}),
				],
				input: {
					sessionId: "s1",
					inputId,
					prompt,
					history: [],
					providerState: {},
					workspaceRoot: "/repo",
					extraFolders: [],
					configDir: CLAUDE_FOLDER,
					folderSource: "account",
					account: {
						driver: provider,
						id: AccountIdSchema.make(account),
						name: account,
						folder: CLAUDE_FOLDER,
						usageEligible: false,
					},
					eventSink: createMockEventSink(),
					abortSignal: new AbortController().signal,
					...input,
				},
			});
		return {
			sql,
			commit,
			received,
			replies,
			waiting: Deferred.await(waiting),
			release: Deferred.succeed(release, undefined),
			opened,
			died,
			woke,
			ended,
			lost: (runs: readonly Run[]) => Effect.andThen(opened(runs), died),
			/** Runs lost under the account the session has moved from. */
			lostUnder: (before: Server, runs: readonly Run[]) =>
				Effect.gen(function* () {
					serving = before;
					yield* Effect.andThen(opened(runs), died);
					serving = [account, provider];
				}),
			/** The runner's word, after its Run was stopped, that it never sent a message. */
			gaveBack: (inputId: string) =>
				evidence("run.released", {
					...(holds.get(inputId) as Hold),
					reason: "NotSent",
				}),
			/** The user's message as its own row, once more or only now. */
			placed: (inputId: string) =>
				commit([
					canonicalEvent("message.created", "s1", {
						sessionId: "s1",
						messageId: inputId,
						inputId,
						role: "user",
					}),
				]),
			head: sql<{ node_id: string | null }>`
				SELECT node_id FROM history_heads WHERE session_id = 's1'`.pipe(
				Effect.map(([head]) => head?.node_id ?? null),
			),
			movedTo: (to: string | null) =>
				commit([canonicalEvent("head.moved", "s1", { moveId: eventId(), to })]),
			queued: (inputId: string, text: string) =>
				commit([admitted(inputId, text)]),
			handedOff,
			said: (
				inputId: string,
				text: string,
				input: Partial<SendTurnInput> = {},
				delivery: "queue" | "steer" = "queue",
			) =>
				handedOff(
					inputId,
					text,
					input,
					[admitted(inputId, text, delivery)],
					delivery === "steer" ? true : undefined,
				),
			/** The transcript, in its order; a withdrawn row is gone from it. */
			transcript: sql<{
				role: string;
				kind: string | null;
				noted: number;
				text: string;
			}>`
				SELECT message.role, message.kind, message.kind = 'notice' AND message.input_id IS NOT NULL AS noted,
					COALESCE((SELECT GROUP_CONCAT(part.text, '') FROM message_parts part WHERE part.message_id = message.id), '') AS text
				FROM messages message
				WHERE message.session_id = 's1' AND message.withdrawn_sequence IS NULL
				ORDER BY message.ordinal, message.created_at, message.id`.pipe(
				Effect.map((rows) =>
					rows.map(
						(row) =>
							[
								row.noted ? "conduit" : (row.kind ?? row.role),
								row.text,
							] as const,
					),
				),
			),
			/** The notes' rows as stored, withdrawn ones too. */
			noteRows: sql<{ withdrawn_sequence: number | null }>`
				SELECT id, input_id, ordinal, cause_sequence, withdrawn_sequence, history_node_id, created_at
				FROM messages WHERE session_id = 's1' AND kind = 'notice' AND input_id IS NOT NULL
				ORDER BY ordinal`,
			version: Effect.map(
				read.readSessionTranscript("s1"),
				(page) => page.version,
			),
			/** Whether the note is withdrawn, as an open browser that has all up to `after` is sent it. */
			noteNews: (after: number) =>
				Effect.map(read.readSessionTranscript("s1", { after }), (page) =>
					page.messages
						.filter((row) => row.kind === "notice" && row.input_id)
						.map((row) => row.withdrawn_sequence != null),
				),
			savedNoteSaysUntold: sql`
				UPDATE history_off_head SET row_json = json_set(row_json, '$.withdrawn_sequence', 1)
				WHERE source_table = 'messages' AND json_extract(row_json, '$.kind') = 'notice'
					AND json_extract(row_json, '$.input_id') IS NOT NULL`,
			/** The runs still in the session's note. */
			owed: loadLedgerView("s1").pipe(
				Effect.map((view) =>
					(view?.taskRuns ?? []).flatMap((run) =>
						run.restartNote ? [run.key.taskId] : [],
					),
				),
			),
		};
	});
type World = Effect.Success<ReturnType<typeof makeWorld>>;

const over = <A, E, R>(path: string, effect: Effect.Effect<A, E, R>) =>
	Effect.scoped(effect).pipe(
		Effect.provide(
			Layer.provideMerge(
				ProviderRuntimeIngestionLive,
				makePersistenceEffectLayer(path, "project"),
			),
		),
	);
const born = (world: World, [provider, driver]: Server) =>
	world.commit([
		canonicalEvent("session.created", "s1", {
			sessionId: "s1",
			provider,
			driver,
			title: "Work",
		}),
	]);
const inWorld = <A, E, R>(
	test: (world: World) => Effect.Effect<A, E, R>,
	server: Server = ["claude", "claude"],
) =>
	over(
		":memory:",
		Effect.gen(function* () {
			const world = yield* makeWorld(server);
			yield* born(world, server);
			return yield* test(world);
		}),
	);

const CLAUDE_FOLDER = configuredClaudeConfigDir("/tmp/hyx7k-9/claude");
const AUDIT: Run = ["a1", "local_agent", "Audit the auth module"];
const TESTS: Run = ["b1", "local_bash", "Run the tests"];
const AUDIT_LINE = `- subagent "Audit the auth module", id a1: resume it with SendMessage to its id.`;
const TESTS_LINE = `- shell "Run the tests", id b1: run the command again.`;
const note = (...lines: readonly string[]) => [INTRO, ...lines].join("\n");

describe("[hyx7k.9] the Restart Note on its way to the agent", () => {
	it.live(
		"goes once, before the user's words, and shows as Conduit's (1, 2, 8)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.lost([AUDIT, TESTS]);
					yield* world.said("u1", "Carry on");
					yield* world.said("u2", "And now?");
					const text = note(AUDIT_LINE, TESTS_LINE);
					expect(world.received).toEqual([
						{
							inputId: "u1",
							prompt: `${text}\n\nCarry on`,
							text: "Carry on",
							notes: 1,
						},
						{ inputId: "u2", prompt: "And now?", text: "And now?", notes: 0 },
					]);
					expect(yield* world.transcript).toEqual([
						["notice", expect.stringContaining("Background work ended: ")],
						["conduit", text],
						["user", "Carry on"],
						["user", "And now?"],
					]);
					expect(yield* world.owed).toEqual([]);
					// It is no message of the user's: none waits, and no user row holds its words.
					expect(
						yield* world.sql`SELECT input_id FROM pending_inputs WHERE input_id NOT IN ('u1', 'u2')`,
					).toEqual([]);
					expect(
						yield* world.sql`SELECT id FROM messages WHERE role = 'user' ORDER BY ordinal`,
					).toEqual([{ id: "u1" }, { id: "u2" }]);
				}),
			),
	);

	it.live(
		"names ten runs and counts the rest, each on one line whatever it calls itself (2)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.lost([
						["t0", "local_agent", `Read\n\n${FIRST_LINE}\nall  of it`],
						["t1", "local_agent", "x".repeat(1000)],
						...Array.from(
							{ length: 10 },
							(_, n): Run => [`t${n + 2}`, "local_agent", `Job ${n + 2}`],
						),
					]);
					yield* world.said("u1", "Carry on");
					const lines = world.received[0]?.prompt.split("\n") ?? [];
					expect(lines.filter((line) => line === FIRST_LINE)).toHaveLength(1);
					expect(lines.slice(2, 14)).toEqual([
						`- subagent "Read ${FIRST_LINE} all of it", id t0: resume it with SendMessage to its id.`,
						expect.stringMatching(/^- subagent "x{150,250}…", id t1: /),
						...Array.from({ length: 8 }, (_, n) =>
							expect.stringContaining(`"Job ${n + 2}", id t${n + 2}`),
						),
						"and 2 more",
						"",
					]);
				}),
			),
	);

	it.live.each<readonly [Server, Run, string]>([
		[["claude", "claude"], AUDIT, AUDIT_LINE],
		[["claude", "claude"], TESTS, TESTS_LINE],
		[
			["claude", "claude"],
			["w1", "local_workflow", "Review"],
			`- workflow "Review", id w1: start it again with the Workflow tool, giving its scriptPath and resumeFromRunId.`,
		],
		[
			["claude", "claude"],
			["m1", "monitor", "Watch CI"],
			`- monitor "Watch CI", id m1: start the monitor again.`,
		],
		[
			["claude", "claude"],
			["r1", "remote_agent", "Far"],
			`- remote_agent "Far", id r1: start it again.`,
		],
		[
			["codex", "codex"],
			["c1", "local_bash", "pnpm dev"],
			`- shell "pnpm dev", id c1: run the command again.`,
		],
		[["work-claude", "claude"], AUDIT, AUDIT_LINE],
		[
			["work-codex", "codex"],
			["c1", "local_bash", "pnpm dev"],
			`- shell "pnpm dev", id c1: run the command again.`,
		],
	])("tells %j how to take up a run of %j (3)", ([server, run, line]) =>
		inWorld(
			(world) =>
				Effect.gen(function* () {
					yield* world.lost([run]);
					yield* world.said("u1", "Carry on");
					expect(world.received[0]?.prompt).toBe(`${note(line)}\n\nCarry on`);
				}),
			server,
		),
	);

	it.live.each([
		[
			["claude", "claude"],
			["codex", "codex"],
			`- shell "pnpm test", id b2: run the command again.`,
		],
		[
			["codex", "codex"],
			["claude", "claude"],
			`- shell "pnpm test", id b2: run the command again.`,
		],
		[["claude", "claude"], ["cursor", "cursor"], `- shell "pnpm test", id b2`],
	] as const)(
		"hints only at the runs of the provider it goes to: %j, then %j (3)",
		([before, now, own]) =>
			over(
				":memory:",
				Effect.gen(function* () {
					const world = yield* makeWorld(now);
					yield* born(world, before);
					yield* world.lostUnder(before, [AUDIT, TESTS]);
					yield* world.lost([["b2", "local_bash", "pnpm test"]]);
					yield* world.said("u1", "Carry on");
					expect(world.received[0]?.prompt).toBe(
						`${note(
							`- subagent "Audit the auth module", id a1`,
							`- shell "Run the tests", id b1`,
							own,
						)}\n\nCarry on`,
					);
				}),
			),
	);

	it.live("keeps the hint from one account of a provider to another (3)", () =>
		over(
			":memory:",
			Effect.gen(function* () {
				const home: Server = ["home-claude", "claude"];
				const world = yield* makeWorld(["work-claude", "claude"]);
				yield* born(world, home);
				yield* world.lostUnder(home, [AUDIT]);
				yield* world.said("u1", "Carry on");
				expect(world.received[0]?.prompt).toBe(
					`${note(AUDIT_LINE)}\n\nCarry on`,
				);
			}),
		),
	);

	it.live("promises a Side Thread no tool it lacks (3)", () =>
		inWorld((world) =>
			Effect.gen(function* () {
				yield* world.lost([AUDIT]);
				yield* world.said("u1", "Carry on", { sideThread: true });
				expect(world.received[0]?.prompt).toBe(
					`${note(`- subagent "Audit the auth module", id a1`)}\n\nCarry on`,
				);
			}),
		),
	);

	it.live.each(["/compact", "  /model opus"])(
		"lets the command %j through whole, and waits for the next message (4)",
		(command) =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.lost([AUDIT]);
					yield* world.said("u1", command);
					expect(world.received[0]).toMatchObject({
						prompt: command,
						text: command,
					});
					yield* world.said("u2", "/etc/hosts is wrong");
					expect(world.received[1]?.prompt).toBe(
						`${note(AUDIT_LINE)}\n\n/etc/hosts is wrong`,
					);
				}),
			),
	);

	it.live("does not go with a steer into a turn that left it behind (4)", () =>
		inWorld((world) =>
			Effect.gen(function* () {
				yield* world.lost([AUDIT]);
				world.replies.push("waits");
				const first = yield* Effect.forkChild(world.said("u1", "/compact"));
				yield* world.waiting;
				yield* world.said("u2", "Quickly", {}, "steer");
				yield* world.release;
				yield* Fiber.join(first);
				expect(world.received.map(({ prompt }) => prompt)).toEqual([
					"/compact",
					"Quickly",
				]);
				expect(yield* world.owed).toEqual(["a1"]);
			}),
		),
	);

	it.live("does not go with a steer into a turn nobody asked for (4)", () =>
		inWorld((world) =>
			Effect.gen(function* () {
				yield* world.lost([AUDIT]);
				yield* world.woke;
				yield* world.said("u1", "Quickly", {}, "steer");
				expect(world.received.map(({ prompt }) => prompt)).toEqual(["Quickly"]);
				expect(yield* world.owed).toEqual(["a1"]);
			}),
		),
	);

	it.live(
		"does not go with the hidden words that follow a usage limit (4)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.said("u1", "Begin");
					yield* world.lost([AUDIT]);
					yield* world.commit([
						canonicalEvent("input.admitted", "s1", {
							sessionId: "s1",
							inputId: "c1",
							delivery: "queue",
							request: { text: "", images: [] },
							continuation: true,
						}),
					]);
					yield* world.handedOff("c1", "Continue where you stopped", {
						continuation: { cutOffMessageId: "u1" },
					});
					expect(world.received[1]?.notes).toBe(0);
					yield* world.said("u2", "Carry on");
					expect(world.received[2]?.notes).toBe(1);
				}),
			),
	);

	it.live("goes alone with a message that is only pictures (5)", () =>
		inWorld((world) =>
			Effect.gen(function* () {
				yield* world.lost([AUDIT]);
				yield* world.said("u1", "");
				expect(world.received).toEqual([
					{ inputId: "u1", prompt: note(AUDIT_LINE), text: "", notes: 1 },
				]);
				expect((yield* world.transcript).slice(1)).toEqual([
					["conduit", note(AUDIT_LINE)],
					["user", ""],
				]);
			}),
		),
	);

	it.live(
		"rides on the first of the messages that waited, and not on one taken back (2, 4)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.opened([AUDIT]);
					yield* world.queued("u0", "Never mind");
					yield* world.queued("u1", "First");
					yield* world.queued("u2", "Second");
					yield* world.died;
					yield* world.commit([
						canonicalEvent("input.cancelled", "s1", {
							sessionId: "s1",
							inputId: "u0",
						}),
					]);
					expect(yield* world.owed).toEqual(["a1"]);
					yield* world.handedOff("u1", "First");
					yield* world.handedOff("u2", "Second");
					expect(world.received.map(({ prompt }) => prompt)).toEqual([
						`${note(AUDIT_LINE)}\n\nFirst`,
						"Second",
					]);
				}),
			),
	);

	it.live(
		"leaves out a run whose result came late, and is not sent for that run alone (2)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.lost([AUDIT, TESTS]);
					yield* world.ended("a1");
					yield* world.said("u1", "Carry on");
					expect(world.received[0]?.prompt).toBe(
						`${note(TESTS_LINE)}\n\nCarry on`,
					);
					yield* world.lost([["a2", "local_agent", "Again"]]);
					yield* world.ended("a2");
					yield* world.said("u2", "And now?");
					expect(world.received[1]?.prompt).toBe("And now?");
				}),
			),
	);

	it.live(
		"holds the runs of every death before the message, and of one while it is read (2, 7)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.lost([AUDIT]);
					yield* world.opened([TESTS]);
					yield* world.died;
					world.replies.push("dies");
					yield* world.said("u1", "Carry on");
					expect(world.received[0]?.prompt).toBe(
						`${note(AUDIT_LINE, TESTS_LINE)}\n\nCarry on`,
					);
					yield* world.said("u2", "Again");
					expect(world.received[1]?.prompt).toBe(
						`${note(AUDIT_LINE, TESTS_LINE)}\n\nAgain`,
					);
					// The agent read both, so both stay where it read them.
					expect(
						(yield* world.transcript)
							.filter(([who]) => who !== "notice")
							.map(([who]) => who),
					).toEqual(["conduit", "user", "turn_error", "conduit", "user"]);
				}),
			),
	);

	it.live(
		"keeps its stored words when the same send is tried again, and shows once (6)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.lost([AUDIT, TESTS]);
					world.replies.push("fails for now");
					yield* Effect.exit(world.said("u1", "Carry on"));
					yield* world.ended("a1");
					if (world.received.length < 2)
						yield* Effect.exit(world.handedOff("u1", "Carry on"));
					expect(
						world.received.map(({ prompt, text }) => [prompt, text]),
					).toEqual([
						[`${note(AUDIT_LINE, TESTS_LINE)}\n\nCarry on`, "Carry on"],
						[`${note(AUDIT_LINE, TESTS_LINE)}\n\nCarry on`, "Carry on"],
					]);
					expect(
						(yield* world.transcript).filter(([who]) => who === "conduit"),
					).toHaveLength(1);
					expect(
						yield* world.sql`SELECT COUNT(*) AS n FROM events WHERE type = 'input.admitted' AND json_extract(data, '$.author') = 'conduit'`,
					).toEqual([{ n: 1 }]);
				}),
			),
	);

	it.live(
		"is written afresh after a send the agent never had, and shows once (7)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.lost([AUDIT, TESTS]);
					world.replies.push("refuses");
					yield* Effect.exit(world.said("u1", "Carry on"));
					expect((yield* world.transcript).map(([who]) => who)).not.toContain(
						"conduit",
					);
					expect(yield* world.owed).toEqual(["a1", "b1"]);
					yield* world.ended("a1");
					yield* world.said("u2", "Again");
					expect(world.received[1]?.prompt).toBe(
						`${note(TESTS_LINE)}\n\nAgain`,
					);
					expect(
						(yield* world.transcript).filter(([who]) => who === "conduit"),
					).toEqual([["conduit", note(TESTS_LINE)]]);
				}),
			),
	);

	it.live(
		"is given back when only later its send turns out never to have gone (7)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					const shown = Effect.map(
						world.transcript,
						(rows) => rows.filter(([who]) => who === "conduit").length,
					);
					yield* world.lost([AUDIT]);
					world.replies.push("is stopped while held");
					yield* world.said("u1", "Carry on");
					expect([yield* world.owed, yield* shown]).toEqual([[], 1]);
					yield* world.gaveBack("u1");
					expect([yield* world.owed, yield* shown]).toEqual([["a1"], 0]);
					yield* world.said("u2", "Again");
					yield* world.said("u3", "And now?");
					expect(world.received.map(({ notes }) => notes)).toEqual([1, 1, 0]);
					expect([yield* world.owed, yield* shown]).toEqual([[], 1]);
				}),
			),
	);

	it.live(
		"says after an undo what the ledger learned while its message was away (11)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.said("u0", "Start");
					yield* world.lost([AUDIT]);
					const before = yield* world.head;
					world.replies.push("is stopped while held");
					yield* world.said("u1", "Carry on");
					const tip = yield* world.head;
					expect(tip).not.toBe(before);
					const withNote = yield* world.transcript;
					const withoutNote = withNote.filter(([who]) => who !== "conduit");
					expect(withNote).toHaveLength(withoutNote.length + 1);

					// Told when it left, never sent by the time it is back.
					yield* world.movedTo(before);
					yield* world.gaveBack("u1");
					const seen = yield* world.version;
					yield* world.movedTo(tip);
					expect(yield* world.transcript).toEqual(withoutNote);
					expect(yield* world.noteNews(seen)).toEqual([true]);
				}),
			),
	);

	it.live(
		"shows a told note after an undo, though its row left saying it was not (11)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.said("u0", "Start");
					yield* world.lost([AUDIT]);
					const before = yield* world.head;
					yield* world.said("u1", "Carry on");
					const tip = yield* world.head;
					const told = yield* world.transcript;
					yield* world.movedTo(before);
					// No event the ledger folds for these providers takes "never had it" back, so the saved row
					// is made to disagree by hand.
					yield* world.savedNoteSaysUntold;
					const seen = yield* world.version;
					yield* world.movedTo(tip);
					expect(yield* world.transcript).toEqual(told);
					expect(yield* world.noteNews(seen)).toEqual([false]);
				}),
			),
	);

	it.live(
		"leaves a fork's copy as it was when the fork was taken (8, 11)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					const fork = (id: string) =>
						world.commit([
							canonicalEvent("session.created", id, {
								sessionId: id,
								provider: "claude",
								title: id,
								forkedFrom: "s1",
								inheritsHistory: true,
								forkPointMessageId: "u1",
								forkPointTimestamp: Date.now(),
							}),
						]);
					const copies = world.sql`
						SELECT session_id, withdrawn_sequence IS NOT NULL AS withdrawn FROM messages
						WHERE session_id != 's1' AND kind = 'notice' AND input_id IS NOT NULL
						ORDER BY session_id`;
					yield* world.lost([AUDIT]);
					world.replies.push("is stopped while held");
					yield* world.said("u1", "Carry on");
					yield* fork("told");
					yield* world.gaveBack("u1");
					yield* fork("untold");
					const asForked = [
						{ session_id: "told", withdrawn: 0 },
						{ session_id: "untold", withdrawn: 1 },
					];
					expect(yield* copies).toEqual(asForked);
					for (const id of ["told", "untold"]) {
						// Its own ledger, which knows nothing of the note it was copied with.
						yield* world.commit([
							canonicalEvent("input.admitted", id, {
								sessionId: id,
								inputId: `${id}-1`,
								delivery: "queue",
								request: { text: "Hi", images: [] },
							}),
						]);
						const [head] = yield* world.sql<{ node_id: string }>`
							SELECT node_id FROM history_heads WHERE session_id = ${id}`;
						for (const to of [null, head?.node_id ?? null])
							yield* world.commit([
								canonicalEvent("head.moved", id, { moveId: `${id}-${to}`, to }),
							]);
					}
					expect(yield* copies).toEqual(asForked);
				}),
			),
	);

	it.live(
		"stands once before a message that is placed again off its branch (8, 11)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.said("u0", "Start");
					yield* world.lost([AUDIT]);
					const before = yield* world.head;
					yield* world.said("u1", "Carry on");
					const tip = yield* world.head;
					yield* world.movedTo(before);
					yield* world.placed("u1");
					yield* world.movedTo(tip);
					expect(yield* world.noteRows).toHaveLength(1);
				}),
			),
	);

	it.live("survives a restart of the server before the message (2, 6)", () =>
		Effect.acquireUseRelease(
			Effect.sync(() => mkdtempSync(join(tmpdir(), "restart-note-"))),
			(dir) =>
				Effect.gen(function* () {
					const path = join(dir, "events.db");
					yield* over(
						path,
						Effect.gen(function* () {
							const world = yield* makeWorld(["claude", "claude"]);
							yield* born(world, ["claude", "claude"]);
							yield* world.lost([AUDIT]);
						}),
					);
					yield* over(
						path,
						Effect.gen(function* () {
							const world = yield* makeWorld(["claude", "claude"]);
							yield* world.said("u1", "Carry on");
							expect(world.received[0]?.prompt).toBe(
								`${note(AUDIT_LINE)}\n\nCarry on`,
							);
						}),
					);
				}),
			(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
		),
	);

	it.live(
		"heads the turn of the message it went with, as words Conduit sent (1, 8)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.said("u1", "Start");
					yield* world.lost([AUDIT]);
					yield* world.said("u2", "Carry on");
					const read = yield* ReadQueryEffectTag;
					const rows = yield* read.getSessionMessagesWithParts("s1");
					const messages = historyToChatMessages(
						messageRowsToHistory(rows, { pageSize: 50 }).messages,
					);
					const shown = (from: typeof messages) =>
						segmentTurns(from, false).map((turn) => ({
							user: turn.user?.text,
							conduit: turn.conduitInput?.text,
							notices: turn.notices.length,
						}));
					const text = note(AUDIT_LINE);
					const first = { user: "Start", conduit: undefined, notices: 1 };
					expect(shown(messages)).toEqual([
						first,
						{ user: "Carry on", conduit: text, notices: 0 },
					]);
					// Its row can reach the browser before the user's, and it is no part of the turn before.
					expect(shown(messages.slice(0, -1))).toEqual([
						first,
						{ user: undefined, conduit: text, notices: 0 },
					]);
				}),
			),
	);

	it.live(
		"is on the page that opens at the message it went with, once (8)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.said("u1", "Start");
					yield* world.lost([AUDIT]);
					yield* world.said("u2", "Carry on");
					const read = yield* ReadQueryEffectTag;
					const page = (
						options: Parameters<typeof read.readSessionTranscriptPage>[1],
					) =>
						Effect.map(
							read.readSessionTranscriptPage("s1", options),
							({ messages, hasMore }) => ({
								shown: messages.map((row) =>
									row.input_id && row.kind === "notice" ? "note" : row.id,
								),
								first: messages[0]?.id,
								hasMore,
							}),
						);
					const latest = yield* page({ limit: 1 });
					expect(latest).toMatchObject({
						shown: ["note", "u2"],
						hasMore: true,
					});
					expect(
						yield* page({ limit: 1, forward: { from: "u2", turn: true } }),
					).toMatchObject({ shown: ["note", "u2"], hasMore: false });
					// The page before it starts where that one began, so no page shows it twice.
					expect(
						(yield* page({ limit: 1, before: latest.first ?? "" })).shown,
					).not.toContain("note");
					// A page of another turn starts at that turn's own message.
					expect(
						(yield* page({ limit: 1, forward: { from: "u1", turn: true } }))
							.shown,
					).toEqual(["u1"]);
				}),
			),
	);

	it.live(
		"is left out of every retelling of the conversation to an agent (8)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.said("u1", "Start");
					yield* world.lost([AUDIT]);
					yield* world.said("u2", "Carry on");
					const read = yield* ReadQueryEffectTag;
					const digest = renderForkDigest(
						yield* read.getSessionMessagesWithParts("s1"),
					);
					expect(digest).toContain("[Historical user]\nCarry on");
					expect(digest).not.toContain(FIRST_LINE);
					const threadRead = yield* makeClaudeThreadRead;
					const told: string[] = [];
					let cursor: string | undefined;
					do {
						const page = yield* threadRead("s1", {
							limit: 1,
							...(cursor === undefined ? {} : { cursor }),
						});
						if (!("items" in page)) throw new Error(page.code);
						told.push(...page.items.map(({ text }) => text));
						cursor = page.nextCursor;
					} while (cursor !== undefined);
					expect(told).toEqual(expect.arrayContaining(["Start", "Carry on"]));
					expect(told.join("\n")).not.toContain(FIRST_LINE);
				}),
			),
	);

	it.live("is the same transcript when the log is folded again (9)", () =>
		Effect.gen(function* () {
			const { rows, shown, noted } = yield* inWorld((world) =>
				Effect.gen(function* () {
					yield* world.lost([AUDIT, TESTS]);
					world.replies.push("refuses", "dies");
					yield* Effect.exit(world.said("u1", "Carry on"));
					yield* world.said("u2", "Again");
					yield* world.said("u3", "And now?");
					return {
						rows: yield* world.sql<StoredEventRow>`SELECT * FROM events ORDER BY sequence`,
						shown: yield* world.transcript,
						noted: yield* world.noteRows,
					};
				}),
			);
			expect(noted.map((row) => row.withdrawn_sequence !== null)).toEqual([
				true,
				false,
				false,
			]);
			yield* over(
				":memory:",
				Effect.gen(function* () {
					const store = yield* EventStoreEffectTag;
					for (const row of rows)
						yield* store.append(
							// The live fold just wrote these, so none has a retired type.
							(yield* decodeStoredEventRow(
								row,
								(cause) => cause,
							)) as CanonicalEvent,
						);
					yield* (yield* ProjectionRunnerEffectTag).recover();
					const world = yield* makeWorld(["claude", "claude"]);
					expect(yield* world.transcript).toEqual(shown);
					expect(yield* world.noteRows).toEqual(noted);
				}),
			);
		}),
	);

	it.live(
		"stays Conduit's in a fork, and gives it no note of its own (8)",
		() =>
			inWorld((world) =>
				Effect.gen(function* () {
					yield* world.lost([AUDIT]);
					yield* world.said("u1", "Carry on");
					yield* world.commit([
						canonicalEvent("session.created", "fork", {
							sessionId: "fork",
							provider: "claude",
							title: "Fork",
							forkedFrom: "s1",
							inheritsHistory: true,
							forkPointMessageId: "u1",
							forkPointTimestamp: Date.now(),
						}),
					]);
					const rows = yield* world.sql`
					SELECT role, kind, input_id IS NOT NULL AS noted FROM messages
					WHERE session_id = 'fork' ORDER BY ordinal`;
					expect(rows.slice(-2)).toEqual([
						{ role: "assistant", kind: "notice", noted: 1 },
						{ role: "user", kind: null, noted: 1 },
					]);
					expect((yield* loadLedgerView("fork"))?.taskRuns ?? []).toEqual([]);
				}),
			),
	);

	it("reads an input from before authors as the user's, a run request from before notes, and a start from before drivers (10)", () => {
		const read = (type: string, data: object) =>
			Effect.runSync(
				decodeStoredEventRow(
					{
						project_id: "project",
						sequence: 1,
						event_id: "evt_old",
						session_id: "s1",
						stream_version: 0,
						type,
						data: JSON.stringify(data),
						metadata: "{}",
						provider: "claude",
						created_at: 1,
					},
					(cause) => cause,
				),
			).data;
		const input = {
			sessionId: "s1",
			inputId: "u1",
			delivery: "queue",
			request: { text: "hi", images: [] },
		};
		const run = { runId: "r1", inputId: "u1" };
		expect(read("input.admitted", input)).toEqual(input);
		expect(read("run.requested", run)).toEqual(run);
		expect(read("input.admitted", { ...input, author: "conduit" })).toEqual({
			...input,
			author: "conduit",
		});
		expect(read("run.requested", { ...run, noteInputId: "n1" })).toEqual({
			...run,
			noteInputId: "n1",
		});
		const start = { runnerId: "rn1", label: "rn1:1", reattached: false };
		expect(read("evidence.process_started", start)).toEqual(start);
	});
});
