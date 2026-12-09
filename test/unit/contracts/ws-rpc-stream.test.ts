import { describe, it } from "@effect/vitest";
import {
	Cause,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Queue,
	Scope,
	Stream,
} from "effect";
import {
	RpcClient,
	type RpcGroup,
	type RpcMessage,
	RpcServer,
	RpcTest,
} from "effect/rpc";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import type { ReadModelAdvance } from "../../../src/lib/contracts/read-model-advance.js";
import { MessageVersion } from "../../../src/lib/contracts/tool-wire.js";
import { WsRpcError, WsRpcGroup } from "../../../src/lib/contracts/ws-rpc.js";
import { SessionDirectory } from "../../../src/lib/domain/daemon/Services/session-directory.js";
import {
	type SessionEventBus,
	SessionEventBusTag,
} from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { makeSessionManagerStateLive } from "../../../src/lib/domain/project-services/Services/session-manager-state.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import {
	ReadQueryEffectError,
	ReadQueryEffectTag,
	type SessionScope,
} from "../../../src/lib/persistence/effect/read-query-effect.js";
import type { MessageWithParts } from "../../../src/lib/persistence/read-model-types.js";
import { WsRpcServerLayer } from "../../../src/lib/server/ws-rpc.js";
import { makeTestHandlerLayer } from "../../helpers/mock-factories.js";

type Member = "SubscribeShell" | "SubscribeSessionDetail";

// The only thing a subscription listens to is the read-model advance. The shell
// is driven by removals (which its ranged read answers with tombstones) and
// detail by a routed advance (which re-reads `version > lastSeen`); between them
// the fixture exercises both over the real RPC transport.
const advancesFor = (member: Member): readonly ReadModelAdvance[] =>
	member === "SubscribeShell"
		? [
				{
					version: 1,
					projectIds: ["test-project"],
					sessionIds: [],
					removedSessionIds: ["session-1"],
					collections: ["sessions", "sidebar", "approvals"],
				},
				{
					version: 2,
					projectIds: ["test-project"],
					sessionIds: [],
					removedSessionIds: ["session-2"],
					collections: ["sessions", "sidebar", "approvals"],
				},
			]
		: [
				{
					version: 1,
					projectIds: ["test-project"],
					sessionIds: ["session-1"],
					removedSessionIds: [],
					collections: ["messages", "sessions"],
				},
				{
					version: 2,
					projectIds: ["test-project"],
					sessionIds: ["session-1"],
					removedSessionIds: [],
					collections: ["messages", "sessions"],
				},
			];

const messageRow = (id: string, version = 0): MessageWithParts => ({
	id,
	version: MessageVersion.make(version),
	ordinal: 1,
	session_id: "session-1",
	turn_id: null,
	role: "assistant",
	text: id,
	cost: null,
	tokens_in: null,
	tokens_out: null,
	tokens_cache_read: null,
	tokens_cache_write: null,
	context_window: null,
	is_streaming: 0,
	is_backfilled: 0,
	created_at: 1,
	updated_at: 1,
	parts: [],
});

const historyMessage = (id: string) => ({
	id,
	ordinal: 1,
	role: "assistant",
	time: { created: 1, completed: 1 },
});

const readFailure = new ReadQueryEffectError({
	operation: "snapshot",
	cause: "fixture unavailable",
});

const makeLayer = (options: {
	readonly member: Member;
	readonly advances?: ReturnType<SessionEventBus["subscribeAdvances"]>;
	readonly failRead?: boolean;
}) =>
	WsRpcServerLayer.pipe(
		Layer.provide(
			Layer.mergeAll(
				makeSessionManagerStateLive(),
				// Session subscriptions resolve their owner before opening.
				Layer.succeed(SessionDirectory)({
					projectOf: () => Effect.succeed(Option.some("test-project")),
				}),
				Layer.succeed(ReadQueryEffectTag)({
					readToolDetails: () => Effect.succeed([]),
					getSessionStatus: () => Effect.succeed(undefined),
					getSessionFamilyRoot: () => Effect.succeed(undefined),
					getSession: () => Effect.succeed(undefined),
					getGoalDetails: () =>
						Effect.succeed({ checks: [], tokensSinceStart: null }),
					getAllSessionStatusesWithProviders: () => Effect.succeed([]),
					listSessions: () => Effect.succeed([]),
					listPendingClaudeQuestionTools: () => Effect.succeed([]),
					listSessionInfos: () => Effect.succeed([]),
					countSettledSessions: () => Effect.succeed(0),
					listSessionGitRefreshTargets: () => Effect.succeed([]),
					getSessionSkillMessages: () => Effect.succeed([]),
					getSessionsForReconciliation: () => Effect.succeed([]),
					getSessionLineage: () => Effect.succeed({ rows: [], count: 0 }),
					countPendingApprovalsBySession: () => Effect.succeed([]),
					readPendingApprovals: () => Effect.succeed({ rows: [], version: 0 }),
					getSessionHistoryMetadata: () =>
						Effect.succeed({ messageCount: 0, cumulativeTokens: 0 }),
					getSessionMessagesWithParts: () => Effect.succeed([]),
					readPendingInputs: () => Effect.succeed({ rows: [], removed: [] }),
					readPages: () => Effect.succeed([]),
					readPreviews: () => Effect.succeed([]),
					readInboxState: () => Effect.succeed(undefined),
					readStoreIdentity: () => Effect.succeed("store"),
					readSessionPromptIndex: () =>
						Effect.succeed({ rows: [], removed: [], version: 0 }),
					readSessionTranscriptPage: () =>
						options.failRead
							? Effect.fail(readFailure)
							: Effect.succeed({ messages: [], hasMore: false, version: 0 }),
					// The catch-up read answers from its floor, so the version it
					// reports is the one the caller will next carry — stateless, and
					// identical for every subscriber that asks the same question.
					readSessionTranscriptCatchUp: (_sessionId: string, after: number) =>
						options.failRead
							? Effect.fail(readFailure)
							: Effect.succeed({
									messages: [messageRow(`message-${after + 1}`, after + 1)],
									version: after + 1,
								}),
					readSessionTranscript: (
						_sessionId: string,
						range?: { readonly after?: number; readonly through?: number },
					) =>
						options.failRead
							? Effect.fail(readFailure)
							: Effect.succeed(
									range?.after === undefined
										? { messages: [], version: 0 }
										: {
												messages: [
													messageRow(
														`message-${range.after + 1}`,
														range.after + 1,
													),
												],
												version: range.after + 1,
											},
								),
					readSessionTodos: () => Effect.succeed({ rows: [], version: 0 }),
					// The same stateless shape for the shell: each ranged read finds
					// the one family that left at the version after its floor.
					readSessionList: (
						_scope: SessionScope,
						range?: { readonly after?: number },
					) =>
						options.failRead
							? Effect.fail(readFailure)
							: Effect.succeed(
									range?.after === undefined
										? { rows: [], version: 0 }
										: {
												rows: [],
												version: range.after + 1,
												removed: [
													{
														id: `session-${range.after + 1}`,
														version: range.after + 1,
														deleted: true,
													},
												],
											},
								),
					getLatestTurnModelExecution: () => Effect.succeed(undefined),
				}),
				Layer.succeed(EventStoreEffectTag)({
					projectId: "test-project",
					append: () => Effect.die("unused append"),
					appendBatch: () => Effect.succeed([]),
					readFromSequence: () => Effect.succeed([]),
					readBySession: () => Effect.succeed([]),
					readAllBySession: () => Effect.succeed([]),
					getNextStreamVersion: () => Effect.succeed(1),
				}),
				Layer.succeed(SessionEventBusTag)({
					publish: () => Effect.void,
					publishAdvance: () => Effect.void,
					subscribe: () => Effect.succeed(Stream.empty),
					subscribeAdvances: () =>
						options.advances ??
						// One chunk per advance, as when each lands after the last was
						// handled; advances queued together are read as one window.
						Effect.succeed(
							Stream.fromIterable(advancesFor(options.member)).pipe(
								Stream.rechunk(1),
							),
						),
				}),
			),
		),
		Layer.provide(makeTestHandlerLayer()),
	);

// RpcTest exposes only the client. This companion uses the same public
// no-serialization pair to observe envelopes and release acknowledgements.
type Observation =
	| { readonly _tag: "Chunk"; readonly values: ReadonlyArray<unknown> }
	| { readonly _tag: "Exit"; readonly exit: Exit.Exit<unknown, unknown> }
	| { readonly _tag: "Interrupt" };

// Runtime span annotations are separate from the terminal failure contract.
const withoutCauseAnnotations = <A, E>(
	exit: Exit.Exit<A, E>,
): Exit.Exit<A, E> =>
	Exit.isFailure(exit)
		? Exit.failCause(
				Cause.fromReasons(
					exit.cause.reasons.map(
						(reason): Cause.Reason<E> =>
							reason._tag === "Fail"
								? Cause.makeFailReason(reason.error)
								: reason._tag === "Die"
									? Cause.makeDieReason(reason.defect)
									: Cause.makeInterruptReason(reason.fiberId),
					),
				),
			)
		: exit;

const makeObservedClient = (
	messages: Observation[],
	acknowledgements?: Queue.Queue<Effect.Effect<void>>,
) =>
	Effect.gen(function* () {
		const responses =
			yield* Queue.unbounded<
				RpcMessage.FromServer<RpcGroup.Rpcs<typeof WsRpcGroup>>
			>();
		const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
			onFromServer: (message) =>
				Effect.gen(function* () {
					if (message._tag === "Chunk")
						messages.push({ _tag: "Chunk", values: message.values });
					if (message._tag === "Exit")
						messages.push({ _tag: "Exit", exit: message.exit });
					yield* Queue.offer(responses, message);
				}),
		});
		const { client, write } = yield* RpcClient.makeNoSerialization(WsRpcGroup, {
			supportsAck: true,
			onFromClient: ({ message }) => {
				if (message._tag === "Interrupt") {
					messages.push({ _tag: "Interrupt" });
				}
				return message._tag === "Ack" && acknowledgements
					? Queue.offer(acknowledgements, server.write(0, message)).pipe(
							Effect.asVoid,
						)
					: server.write(0, message);
			},
		});
		yield* Stream.fromQueue(responses).pipe(
			Stream.runForEach(write),
			Effect.forkScoped,
		);
		return client;
	});

const deltas = (member: Member) =>
	member === "SubscribeShell"
		? [
				// Each removal is its family's tombstone, at the advance's version.
				{ _tag: "remove", id: "session-1", sequence: 1, deleted: true },
				{ _tag: "remove", id: "session-2", sequence: 2, deleted: true },
			]
		: [1, 2].map((version) => ({
				_tag: "upsert",
				item: {
					_tag: "message",
					message: historyMessage(`message-${version}`),
				},
				sequence: version,
			}));

describe("RpcTest subscription stream semantics", () => {
	for (const member of ["SubscribeShell", "SubscribeSessionDetail"] as const) {
		const initial = [
			...(member === "SubscribeShell"
				? [
						{
							_tag: "projects",
							projects: expect.any(Array),
							newSessionProject: "test-project",
						},
					]
				: []),
			{
				_tag: "snapshot",
				rows: [],
				sequence: 0,
				resumePoint: expect.any(String),
				...(member === "SubscribeSessionDetail" ? { hasMore: false } : {}),
			},
			{ _tag: "synchronized" },
		];
		const handlerChunks = [
			...(member === "SubscribeShell"
				? initial.map((frame) => [frame])
				: [initial]),
			...deltas(member).map((envelope) => [envelope]),
		];
		const chunkMessages = handlerChunks.map((values) => ({
			_tag: "Chunk" as const,
			values,
		}));
		const subscribe = (
			client: RpcClient.RpcClient<RpcGroup.Rpcs<typeof WsRpcGroup>>,
		): Stream.Stream<unknown, WsRpcError> =>
			member === "SubscribeShell"
				? client.SubscribeShell({})
				: client.SubscribeSessionDetail({ sessionId: "session-1" });
		it.effect(`${member} preserves handler chunking`, () =>
			Effect.gen(function* () {
				const messages: Observation[] = [];
				const rpcTest = yield* RpcTest.makeClient(WsRpcGroup);
				const delivered = yield* subscribe(rpcTest).pipe(Stream.runCollect);
				expect(Array.from(delivered)).toEqual([...initial, ...deltas(member)]);
				const client = yield* makeObservedClient(messages);
				const chunks = yield* subscribe(client).pipe(
					Stream.chunks,
					Stream.runCollect,
				);
				expect(messages).toEqual([
					...chunkMessages,
					{ _tag: "Exit", exit: Exit.void },
				]);
				expect(chunks.flat()).toEqual([...initial, ...deltas(member)]);
			}).pipe(Effect.provide(makeLayer({ member }), { local: true })),
		);
		it.effect(`${member} waits for each chunk acknowledgement`, () =>
			Effect.gen(function* () {
				const messages: Observation[] = [];
				const acknowledgements = yield* Queue.unbounded<Effect.Effect<void>>();
				const client = yield* makeObservedClient(messages, acknowledgements);
				const consumer = yield* subscribe(client).pipe(
					Stream.runDrain,
					Effect.forkScoped,
				);
				for (let index = 0; index < chunkMessages.length; index++) {
					const ack = yield* Queue.take(acknowledgements);
					yield* TestClock.adjust("1 millis");
					// The callback returned, but this Ack has not reached the server.
					// Any next Chunk or terminal Exit must wait for its release.
					expect(messages).toEqual(chunkMessages.slice(0, index + 1));
					yield* ack;
				}
				yield* Fiber.join(consumer);
				expect(messages).toEqual([
					...chunkMessages,
					{ _tag: "Exit", exit: Exit.void },
				]);
			}).pipe(Effect.provide(makeLayer({ member }), { local: true })),
		);

		it.effect(
			`${member} carries the declared failure in the terminal Exit`,
			() =>
				Effect.gen(function* () {
					const expected = Exit.fail(
						new WsRpcError({
							message: `${member} failed: ReadQueryEffectError`,
						}),
					);
					const rpcTest = yield* RpcTest.makeClient(WsRpcGroup);
					const result = yield* subscribe(rpcTest).pipe(
						Stream.runDrain,
						Effect.exit,
					);
					expect(withoutCauseAnnotations(result)).toEqual(expected);
					const messages: Observation[] = [];
					const client = yield* makeObservedClient(messages);
					const observed = yield* subscribe(client).pipe(
						Stream.runDrain,
						Effect.exit,
					);
					expect(
						messages.map((message) =>
							message._tag === "Exit"
								? { ...message, exit: withoutCauseAnnotations(message.exit) }
								: message,
						),
					).toEqual([
						...(member === "SubscribeShell"
							? [{ _tag: "Chunk", values: [initial[0]] }]
							: []),
						{ _tag: "Exit", exit: expected },
					]);
					expect(withoutCauseAnnotations(observed)).toEqual(expected);
				}).pipe(
					Effect.provide(makeLayer({ member, failRead: true }), {
						local: true,
					}),
				),
		);

		it.effect(
			`${member} interrupts the handler when the consumer scope closes`,
			() =>
				Effect.gen(function* () {
					for (const transport of ["RpcTest", "observed"] as const) {
						const released: Exit.Exit<unknown, unknown>[] = [];
						const advances = Effect.addFinalizer((exit) =>
							Effect.sync(() => {
								released.push(exit);
							}),
						).pipe(Effect.as(Stream.never));
						yield* Effect.gen(function* () {
							const messages: Observation[] = [];
							const client = yield* transport === "RpcTest"
								? RpcTest.makeClient(WsRpcGroup)
								: makeObservedClient(messages);
							const consumerScope = yield* Scope.make();
							yield* Effect.addFinalizer(() =>
								Scope.close(consumerScope, Exit.void),
							);
							const subscription: Effect.Effect<
								Queue.Dequeue<unknown, WsRpcError | Cause.Done>,
								never,
								Scope.Scope
							> = member === "SubscribeShell"
								? client.SubscribeShell({}, { asQueue: true })
								: client.SubscribeSessionDetail(
										{ sessionId: "session-1" },
										{ asQueue: true },
									);
							const queue = yield* subscription.pipe(
								Effect.provideService(Scope.Scope, consumerScope),
							);
							const opening: unknown[] = [];
							while (
								!opening.some(
									(frame) =>
										typeof frame === "object" &&
										frame !== null &&
										"_tag" in frame &&
										frame._tag === "synchronized",
								)
							) {
								const chunk = yield* Queue.clear(queue);
								opening.push(...chunk);
							}
							expect(opening).toEqual(initial);
							expect(released).toEqual([]);
							yield* Scope.close(consumerScope, Exit.void);
							yield* TestClock.adjust("1 millis");
							if (transport === "observed") {
								expect(
									messages.filter((message) => message._tag === "Chunk"),
								).toEqual(
									chunkMessages.slice(
										0,
										member === "SubscribeShell" ? initial.length : 1,
									),
								);
								expect(messages.map((message) => message._tag)).toEqual([
									...initial
										.slice(0, member === "SubscribeShell" ? initial.length : 1)
										.map(() => "Chunk"),
									"Interrupt",
									"Exit",
								]);
								const terminal = messages.at(-1);
								if (terminal?._tag !== "Exit" || !Exit.isFailure(terminal.exit))
									return yield* Effect.die(
										"Expected interrupted terminal Exit",
									);
								expect(Cause.hasInterrupts(terminal.exit.cause)).toBe(true);
							}
							expect(
								released.map(
									(exit) =>
										Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause),
								),
							).toEqual([true]);
						}).pipe(
							Effect.provide(makeLayer({ member, advances }), { local: true }),
						);
					}
				}),
		);
	}
});
