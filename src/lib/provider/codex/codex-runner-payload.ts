import {
	Clock,
	Deferred,
	Effect,
	Exit,
	Option,
	Queue,
	Result,
	Schema,
	Scope,
	Semaphore,
	Stream,
} from "effect";
import type { PageToolReply } from "../../contracts/page.js";
import type {
	ProviderRuntimeEvent,
	ProviderRuntimeEventPayloadMap,
	ProviderRuntimeEventType,
} from "../../contracts/providers/provider-runtime-event.js";
import { createLogger } from "../../logger.js";
import { createEventId } from "../../persistence/events.js";
import { isRecord } from "../../utils.js";
import type { ConduitTool, ConduitToolCall } from "../conduit-tools.js";
import { EventSinkIngestionError } from "../event-sink-errors.js";
import { makeInProcessSessionRunner } from "../runner/in-process-session-runner.js";
import type { LiveSettings, RunnerPayload } from "../runner/runner-payload.js";
import type {
	ServerMarkInput,
	ServerMarkResult,
} from "../runner/runner-protocol.js";
import { runnerPidAlive } from "../runner/runner-registry.js";
import type { RunnerSinkBindings } from "../runner/runner-sink-bindings.js";
import type { RunnerTaskTable } from "../runner/runner-task-table.js";
import type {
	PreparedSessionTurn,
	SessionCommand,
	SessionFailure,
	SessionOutput,
	SessionOutputReply,
	SessionTurn,
} from "../runner/session-runner.js";
import { TurnFacts } from "../runner/turn-facts.js";
import type { EventSink, TurnErrorCode, TurnResult } from "../types.js";
import { openAppServerTransport } from "./app-server/app-server.js";
import {
	type AppServerClient,
	type AppServerNotification,
	AppServerRpcError,
	connectAppServer,
} from "./app-server/client.js";
import {
	decodeNotification,
	type KnownNotification,
	type RateLimitSnapshotSchema,
	ThreadBackgroundTerminalsListResponseSchema,
	ThreadBackgroundTerminalsTerminateResponseSchema,
	ThreadCompactStartResponseSchema,
	ThreadForkResponseSchema,
	ThreadGoalClearResponseSchema,
	ThreadGoalGetResponseSchema,
	ThreadGoalSetResponseSchema,
	ThreadResumeResponseSchema,
	ThreadRevertResponseSchema,
	ThreadStartResponseSchema,
	ThreadUnarchiveResponseSchema,
	type TokenUsageBreakdownSchema,
	TurnInterruptResponseSchema,
	TurnStartResponseSchema,
	TurnSteerResponseSchema,
} from "./app-server/protocol.js";
import { AppServerExited } from "./app-server/transport.js";
import {
	listedCommands,
	outlivedCommands,
	readCommandFrame,
	type UnfinishedCommand,
} from "./codex-background-commands.js";
import {
	answerConduitToolCall,
	codexConduitTools,
} from "./codex-conduit-tools.js";
import { invalidateCodexAuth } from "./codex-discovery.js";
import { prepareCodexAccount } from "./codex-home.js";
import { CodexInteractions } from "./codex-interactions.js";
import {
	type CodexItemState,
	codexRuntimeEvent,
	mapCodexItem,
	startCodexSteerReply,
} from "./codex-item-mapper.js";
import { answerServerMark, SERVER_MARK_TOOL } from "./codex-server-mark.js";
import { codexSessionConfig } from "./codex-session-config.js";
import {
	readCodexSessionIdentity,
	writeCodexSessionIdentity,
} from "./codex-session-store.js";
import { CodexSubagents } from "./codex-subagents.js";
import {
	acceptCodexTurn,
	type CodexTurnState,
	type CodexTurnUpdate,
	codexGoalFacts,
	completeCodexTurn,
	createCodexTurnState,
	expireCodexGoalSuccessor,
	failCodexTurn,
	handleCodexTurnNotification,
	interruptCodexTurn,
	parseCodexGoalCommand,
} from "./codex-turn-lifecycle.js";
import { codexUsageReading, mergeCodexRateLimits } from "./codex-usage.js";

const log = createLogger("codex-runner");
const decodeTurnFacts = Schema.decodeUnknownOption(TurnFacts);

/** Pre-warm opens a session from a turn with no facts; runTurn refuses one at decode. */
type CodexPayloadTurn = SessionTurn & { readonly facts?: TurnFacts };

export interface CodexRunnerDeps {
	readonly workspaceRoot: string;
	readonly daemonConfigDir: string;
	readonly environment?: () => Readonly<Record<string, string | undefined>>;
	readonly onAbandonedRun?: (inputId: string) => void;
	/** The host's query count (CONTRACT 6.1): each app-server child after the first is a replacement; true for one. */
	readonly queryStarted?: (child: object) => boolean;
	/** The host's task table: the terminals each thread lists hold the runner (8.3). */
	readonly tasks?: RunnerTaskTable;
	/** The daemon's PortWatcher, reached over the runner socket (8.7 Declared). */
	readonly markServer?: (
		input: ServerMarkInput,
	) => Effect.Effect<ServerMarkResult, unknown>;
	/** The conduit tools Daemon Settings gave the runner at its start. */
	readonly conduitTools?: readonly ConduitTool[];
	/** The daemon's answer to a conduit tool call, reached over the runner socket. */
	readonly callConduitTool?: (
		call: ConduitToolCall,
	) => Effect.Effect<PageToolReply, unknown>;
}

type ChildUpdate =
	// `at` is when the runner received it: the successor deadline judges arrival, not reading.
	| { readonly notification: AppServerNotification; readonly at: number }
	| { readonly interrupted: ActiveTurn }
	// A native command's reply, answered from the turn's loop so it lands in order with the turn's events.
	| { readonly answer: Effect.Effect<void, unknown> }
	| { readonly failure: unknown };

interface CodexChild {
	readonly scope: Scope.Closeable;
	readonly client: AppServerClient;
	readonly updates: Queue.Queue<ChildUpdate>;
	dead: boolean;
	/** A row the last loop read after its successor window: the next reader's first. */
	carried?: ChildUpdate | undefined;
	/** Native turn starts queued while busy that no loop has read yet, oldest first. */
	readonly unclaimed: string[];
}

interface ActiveTurn {
	state: CodexTurnState;
	readonly sink: EventSink;
	/** The runs whose sends this turn carries: its start's and its steers'. */
	readonly runIds: Set<string>;
	readonly interactions: CodexInteractions;
	readonly started: Deferred.Deferred<string | undefined>;
	readonly cancelled: Deferred.Deferred<void>;
	cancelRequested: boolean;
	submitted: boolean;
	interruptSent: boolean;
}

interface CodexSession {
	readonly cwd: string;
	readonly codexHome?: string;
	threadId?: string | undefined;
	inheritedThreadIds?: readonly string[] | undefined;
	forkSource?:
		| { readonly threadId: string; readonly lastTurnId: string }
		| undefined;
	controllerPid?: number | undefined;
	child?: CodexChild | undefined;
	/** One app-server launch at a time: a send and a goal's launch share it. */
	readonly opening: Semaphore.Semaphore;
	active?: ActiveTurn | undefined;
	busy: boolean;
	forkSeedPending: boolean;
	resumeFallbackDigest?: string | undefined;
	continuationKind?: "native-thread" | "transcript-digest" | undefined;
	continuationInputId?: string | undefined;
	readonly rateLimits: Map<string, typeof RateLimitSnapshotSchema.Type>;
	subagents?: CodexSubagents;
	tokenUsageTotal?: typeof TokenUsageBreakdownSchema.Type | undefined;
	/**
	 * Steers Codex accepted and has not echoed, by input id: the turn each was sent into and its
	 * sink, held until the echo. They outlive that turn: the echo is the join while it is open, and
	 * after it ends the start of the steer's own Run (J2, J3, J4 AMENDMENT-2026-11-16).
	 */
	readonly steers: Map<
		string,
		{
			readonly input: CodexPayloadTurn;
			readonly sink: EventSink;
			readonly host: ActiveTurn;
		}
	>;
	/** The last send and its sink: a turn Codex starts while idle runs on them. */
	last?:
		| { readonly input: CodexPayloadTurn; readonly sink: EventSink }
		| undefined;
	/** The goal as the last turn left it; main's copy is the send's, not the wake's. */
	goalState?: CodexTurnState["goalState"] | undefined;
	/** The newest goal Codex has notified, by its updatedAt; a reply older than it is stale. */
	goalUpdatedAt?: number;
	/** Background terminals: one re-read at a time, and the set last sent. */
	readonly terminals: {
		readonly lock: Semaphore.Semaphore;
		sent?: string | undefined;
		/** By item id. */
		readonly commands: Map<string, UnfinishedCommand>;
		/** Task Run starts and ends to send, in frame order; each leaves once it is acknowledged. */
		readonly facts: ProviderRuntimeEvent[];
		/** Rows settled turns left open for their terminals, by item id; they share their turn's state. */
		readonly rows: Map<
			string,
			{ readonly turn: { items: CodexItemState }; readonly sink: EventSink }
		>;
		/** Terminal completions read before their turn settled, by item id. */
		readonly finished: Map<string, TerminalCompletion>;
	};
}

type TerminalCompletion = Extract<
	KnownNotification,
	{ readonly method: "item/completed" }
>;

/** Closes the row a settled turn left open for this terminal; the check and claim are synchronous. */
function closeTerminalRow(
	session: CodexSession,
	completion: TerminalCompletion,
) {
	const row = session.terminals.rows.get(completion.params.item.id);
	if (!row) return Effect.void;
	session.terminals.rows.delete(completion.params.item.id);
	const [items, events] = mapCodexItem(
		{ ...row.turn.items, now: Date.now() },
		completion,
	);
	row.turn.items = items;
	// Fresh ids: a push reusing the settled turn's sequence ids was never acknowledged.
	return Effect.forEach(
		events,
		(event) => row.sink.push({ ...event, eventId: createEventId() }),
		{ discard: true },
	);
}

/** What every task fact of a thread carries beside its type and data. */
const taskEvidence = (sessionId: string, threadId: string, at: number) => ({
	eventId: createEventId(),
	providerId: "codex" as const,
	sessionId,
	providerRefs: { providerSessionId: threadId },
	rawSource: { kind: "codex.app-server.translator" as const },
	createdAt: at,
});

/** Sends in order, each leaving once it is acknowledged, so an interrupted send loses none. */
const sendFacts = Effect.fnUntraced(function* (
	facts: ProviderRuntimeEvent[],
	sink: EventSink,
) {
	for (let fact = facts[0]; fact; fact = facts[0]) {
		yield* sink.push(fact);
		facts.shift();
	}
});

/** 8.2: the thread's whole background terminal list from Codex, page by page. */
const listTerminals = (client: AppServerClient) => (threadId: string) =>
	Effect.gen(function* () {
		const list = (cursor?: string) =>
			client.request(
				"thread/backgroundTerminals/list",
				{ threadId, ...(cursor ? { cursor } : {}) },
				ThreadBackgroundTerminalsListResponseSchema,
			);
		let page = yield* list();
		const terminals = [...page.data];
		while (page.nextCursor) {
			page = yield* list(page.nextCursor);
			terminals.push(...page.data);
		}
		return terminals;
	});

function turnFailure(cause: unknown): { code: TurnErrorCode; message: string } {
	const tag = isRecord(cause) ? cause["_tag"] : undefined;
	return {
		code:
			isRecord(cause) &&
			(cause["code"] === "codex_thread_missing" ||
				cause["code"] === "agent_busy")
				? cause["code"]
				: tag === "AppServerExited" ||
						tag === "AppServerIoError" ||
						tag === "AppServerLineTooLong"
					? "provider_unavailable"
					: "provider_error",
		message:
			cause instanceof Error
				? cause.message
				: isRecord(cause) && typeof cause["message"] === "string"
					? cause["message"]
					: String(cause),
	};
}

export class CodexRunnerPayload implements RunnerPayload {
	private readonly sessions = new Map<string, CodexSession>();
	private readonly unknownMethods = new Map<string, number>();
	/** Goal commands sent to Codex, so one main reloads after a restart goes once. */
	private readonly nativeCommandIds = new Set<string>();

	constructor(
		private readonly deps: CodexRunnerDeps,
		private readonly sinks: RunnerSinkBindings,
		private readonly emit: (
			output: SessionOutput,
		) => Effect.Effect<SessionOutputReply, SessionFailure>,
		private readonly scope: Scope.Scope,
		private readonly onTurnStateChanged?: (inFlight: boolean) => void,
	) {}

	sendTurn(
		input: PreparedSessionTurn,
		sink: EventSink,
		signal: AbortSignal,
	): Effect.Effect<TurnResult, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			const intake = yield* Deferred.make<TurnResult, SessionFailure>();
			let handed = false;
			const claim = () => {
				if (signal.aborted) return false;
				handed = true;
				return true;
			};
			this.sinks.retainSink(sink);
			yield* this.runTurn(input, sink, claim, intake).pipe(
				Effect.onExit((exit) =>
					Exit.isFailure(exit)
						? Effect.sync(() => this.deps.onAbandonedRun?.(input.inputId))
						: Effect.void,
				),
				Effect.exit,
				Effect.flatMap((exit) => Deferred.done(intake, exit)),
				Effect.ensuring(this.sinks.releaseSinkEffect(sink)),
				Effect.ensuring(
					Effect.sync(() => {
						if (!this.sessions.get(input.sessionId)?.busy)
							this.onTurnStateChanged?.(false);
					}),
				),
				Effect.forkIn(this.scope),
			);
			return yield* Effect.raceFirst(
				Deferred.await(intake),
				Effect.callback<TurnResult>((resume) => {
					const onAbort = () =>
						resume(
							Effect.succeed({
								status: handed ? "indeterminate" : "cancelled",
								cost: 0,
								tokens: { input: 0, output: 0 },
								durationMs: 0,
								providerStateUpdates: [],
							}),
						);
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
					return Effect.sync(() =>
						signal.removeEventListener("abort", onAbort),
					);
				}),
			);
		});
	}

	/** A turn Codex started while idle runs on the last send's input and sink. */
	private wake(
		last: { readonly input: CodexPayloadTurn; readonly sink: EventSink },
		turnId: string,
	): Effect.Effect<void> {
		const { runId: _runId, ...input } = last.input;
		return Effect.gen({ self: this }, function* () {
			this.sinks.retainSink(last.sink);
			const intake = yield* Deferred.make<TurnResult, SessionFailure>();
			yield* this.runTurn(input, last.sink, () => true, intake, turnId);
		}).pipe(
			Effect.ignore,
			Effect.ensuring(this.sinks.releaseSinkEffect(last.sink)),
			Effect.ensuring(
				Effect.sync(() => {
					if (!this.sessions.get(input.sessionId)?.busy)
						this.onTurnStateChanged?.(false);
				}),
			),
			Effect.forkIn(this.scope),
			Effect.asVoid,
		);
	}

	hasActiveTurnsEffect(sessionId: string): Effect.Effect<boolean> {
		return Effect.sync(() => this.sessions.get(sessionId)?.busy === true);
	}

	/** The session's state, made from its durable identity on first use. */
	private sessionFor(
		input: CodexPayloadTurn,
	): Effect.Effect<CodexSession, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			const prepared = yield* prepareCodexAccount(
				input.account,
				this.deps.daemonConfigDir,
				this.deps.environment?.() ?? process.env,
			).pipe(
				Effect.mapError(
					(cause): SessionFailure => ({
						operation: "prepare home",
						message: cause.message,
					}),
				),
			);
			let session = this.sessions.get(input.sessionId);
			if (session && !session.busy && session.codexHome !== prepared.home) {
				if (session.child) yield* Scope.close(session.child.scope, Exit.void);
				this.sessions.delete(input.sessionId);
				session = undefined;
			}
			if (!session) {
				const identity = yield* Effect.try({
					try: () =>
						readCodexSessionIdentity(
							this.deps.daemonConfigDir,
							input.sessionId,
						),
					catch: (): SessionFailure => ({
						operation: "session identity",
						message: "Could not read Codex session identity",
					}),
				});
				// The identity pins the home the thread was created under.
				const codexHome = identity?.codexHome ?? prepared.home;
				// The send's facts are decoded below; a malformed one fails the turn there.
				const digest =
					input.facts?._tag === "Codex" ? input.facts.forkDigest : undefined;
				session = {
					cwd: identity?.cwd ?? input.workspaceRoot ?? this.deps.workspaceRoot,
					...(codexHome ? { codexHome } : {}),
					...(identity && !identity.forkSource
						? {
								threadId: identity.threadId,
								controllerPid: identity.controllerPid,
							}
						: {}),
					...(identity?.forkSource ? { forkSource: identity.forkSource } : {}),
					...(identity?.inheritedThreadIds
						? { inheritedThreadIds: identity.inheritedThreadIds }
						: {}),
					busy: false,
					forkSeedPending:
						identity?.forkSeedPending ??
						(!identity && typeof digest === "string" && digest.length > 0),
					...(identity?.resumeFallbackDigest
						? { resumeFallbackDigest: identity.resumeFallbackDigest }
						: {}),
					...(identity?.continuationKind
						? { continuationKind: identity.continuationKind }
						: identity?.resumeFallbackDigest && identity.forkSeedPending
							? { continuationKind: "transcript-digest" as const }
							: {}),
					...(identity?.continuationInputId
						? { continuationInputId: identity.continuationInputId }
						: {}),
					rateLimits: new Map(),
					steers: new Map(),
					opening: yield* Semaphore.make(1),
					terminals: {
						lock: yield* Semaphore.make(1),
						commands: new Map(),
						facts: [],
						rows: new Map(),
						finished: new Map(),
					},
				};
				this.sessions.set(input.sessionId, session);
			}
			return session;
		});
	}

	/** Shows a prompt or steer in the transcript. A continuation's message already is. */
	private placeUserMessage(input: CodexPayloadTurn, sink: EventSink) {
		return Effect.gen({ self: this }, function* () {
			const sinkId = this.sinks.sinkId(sink);
			if (!sinkId || input.continuation) return;
			yield* this.emit({
				type: "place-user-message",
				sinkId,
				input: {
					sessionId: input.sessionId,
					inputId: input.inputId,
					...(input.runId ? { runId: input.runId } : {}),
					text: input.text ?? input.prompt,
					...(input.images?.length
						? { images: input.images.map(({ ref }) => ref) }
						: {}),
				},
			});
		});
	}

	private runTurn(
		input: CodexPayloadTurn,
		sink: EventSink,
		claim: () => boolean,
		intake: Deferred.Deferred<TurnResult, SessionFailure>,
		/** The native id of a turn Codex started while idle: a wake, with no Run of its own. */
		wake?: string,
	): Effect.Effect<TurnResult, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			const session = yield* this.sessionFor(input);
			if (session.busy && !wake)
				return yield* this.steer(session, input, sink, claim);
			const current = session;
			if (!wake) current.last = { input, sink };
			// Keep the outcome durable until a different input supersedes it.
			if (!wake && current.continuationInputId !== input.inputId) {
				current.continuationKind =
					current.forkSeedPending && current.resumeFallbackDigest
						? "transcript-digest"
						: input.continuation
							? "native-thread"
							: undefined;
				current.continuationInputId = current.continuationKind
					? input.inputId
					: undefined;
			}
			current.busy = true;
			this.onTurnStateChanged?.(true);
			const now = yield* Clock.currentTimeMillis;
			// The live session's goal is the newest: replies and idle changes land there first.
			const goalState = current.goalState ?? input.goalState;
			const active: ActiveTurn = {
				sink,
				state: createCodexTurnState({
					sessionId: input.sessionId,
					runId: input.runId,
					turnId: input.continuation?.cutOffMessageId ?? input.inputId,
					messageId: createEventId(),
					providerId: "codex",
					threadId: current.threadId ?? input.sessionId,
					now,
					...(goalState ? { goalState } : {}),
					tokenUsageBaseline: current.tokenUsageTotal,
				}),
				runIds: new Set(input.runId ? [input.runId] : []),
				started: yield* Deferred.make<string | undefined>(),
				cancelled: yield* Deferred.make<void>(),
				cancelRequested: false,
				submitted: false,
				interruptSent: false,
				interactions: new CodexInteractions(
					sink,
					input.permissionMode,
					() => active.state.items,
					(requestId, kind) =>
						this.sinks.withdrawInteraction(sink, requestId, kind),
					(message, requestId) => {
						log.warn("codex.elicitation_declined", { message });
						const partId = `${active.state.items.messageId}:${requestId}:diagnostic`;
						const text = `${message}\n`;
						active.state = {
							...active.state,
							items: {
								...active.state.items,
								parts: [
									...active.state.items.parts,
									{
										kind: "text",
										id: partId,
										messageId: active.state.items.messageId,
										itemId: requestId,
										text,
										closed: true,
									},
								],
							},
						};
						return push("text.delta", {
							messageId: active.state.items.messageId,
							partId,
							text,
						});
					},
				),
			};
			current.active = active;
			current.subagents ??= new CodexSubagents(
				input.sessionId,
				(child, ownerSink) => {
					const sinkId = this.sinks.sinkId(ownerSink);
					return sinkId
						? this.emit({
								type: "ensure-subagent-session",
								sinkId,
								input: child,
							}).pipe(
								Effect.asVoid,
								Effect.mapError(
									(cause) => new EventSinkIngestionError({ cause }),
								),
							)
						: Effect.void;
				},
				this.sinks,
				input.account?.id ?? input.instanceId,
			);
			current.subagents.attach({
				get: () => active.state,
				set: (state) => {
					active.state = state;
				},
				sink,
				permissionMode: input.permissionMode,
			});
			const push = <
				K extends Exclude<ProviderRuntimeEventType, "workspace.changed">,
			>(
				type: K,
				data: ProviderRuntimeEventPayloadMap[K],
				metadata?: Readonly<Record<string, unknown>>,
			) => {
				const [items, event] = codexRuntimeEvent(
					{ ...active.state.items, now: Date.now() },
					type,
					data,
				);
				active.state = { ...active.state, items };
				return sink.push(metadata ? { ...event, metadata } : event);
			};
			let accepted = false;
			const acceptInput = () =>
				Effect.gen({ self: this }, function* () {
					if (accepted) return;
					accepted = true;
					if (wake) yield* push("evidence.turn_started", { label: "" });
					if (input.runId)
						yield* push("run.started", {
							inputId: input.inputId,
							requestedRunId: input.runId,
							...(input.continuation
								? { userMessageId: input.continuation.cutOffMessageId }
								: {}),
						});
					yield* push("session.status", {
						sessionId: input.sessionId,
						status: "busy",
					});
					yield* push("message.created", {
						sessionId: input.sessionId,
						messageId: active.state.items.messageId,
						role: "assistant",
						parentID: active.state.items.turnId,
					});
					yield* Deferred.succeed(
						intake,
						this.result(
							{ status: "accepted", tokens: { input: 0, output: 0 } },
							0,
						),
					);
				});
			const apply = (update: CodexTurnUpdate) =>
				Effect.gen(function* () {
					const continuationKind =
						!wake && current.continuationInputId === input.inputId
							? current.continuationKind
							: undefined;
					active.state = update.state;
					current.tokenUsageTotal =
						update.state.items.tokenUsageTotal ?? current.tokenUsageTotal;
					if (update.diagnostic)
						log.debug(update.diagnostic.event, update.diagnostic);
					if (active.state.executingTurnId)
						yield* Deferred.succeed(
							active.started,
							active.state.executingTurnId,
						);
					if (update.outcome) {
						current.busy = false;
						yield* Deferred.succeed(active.started, undefined);
					}
					if (
						update.outcome?.error?.code === "auth_required" &&
						current.codexHome
					)
						invalidateCodexAuth(current.codexHome);
					let usageLimited:
						| ProviderRuntimeEventPayloadMap["session.usage_limited"]
						| undefined;
					if (update.outcome?.error?.code === "usage_limited") {
						const buckets = [...current.rateLimits.values()];
						const bucket =
							buckets.find(
								(value) =>
									value.normalModelSlug === input.model?.modelId ||
									value.limitId === input.model?.modelId,
							) ??
							buckets.find(
								(value) =>
									value.limitId === "codex" &&
									((value.primary?.usedPercent ?? 0) >= 100 ||
										(value.secondary?.usedPercent ?? 0) >= 100),
							) ??
							buckets.find(
								(value) =>
									(value.primary?.usedPercent ?? 0) >= 100 ||
									(value.secondary?.usedPercent ?? 0) >= 100,
							) ??
							buckets.find((value) => value.limitId === "codex");
						const limitId = bucket?.limitId ?? "codex";
						const windows = bucket
							? codexUsageReading({ rateLimits: bucket }).windows
							: [];
						const exhausted = windows.filter(
							(window) => window.utilization >= 100,
						);
						const resets = exhausted.flatMap((window) =>
							window.resetsAt ? [Date.parse(window.resetsAt) / 1000] : [],
						);
						// Detach before publishing: a reset already due can admit the next
						// turn as soon as the limit reaches the scheduler.
						const child = current.child;
						current.child = undefined;
						current.rateLimits.clear();
						if (child) yield* Scope.close(child.scope, Exit.void);
						usageLimited = {
							instanceId: input.account?.id ?? input.instanceId ?? "codex",
							cutOffMessageId:
								input.continuation?.cutOffMessageId ?? input.inputId,
							rateLimitType: limitId,
							...(resets.length ? { resetsAt: Math.max(...resets) } : {}),
						};
					}
					for (const event of update.events) {
						// Native message reference refreshes clear an earlier recovery marker.
						if (event.type === "turn.error" && usageLimited)
							yield* push("session.usage_limited", usageLimited, {
								modelId: input.model?.modelId,
							});
						yield* sink.push(
							event.type === "turn.completed"
								? {
										...event,
										data: {
											...(event.data as ProviderRuntimeEventPayloadMap["turn.completed"]),
											providerStateUpdates: [],
											...(continuationKind ? { continuationKind } : {}),
										},
									}
								: event,
						);
					}
					// 82tn.45: a row the turn left open for its terminal closes on the terminal's own
					// completion, read before the turn settled or after it.
					if (update.outcome) {
						const turn = { items: update.state.items };
						for (const part of turn.items.parts)
							if (
								part.kind === "tool" &&
								!part.closed &&
								part.metadata["providerTaskId"]
							)
								current.terminals.rows.set(part.itemId, { turn, sink });
						const finished = [...current.terminals.finished.values()];
						current.terminals.finished.clear();
						for (const completion of finished)
							yield* closeTerminalRow(current, completion);
					}
					return update.outcome;
				});
			return yield* Effect.scoped(
				Effect.gen({ self: this }, function* () {
					const outcome = yield* Effect.gen({ self: this }, function* () {
						const admitInput = () => this.placeUserMessage(input, sink);
						let child: CodexChild;
						if (wake) {
							if (!current.child)
								return yield* apply(
									failCodexTurn(
										active.state,
										"provider_unavailable",
										"Codex exited before its turn",
										Date.now(),
									),
								);
							child = current.child;
							active.submitted = true;
							// Codex reported this turn started, so it runs from here (a goal reply mid-turn reads it).
							active.state = acceptCodexTurn(active.state, wake, now);
						} else {
							if (!input.rewind) yield* admitInput();
							if (!input.model)
								return yield* apply(
									failCodexTurn(
										active.state,
										"send_failed",
										"Select a Codex model before sending",
										Date.now(),
									),
								);
							const facts = decodeTurnFacts(input.facts);
							if (Option.isNone(facts) || facts.value._tag !== "Codex")
								return yield* apply(
									failCodexTurn(
										active.state,
										"turn_unprepared",
										"Codex turn has no prepared turn facts",
										Date.now(),
									),
								);
							const opened = yield* Effect.raceFirst(
								this.open(current, input),
								Deferred.await(active.cancelled).pipe(Effect.as(undefined)),
							);
							if (!opened || active.cancelRequested)
								return yield* apply(
									interruptCodexTurn(active.state, Date.now()),
								);
							child = opened;
							if (!current.threadId)
								return yield* Effect.fail({
									operation: "thread start",
									message: "Codex did not return a thread identity",
								});
							active.state = {
								...active.state,
								items: { ...active.state.items, threadId: current.threadId },
							};
							if (input.rewind) {
								const truncate = facts.value.truncate;
								if (truncate._tag === "Before") {
									yield* child.client
										.request(
											"thread/revert",
											{
												threadId: current.threadId,
												beforeTurnId: truncate.turnId,
											},
											ThreadRevertResponseSchema,
										)
										.pipe(
											Effect.mapError((cause) => ({
												message: `Codex conversation rewind failed before turn ${truncate.turnId}: ${cause.message}`,
											})),
										);
									current.tokenUsageTotal = undefined;
									active.state = {
										...active.state,
										items: {
											...active.state.items,
											tokenUsageBaseline: undefined,
										},
									};
								}
								if (input.rewind.targetMessageId)
									yield* push("message.removed", {
										messageId: input.rewind.targetMessageId,
									});
							}
							if (input.rewind) yield* admitInput();
							if (!claim())
								return {
									status: "cancelled" as const,
									tokens: { input: 0, output: 0 },
								};
							const compact = input.prompt.trim() === "/compact";
							if (compact)
								active.state = { ...active.state, manualCompaction: true };
							const digest =
								current.resumeFallbackDigest ?? facts.value.forkDigest;
							const seed =
								current.forkSeedPending &&
								typeof digest === "string" &&
								digest.length > 0
									? digest
									: undefined;
							const { effort, skill } = facts.value;
							// No yield between checking cancellation and submitting the turn.
							if (active.cancelRequested)
								return yield* apply(
									interruptCodexTurn(active.state, Date.now()),
								);
							active.submitted = true;
							if (compact) {
								yield* child.client.request(
									"thread/compact/start",
									{ threadId: current.threadId },
									ThreadCompactStartResponseSchema,
								);
							} else {
								const accepted = yield* child.client.request(
									"turn/start",
									{
										threadId: current.threadId,
										clientUserMessageId: input.inputId,
										input: [
											...(seed
												? [{ type: "text", text: seed, text_elements: [] }]
												: []),
											{
												type: "text",
												text: input.prompt,
												text_elements: [],
											},
											...(skill._tag === "Skill"
												? [
														{
															type: "skill",
															name: skill.name,
															path: skill.path,
														},
													]
												: []),
											...(input.images ?? []).map(({ dataUrl }) => ({
												type: "image",
												url: dataUrl,
											})),
										],
										cwd: current.cwd,
										model: input.model.modelId,
										...(effort !== undefined ? { effort } : {}),
										summary: "detailed",
										...codexSessionConfig({
											permissionMode: input.permissionMode,
											cwd: current.cwd,
											modelId: input.model.modelId,
											effort,
										}),
									},
									TurnStartResponseSchema,
								);
								active.state = acceptCodexTurn(active.state, accepted.turn.id);
								// 8.5 (CONTRACT.md 2922): goal commands held for this launch go once its turn
								// is accepted, so a goal set active cannot start a turn of its own beside it.
								if (input.nativeFirst?.length)
									yield* Effect.forEach(
										input.nativeFirst,
										({ commandId, text }) =>
											this.sendNativeCommand(
												input.sessionId,
												commandId,
												text,
												child.updates,
											).pipe(Effect.ignore),
										{ discard: true },
									).pipe(Effect.forkIn(this.scope));
								if (seed) {
									current.forkSeedPending = false;
									current.resumeFallbackDigest = undefined;
									yield* this.persistIdentity(
										input.sessionId,
										current,
										current.threadId,
									);
								}
							}
						}
						while (!active.state.settled) {
							const deadline = active.state.successorDeadline;
							// F271: what has arrived is read before the deadline is judged.
							const carried = child.carried;
							child.carried = undefined;
							const queued = carried
								? Option.some(carried)
								: yield* Queue.poll(child.updates);
							if (Option.isNone(queued) && deadline !== undefined) {
								const expired = expireCodexGoalSuccessor(
									active.state,
									yield* Clock.currentTimeMillis,
								);
								if (expired.outcome) return yield* apply(expired);
							}
							const update = Option.isSome(queued)
								? queued.value
								: deadline === undefined
									? yield* Queue.take(child.updates)
									: yield* Queue.take(child.updates).pipe(
											Effect.timeoutOrElse({
												duration: Math.max(
													0,
													deadline - (yield* Clock.currentTimeMillis),
												),
												orElse: () =>
													Effect.succeed({ goalTimeout: true } as const),
											}),
										);
							if ("goalTimeout" in update) {
								const outcome = yield* apply(
									expireCodexGoalSuccessor(
										active.state,
										yield* Clock.currentTimeMillis,
									),
								);
								if (outcome) return outcome;
								continue;
							}
							if ("answer" in update) {
								yield* update.answer.pipe(Effect.ignore);
								continue;
							}
							if ("interrupted" in update) {
								if (update.interrupted !== active) continue;
								return yield* apply(
									interruptCodexTurn(
										active.state,
										yield* Clock.currentTimeMillis,
									),
								);
							}
							// Inside the successor window the turn has completed; a closed
							// app-server can start no successor, so the held result stands
							// (CONTRACT 3087, 3118).
							if ("failure" in update)
								return deadline === undefined
									? yield* Effect.fail(update.failure)
									: yield* apply(completeCodexTurn(active.state));
							// A row that arrived after the window is not this turn's: the turn
							// ends, the row waits for the next reader (CONTRACT 3119).
							if (deadline !== undefined && update.at >= deadline) {
								child.carried = update;
								return yield* apply(
									expireCodexGoalSuccessor(active.state, update.at),
								);
							}
							const decoded = decodeNotification(update.notification);
							if (decoded._tag === "malformed") {
								log.warn("codex.decode_failed", {
									method: decoded.method,
									bytes: Buffer.byteLength(
										JSON.stringify(update.notification.params) ?? "",
									),
								});
								continue;
							}
							if (decoded._tag === "unknown") {
								const count =
									(this.unknownMethods.get(decoded.method) ?? 0) + 1;
								this.unknownMethods.set(decoded.method, count);
								log.debug("codex.notification_unknown", {
									method: decoded.method,
									count,
								});
								continue;
							}
							const unread =
								decoded.method === "turn/started"
									? child.unclaimed.indexOf(decoded.params.turn.id)
									: -1;
							if (unread >= 0) child.unclaimed.splice(unread, 1);
							if (decoded.method === "serverRequest/resolved") {
								if (decoded.params.threadId === current.threadId)
									yield* active.interactions.resolve(decoded.params.requestId);
								continue;
							}
							if (
								decoded.method === "turn/started" &&
								decoded.params.threadId === current.threadId &&
								(decoded.params.turn.id === active.state.acceptedTurnId ||
									(active.state.manualCompaction &&
										!active.state.acceptedTurnId))
							)
								yield* acceptInput();
							// J2, J3 (AMENDMENT-2026-11-16): an echo joins the steer its clientId names, and
							// only on its thread's executing turn while that turn is open. Every supported
							// Codex echoes the clientUserMessageId conduit sends, so an echo without one is
							// never a steer (108). Codex sends each userMessage as item/started and
							// item/completed; only item/started joins, so one echo consumes one steer. On
							// its host's turn the steer joins that run; once that turn ended unechoed, the
							// later turn that runs it starts the steer's own Run (J4). An echo naming any
							// other turn takes nothing (failure modes 90, 91, 109).
							if (
								decoded.method === "item/started" &&
								decoded.params.item.type === "userMessage" &&
								!("raw" in decoded.params.item)
							) {
								const { clientId } = decoded.params.item;
								const { threadId, turnId } = decoded.params;
								const steer =
									clientId != null &&
									threadId === current.threadId &&
									turnId === active.state.executingTurnId &&
									!active.state.settled
										? current.steers.get(clientId)
										: undefined;
								if (steer) {
									const { input: steered } = steer;
									current.steers.delete(steered.inputId);
									// The steer lands at its echo, once Codex has read it. Placed at its
									// reply, which the client settles ahead of queued notifications, it
									// would land above output and echoes Codex sent before reading it
									// (verify-steer-placement).
									// The steer lands at its echo, once Codex has read it. Placed at its
									// reply, which the client settles ahead of queued notifications, it
									// would land above output and echoes Codex sent before reading it
									// (verify-steer-placement).
									yield* this.placeUserMessage(steered, steer.sink);
									yield* this.sinks.releaseSinkEffect(steer.sink);
									if (
										steer.host !== active &&
										steered.runId &&
										!active.state.items.runId
									) {
										active.state = {
											...active.state,
											items: { ...active.state.items, runId: steered.runId },
										};
										active.runIds.add(steered.runId);
									}
									if (steered.runId && active.state.items.runId)
										yield* push("run.started", {
											inputId: steered.inputId,
											requestedRunId: steered.runId,
											...(steered.continuation
												? {
														userMessageId: steered.continuation.cutOffMessageId,
													}
												: {}),
										});
									const steerMessageId =
										steered.continuation?.cutOffMessageId ?? steered.inputId;
									yield* push(
										"message.created",
										{
											sessionId: steered.sessionId,
											messageId: steerMessageId,
											role: "user",
										},
										{ source: "codex.native-turn" },
									);
									const [items, reply] = startCodexSteerReply(
										{ ...active.state.items, now: Date.now() },
										steerMessageId,
										createEventId(),
									);
									active.state = { ...active.state, items };
									yield* Effect.forEach(reply, (event) => sink.push(event), {
										discard: true,
									});
								}
							}
							const result = yield* apply(
								handleCodexTurnNotification(active.state, decoded, update.at),
							);
							if (
								decoded.method === "item/started" ||
								decoded.method === "item/completed"
							)
								yield* active.interactions.itemMapped(decoded.params.item.id);
							if (result) return result;
						}
						return undefined;
					}).pipe(
						Effect.catch((cause) => {
							if (active.state.settled) return Effect.fail(cause);
							const failure = turnFailure(cause);
							if (failure.code === "provider_unavailable" && current.child)
								current.child.dead = true;
							return apply(
								failCodexTurn(
									active.state,
									failure.code,
									failure.message,
									Date.now(),
								),
							);
						}),
					);
					// CONTRACT 841-844: a Codex Run ends at its result, so the wake end carries one.
					if (wake && accepted)
						yield* push("evidence.turn_ended", {
							label: "",
							result:
								outcome && "error" in outcome && outcome.error
									? { outcome: outcome.status, code: outcome.error.code }
									: {
											outcome:
												outcome && outcome.status !== "cancelled"
													? outcome.status
													: "error",
										},
						});
					if (current.active === active)
						yield* push("session.status", {
							sessionId: input.sessionId,
							status: "idle",
						});
					return this.result(
						outcome ?? {
							status: "error",
							tokens: active.state.items.tokens,
							error: {
								code: "provider_error",
								message: "Codex turn ended without an outcome",
							},
						},
						Date.now() - now,
					);
				}),
			).pipe(
				Effect.mapError(
					(cause): SessionFailure => ({
						operation: "persist Codex turn",
						message:
							cause instanceof Error
								? cause.message
								: "Could not persist Codex turn",
					}),
				),
				Effect.ensuring(
					Effect.gen({ self: this }, function* () {
						yield* active.interactions.interrupt();
						if (current.active === active) {
							current.busy = false;
							current.active = undefined;
						}
						// The wake below starts from this goal.
						current.goalState = active.state.goalState;
						yield* Deferred.succeed(active.started, undefined);
						// A turn start that arrived while this loop held the session and that
						// it never read is a wake (F243). A dead child still holds its rows and
						// then its failure: the producer offers the failure last.
						const child = current.child;
						const turnId = child?.unclaimed[0];
						if (child && turnId && current.last && !current.busy) {
							child.unclaimed.shift();
							current.busy = true;
							yield* this.wake(current.last, turnId);
						}
					}),
				),
			);
		});
	}

	interrupt(
		sessionId: string,
		runIds?: readonly string[],
	): Effect.Effect<void, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			const session = this.sessions.get(sessionId);
			if (!session) return;
			const active = session.active;
			// An empty cohort names no send, so it reaches only a wake (no Runs of its own), as Claude's.
			const wakeStop = runIds?.length === 0 && active?.runIds.size === 0;
			if (runIds && !wakeStop && !runIds.some((id) => active?.runIds.has(id)))
				return;
			session.subagents?.beginInterrupt();
			if (!active) {
				yield* this.interruptChildren(session);
				return;
			}
			const child = session.child;
			const threadId = session.threadId;
			const children = session.subagents?.runningTurns ?? [];
			active.cancelRequested = true;
			active.state = { ...active.state, interruptRequested: true };
			yield* Deferred.succeed(active.cancelled, undefined);
			yield* active.interactions.interrupt();
			if (!active.submitted) return;
			yield* Deferred.await(active.started);
			if (session.active && session.active !== active) return;
			if (active.state.settled || active.interruptSent || !child || !threadId) {
				yield* this.interruptChildren(session, children, active.sink, child);
				return;
			}
			active.interruptSent = true;
			// Stop is not a goal action: an interrupt leaves the goal active (CONTRACT.md 2057).
			const turnId = active.state.executingTurnId;
			if (!turnId) {
				yield* this.interruptChildren(session, children, active.sink, child);
				yield* Queue.offer(child.updates, { interrupted: active });
				return;
			}
			yield* child.client
				.request(
					"turn/interrupt",
					{ threadId, turnId },
					TurnInterruptResponseSchema,
				)
				.pipe(
					Effect.mapError(
						(cause): SessionFailure => ({
							operation: "interrupt",
							message: turnFailure(cause).message,
						}),
					),
				);
			yield* this.interruptChildren(session, children, active.sink, child);
			yield* Queue.offer(child.updates, { interrupted: active });
		});
	}

	private interruptChildren(
		session: CodexSession,
		turns = session.subagents?.runningTurns ?? [],
		ownerSink?: EventSink,
		child = session.child,
	) {
		return Effect.gen(function* () {
			for (const target of turns) {
				if (child)
					yield* child.client
						.request("turn/interrupt", target, TurnInterruptResponseSchema)
						.pipe(
							Effect.catch((cause) =>
								Effect.sync(() =>
									log.warn("codex.child_interrupt_failed", {
										threadId: target.threadId,
										message: turnFailure(cause).message,
									}),
								),
							),
						);
			}
			yield* session.subagents?.interrupt(
				"interrupted",
				undefined,
				ownerSink,
			) ?? Effect.void;
		}).pipe(
			Effect.mapError(
				(cause): SessionFailure => ({
					operation: "interrupt subagents",
					message: turnFailure(cause).message,
				}),
			),
		);
	}

	hasPendingSubagentFinalizers(sessionId: string): boolean {
		return this.sessions.get(sessionId)?.subagents?.hasRunning ?? false;
	}

	/**
	 * 8.4 (CONTRACT.md 2860-2867): Stop tasks terminates one background terminal, then re-reads the
	 * set (8.2, 2792), so the terminal leaves only when a later list omits it (8.3, 2817). Gap
	 * (2866): `terminated: false` is a failed stop while that list still names the terminal; it
	 * fails once, and the reactor never retries it. When the list omits it, the terminal has ended
	 * and the stop is done, so the reply never races that list's snapshot to the ledger.
	 */
	stopTask(
		sessionId: string,
		taskId: string,
	): Effect.Effect<void, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			const session = this.sessions.get(sessionId);
			const child = session?.child;
			const threadId = session?.threadId;
			if (!session || !child || child.dead || !threadId)
				return yield* Effect.fail<SessionFailure>({
					operation: "stop-task",
					message: "Codex is not running this session in this runner",
				});
			const answer = yield* Effect.result(
				child.client.request(
					"thread/backgroundTerminals/terminate",
					{ threadId, processId: taskId },
					ThreadBackgroundTerminalsTerminateResponseSchema,
				),
			);
			const listed = yield* this.refreshTerminals(
				sessionId,
				session,
				listTerminals(child.client),
			);
			if (listed && !listed.some(({ processId }) => processId === taskId))
				return;
			if (answer._tag === "Failure")
				return yield* Effect.fail<SessionFailure>({
					operation: "stop-task",
					message: turnFailure(answer.failure).message,
				});
			if (!answer.success.terminated)
				return yield* Effect.fail<SessionFailure>({
					operation: "stop-task",
					message: `Codex did not stop background terminal ${taskId}`,
				});
		});
	}

	private steer(
		session: CodexSession,
		input: CodexPayloadTurn,
		sink: EventSink,
		claim: () => boolean,
	): Effect.Effect<TurnResult, SessionFailure> {
		return Effect.scoped(
			Effect.gen({ self: this }, function* () {
				const declined: TurnResult = {
					status: "steer-declined",
					tokens: { input: 0, output: 0 },
					cost: 0,
					durationMs: 0,
					providerStateUpdates: [],
				};
				const active = session.active;
				const sinkId = this.sinks.sinkId(sink);
				if (
					input.prompt.trim() === "/compact" ||
					active?.state.manualCompaction
				)
					return declined;
				if (active && !active.state.settled && !active.cancelRequested)
					yield* Deferred.await(active.started);
				if (session.active !== active) return declined;
				if (
					!active ||
					active.state.settled ||
					active.cancelRequested ||
					!active.state.executingTurnId ||
					!session.child ||
					!session.threadId ||
					!sinkId
				)
					return declined;
				if (!claim()) return { ...declined, status: "cancelled" as const };
				if (input.runId) active.runIds.add(input.runId);
				// Registered before the request: Codex may echo the steer before its reply is read.
				// The steer's sink outlives its reply: a turn Codex starts for it once this one ended
				// runs on it (J4).
				this.sinks.retainSink(sink);
				session.steers.set(input.inputId, { input, sink, host: active });
				const reply = yield* session.child.client
					.request(
						"turn/steer",
						{
							threadId: session.threadId,
							expectedTurnId: active.state.executingTurnId,
							clientUserMessageId: input.inputId,
							input: [
								{ type: "text", text: input.prompt, text_elements: [] },
								...(input.images ?? []).map(({ dataUrl }) => ({
									type: "image",
									url: dataUrl,
								})),
							],
						},
						TurnSteerResponseSchema,
					)
					.pipe(Effect.option);
				if (Option.isNone(reply)) {
					session.steers.delete(input.inputId);
					yield* this.sinks.releaseSinkEffect(sink);
					return declined;
				}
				// The reply neither places nor joins the steer: its echo does both (J2).
				session.last = { input, sink };
				return { ...declined, status: "accepted" as const };
			}),
		).pipe(
			Effect.mapError(
				(cause): SessionFailure => ({
					operation: "steer",
					message: turnFailure(cause).message,
				}),
			),
		);
	}

	/**
	 * Launches the session's app-server and thread with no turn, for a goal action made while none
	 * was live (1xjj0; CONTRACT.md 8.6). The turns Codex then starts on the goal run as wakes.
	 */
	preWarm(
		command: Extract<SessionCommand, { type: "pre-warm" }>,
	): Effect.Effect<void, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			const input: SessionTurn = {
				...command.input,
				inputId: createEventId(),
				prompt: "",
				history: [],
			};
			const session = yield* this.sessionFor(input);
			// A fork's first send seeds its thread; a goal waits for that send (the same 8.5 hold).
			if (session.forkSeedPending) return;
			session.last ??= {
				input,
				sink: this.sinks.makeSessionSink(
					`launch:${input.inputId}`,
					input.sessionId,
				),
			};
			yield* this.open(session, input).pipe(
				Effect.mapError(
					(cause): SessionFailure => ({
						operation: "pre-warm",
						...turnFailure(cause),
					}),
				),
			);
		});
	}

	/**
	 * A goal action as Codex's native goal request (8.5, 8.6): the reply's goal is the action's
	 * answer, correlated by its command id; "/goal" alone is the unconfirmed action's re-read.
	 */
	sendNativeCommand(
		sessionId: string,
		commandId: string,
		text: string,
		loop?: Queue.Queue<ChildUpdate>,
	): Effect.Effect<void, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			// Main reloads every unanswered command after a restart, which this runner may outlive.
			if (this.nativeCommandIds.has(commandId)) return;
			const session = this.sessions.get(sessionId);
			const command = parseCodexGoalCommand(text);
			const child = session?.child;
			const threadId = session?.threadId;
			if (!command)
				return yield* Effect.fail({
					operation: "native-command",
					message: `Not a Codex goal command: ${text}`,
				});
			// Main keeps it and launches this session's provider for it (1xjj0).
			if (!session || !child || child.dead || !threadId)
				return yield* Effect.fail({
					operation: "native-command",
					message: "No live Codex thread",
					code: "native_command_not_live",
				});
			this.nativeCommandIds.add(commandId);
			// A send's turn goes first when it is starting: Codex would start the goal's own turn on
			// an idle thread and refuse the send's turn/start behind it.
			const starting = session.active;
			if (starting && !starting.submitted && !starting.state.settled)
				yield* Deferred.await(starting.started);
			// The command is delivered once sent: an unanswered request leaves the action to the
			// ledger's deadline (8.5, CONTRACT.md 2937), whose re-read settles it, not a failed send.
			const deliver = Effect.gen({ self: this }, function* () {
				const result =
					command.type === "clear"
						? yield* child.client
								.request(
									"thread/goal/clear",
									{ threadId, origin: "user" },
									ThreadGoalClearResponseSchema,
								)
								.pipe(Effect.as({ goal: null }))
						: command.type === "show"
							? yield* child.client.request(
									"thread/goal/get",
									{ threadId },
									ThreadGoalGetResponseSchema,
								)
							: yield* child.client.request(
									"thread/goal/set",
									{
										threadId,
										origin: "user",
										status: command.type === "pause" ? "paused" : "active",
										...(command.type === "set"
											? { objective: command.objective }
											: {}),
									},
									ThreadGoalSetResponseSchema,
								);
				const read = command.type === "show";
				const answer = Effect.gen({ self: this }, function* () {
					const previous = session.active?.state.goalState ??
						session.goalState ?? { sessionId, goal: null };
					// Notifications behind the reply may have applied first: a reply older than the newest
					// notified goal answers the command and leaves the goal as it is (8.6 ordering).
					const stale =
						(result.goal?.updatedAt ?? Number.POSITIVE_INFINITY) <
						(session.goalUpdatedAt ?? 0);
					// A read with no goal changes nothing a Met or Cleared goal shows (8.6).
					if (
						!(read && !result.goal && previous.goal === null) &&
						!(read && stale)
					)
						yield* this.pushGoal(
							sessionId,
							session,
							stale
								? undefined
								: result.goal
									? {
											_tag: "known",
											method: "thread/goal/updated",
											params: { threadId, goal: result.goal },
										}
									: {
											_tag: "known",
											method: "thread/goal/cleared",
											params: { threadId },
										},
							read ? undefined : commandId,
						);
					// Codex answers each request, so its reply is the command's completion (8.5).
					const sink = session.active?.sink ?? session.last?.sink;
					if (sink)
						yield* sink.push({
							eventId: createEventId(),
							type: "evidence.command_receipt",
							providerId: "codex",
							sessionId,
							providerRefs: { providerSessionId: threadId },
							rawSource: { kind: "codex.app-server.translator" },
							createdAt: Date.now(),
							data: { label: "", commandId, state: "completed" },
						});
				});
				// A turn's loop answers in order with its own events, as a goal notification does while
				// the session is busy: its state lags the wire, so an answer now would undo the turn's
				// later goal state (lane-3227 audit 33). With no turn running, the answer goes now.
				const queue = loop ?? (session.busy ? child.updates : undefined);
				yield* queue ? Queue.offer(queue, { answer }) : answer;
			});
			yield* deliver.pipe(
				Effect.catch((cause) =>
					Effect.sync(() =>
						log.warn("codex.native_command_failed", {
							commandId,
							message: turnFailure(cause).message,
						}),
					),
				),
				Effect.forkIn(this.scope),
			);
		});
	}

	/**
	 * Codex's goal as facts, pushed on the session's sink. A reply names the command it answers;
	 * with no turn running the session keeps it, so a later turn starts from it, not a stale copy.
	 */
	private pushGoal(
		sessionId: string,
		session: CodexSession,
		notification:
			| Extract<
					KnownNotification,
					{ method: "thread/goal/updated" | "thread/goal/cleared" }
			  >
			| undefined,
		replyTo?: string,
	) {
		const sink = session.active?.sink ?? session.last?.sink;
		const { active } = session;
		const previous = active?.state.goalState ??
			session.goalState ?? { sessionId, goal: null };
		const facts = notification
			? codexGoalFacts(
					previous,
					notification,
					Date.now(),
					// A wake not yet set up is a turn running; a turn held for its successor is not.
					session.busy &&
						(active === undefined ||
							active.state.executingTurnId !== undefined),
				).facts
			: previous;
		// No turn loop holds the goal yet, so the session keeps it for the next one.
		if (!session.busy || active === undefined) session.goalState = facts;
		const data = replyTo ? { ...facts, replyTo } : facts;
		return sink
			? sink.push({
					eventId: createEventId(),
					type: "session.goal_changed",
					providerId: "codex",
					sessionId,
					providerRefs: { providerSessionId: session.threadId ?? sessionId },
					rawSource: { kind: "codex.app-server.translator" },
					createdAt: Date.now(),
					data,
				})
			: Effect.void;
	}

	applySettings(_sessionId: string, _settings: LiveSettings) {
		return Effect.void;
	}

	endSession(sessionId: string) {
		return Effect.gen({ self: this }, function* () {
			const session = this.sessions.get(sessionId);
			if (!session) return;
			yield* this.interrupt(sessionId).pipe(
				Effect.catch((failure) =>
					Effect.sync(() => log.warn("codex.interrupt_failed", failure)),
				),
			);
			if (session.child) yield* Scope.close(session.child.scope, Exit.void);
			this.sessions.delete(sessionId);
		});
	}

	shutdown() {
		return Effect.forEach(this.sessions.keys(), (id) => this.endSession(id), {
			discard: true,
		});
	}
	getResumeSessionIdEffect(sessionId: string) {
		return Effect.sync(() => this.sessions.get(sessionId)?.threadId);
	}

	private open(session: CodexSession, input: CodexPayloadTurn) {
		return Effect.gen({ self: this }, function* () {
			if (session.child && !session.child.dead) return session.child;
			const previousPid = session.controllerPid;
			if (previousPid && previousPid !== process.pid) {
				// Retirement is acknowledged before the old process exits.
				// Match Cursor's bounded wait; never take a live controller.
				yield* Effect.gen(function* () {
					while (runnerPidAlive(previousPid)) yield* Effect.sleep("50 millis");
				}).pipe(
					Effect.timeoutOrElse({
						duration: "5 seconds",
						orElse: () =>
							Effect.fail({
								code: "agent_busy" as const,
								message: "Codex session is owned by another live runner",
							}),
					}),
				);
			}
			if (session.child) yield* Scope.close(session.child.scope, Exit.void);
			session.child = undefined;
			const scope = yield* Scope.fork(this.scope);
			return yield* Effect.gen({ self: this }, function* () {
				const { env } = yield* prepareCodexAccount(
					input.account,
					this.deps.daemonConfigDir,
					this.deps.environment?.() ?? process.env,
				);
				delete env["CODEX_HOME"];
				if (session.codexHome) env["CODEX_HOME"] = session.codexHome;
				const transport = yield* openAppServerTransport({
					env,
					cwd: session.cwd,
					scenario: "codex-turn",
				});
				const client = yield* connectAppServer(transport, {
					clientInfo: { name: "conduit", title: "Conduit", version: "1.0.0" },
					onServerRequest: (method, params, id) => {
						const active = session.active;
						if (method === "item/tool/call")
							return (
								answerServerMark(
									params,
									this.deps.markServer ??
										(() => Effect.fail("No daemon to mark the server")),
								) ??
								answerConduitToolCall(
									params,
									active?.state.items.runId,
									!active ||
										active.cancelRequested ||
										active.state.settled ||
										(isRecord(params) &&
											params["threadId"] === active.state.items.threadId &&
											active.state.items.nativeTurnId !== undefined &&
											params["turnId"] !== active.state.items.nativeTurnId),
									this.deps.callConduitTool ??
										(() => Effect.fail("No daemon to answer the tool")),
								)
							);
						const interaction: Effect.Effect<unknown, unknown> | undefined =
							active?.interactions.request(method, params, id);
						const foreignRootTurn =
							active?.state.items.nativeTurnId !== undefined &&
							isRecord(params) &&
							params["threadId"] !== active.state.items.threadId &&
							params["turnId"] === active.state.items.nativeTurnId;
						const childRequest = foreignRootTurn
							? undefined
							: session.subagents?.request(method, params, id);
						if (childRequest) return childRequest;
						if (!active || !interaction) return undefined;
						if (
							isRecord(params) &&
							(params["threadId"] !== active.state.items.threadId ||
								(params["turnId"] != null &&
									active.state.items.nativeTurnId !== undefined &&
									params["turnId"] !== active.state.items.nativeTurnId))
						)
							return interaction;
						// Callbacks can overtake the matching notification's durable intake.
						return Deferred.await(active.started).pipe(
							Effect.flatMap((turnId) =>
								!turnId ||
								session.active !== active ||
								active.cancelRequested ||
								active.state.settled
									? active.interactions
											.interrupt()
											.pipe(Effect.andThen(interaction))
									: interaction,
							),
						);
					},
				});
				const updates = yield* Queue.unbounded<ChildUpdate>();
				const child: CodexChild = {
					scope,
					client,
					updates,
					dead: false,
					unclaimed: [],
				};
				yield* Effect.addFinalizer(() =>
					Queue.offer(updates, {
						failure: new AppServerExited({
							code: null,
							signal: null,
							stderrTail: "Codex runner closed the app-server",
						}),
					}),
				);
				yield* Stream.runForEach(client.notifications, (notification) =>
					Effect.gen({ self: this }, function* () {
						const decoded = decodeNotification(notification);
						if (
							decoded._tag === "known" &&
							(yield* session.subagents?.handle(decoded) ??
								Effect.succeed(false))
						)
							return;
						if (
							decoded._tag === "known" &&
							decoded.method === "account/rateLimits/updated"
						) {
							const limitId = decoded.params.rateLimits.limitId ?? "codex";
							const snapshot = mergeCodexRateLimits(
								session.rateLimits.get(limitId),
								{ ...decoded.params.rateLimits, limitId },
							);
							session.rateLimits.set(limitId, snapshot);
							yield* this.emit({
								type: "account-usage",
								accountId: input.account?.id ?? input.instanceId ?? "codex",
								harness: "codex",
								reading: codexUsageReading({ rateLimits: snapshot }, true),
							});
							return;
						}
						if (
							decoded._tag === "known" &&
							decoded.method === "thread/goal/updated" &&
							decoded.params.threadId === session.threadId
						)
							session.goalUpdatedAt = Math.max(
								session.goalUpdatedAt ?? 0,
								decoded.params.goal.updatedAt,
							);
						// With no turn running, a goal change applies now: queued, the next turn would read
						// it late and could undo a newer goal action (8.6 ordering).
						if (
							!session.busy &&
							decoded._tag === "known" &&
							(decoded.method === "thread/goal/updated" ||
								decoded.method === "thread/goal/cleared") &&
							decoded.params.threadId === session.threadId
						)
							return yield* this.pushGoal(
								input.sessionId,
								session,
								decoded,
							).pipe(Effect.ignore);
						// Claimed before the offer: a send arriving now steers into the wake.
						if (
							!session.busy &&
							session.last &&
							decoded._tag === "known" &&
							decoded.method === "turn/started" &&
							decoded.params.threadId === session.threadId
						) {
							session.busy = true;
							yield* this.wake(session.last, decoded.params.turn.id);
						} else if (
							decoded._tag === "known" &&
							decoded.method === "turn/started" &&
							decoded.params.threadId === session.threadId
						)
							child.unclaimed.push(decoded.params.turn.id);
						yield* Queue.offer(updates, {
							notification,
							at: yield* Clock.currentTimeMillis,
						});
						if (
							decoded._tag === "known" &&
							decoded.method === "item/completed" &&
							decoded.params.item.type === "commandExecution" &&
							decoded.params.threadId === session.threadId
						) {
							if (session.terminals.rows.has(decoded.params.item.id))
								yield* closeTerminalRow(session, decoded).pipe(
									Effect.forkIn(scope),
								);
							else
								session.terminals.finished.set(decoded.params.item.id, decoded);
						}
						// 8.2 (CONTRACT.md 2791-2793): re-read at turn completion and at a terminal
						// command's start or finish, a late one included. The re-read sends what the
						// frame itself reports first.
						if (
							decoded._tag === "known" &&
							(decoded.method === "turn/completed" ||
								((decoded.method === "item/started" ||
									decoded.method === "item/completed") &&
									decoded.params.item.type === "commandExecution")) &&
							decoded.params.threadId === session.threadId
						) {
							const now = Date.now();
							const { threadId, terminals } = session;
							terminals.facts.push(
								...readCommandFrame(terminals.commands, decoded, now).map(
									(data) => ({
										...taskEvidence(input.sessionId, threadId, now),
										type: "evidence.task_event" as const,
										data,
									}),
								),
							);
							yield* this.refreshTerminals(
								input.sessionId,
								session,
								listTerminals(client),
							).pipe(Effect.forkIn(scope));
						}
					}),
				).pipe(
					Effect.catch((failure) =>
						Effect.gen(function* () {
							child.dead = true;
							yield* session.subagents
								?.interrupt("error", turnFailure(failure).message)
								.pipe(Effect.ignore) ?? Effect.void;
							yield* Queue.offer(updates, { failure });
						}),
					),
					Effect.forkIn(scope),
				);
				yield* transport.exit.pipe(
					Effect.tap(() =>
						Effect.sync(() => {
							child.dead = true;
						}),
					),
					Effect.forkIn(scope),
				);
				const start = () =>
					client
						.request(
							"thread/start",
							{
								cwd: session.cwd,
								model: input.model?.modelId,
								dynamicTools: [
									SERVER_MARK_TOOL,
									...codexConduitTools(this.deps.conduitTools ?? []),
								],
							},
							ThreadStartResponseSchema,
						)
						.pipe(
							Effect.tap(() =>
								Effect.sync(() => {
									session.inheritedThreadIds = undefined;
								}),
							),
						);
				const fork = () =>
					client
						.request(
							"thread/fork",
							{
								...session.forkSource,
								cwd: session.cwd,
								model: input.model?.modelId,
								excludeTurns: true,
							},
							ThreadForkResponseSchema,
						)
						.pipe(
							Effect.catch(
								(
									failure,
								): Effect.Effect<
									typeof ThreadStartResponseSchema.Type,
									unknown
								> => {
									if (
										failure instanceof AppServerRpcError &&
										/no (?:archived )?rollout found|(?:thread|rollout|turn)(?:Id)? not found\b|(?:thread|rollout|turn) id \S+ (?:was )?not found\b/i.test(
											failure.message,
										) &&
										session.resumeFallbackDigest &&
										!input.rewind
									) {
										session.forkSource = undefined;
										session.forkSeedPending = true;
										session.continuationKind = "transcript-digest";
										session.continuationInputId = input.inputId;
										return start();
									}
									return Effect.fail(
										failure instanceof AppServerRpcError
											? {
													code: "codex_fork_failed" as const,
													message: `Could not fork Codex thread ${session.forkSource?.threadId}: ${failure.message}`,
												}
											: failure,
									);
								},
							),
						);
				const resume = () =>
					client.request(
						"thread/resume",
						{
							threadId: session.threadId,
							excludeTurns: true,
							cwd: session.cwd,
							model: input.model?.modelId,
						},
						ThreadResumeResponseSchema,
					);
				const thread = session.threadId
					? yield* resume().pipe(
							Effect.catch(
								(
									cause,
								): Effect.Effect<
									typeof ThreadResumeResponseSchema.Type,
									unknown
								> => {
									if (
										!(cause instanceof AppServerRpcError) ||
										cause.code !== -32600 ||
										!/no (?:archived )?rollout found|archived/i.test(
											cause.message,
										)
									)
										return Effect.fail(cause);
									return Effect.gen(function* () {
										yield* client
											.request(
												"thread/unarchive",
												{ threadId: session.threadId },
												ThreadUnarchiveResponseSchema,
											)
											.pipe(
												Effect.catch((failure) =>
													failure instanceof AppServerRpcError
														? Effect.void
														: Effect.fail(failure),
												),
											);
										return yield* resume().pipe(
											Effect.catch(
												(
													failure,
												): Effect.Effect<
													typeof ThreadResumeResponseSchema.Type,
													unknown
												> => {
													if (
														failure instanceof AppServerRpcError &&
														/no (?:archived )?rollout found|(?:thread|rollout).*(?:not found|missing)/i.test(
															failure.message,
														) &&
														session.resumeFallbackDigest &&
														!input.rewind
													) {
														session.forkSeedPending = true;
														session.continuationKind = "transcript-digest";
														return start();
													}
													return Effect.fail(
														failure instanceof AppServerRpcError
															? {
																	code: "codex_thread_missing" as const,
																	message: `Could not resume Codex thread ${session.threadId}: ${failure.message}`,
																}
															: failure,
													);
												},
											),
										);
									});
								},
							),
						)
					: yield* session.forkSource ? fork() : start();
				if (!session.forkSeedPending) session.resumeFallbackDigest = undefined;
				session.threadId = thread.thread.id;
				yield* this.persistIdentity(input.sessionId, session, thread.thread.id);
				session.forkSource = undefined;
				session.controllerPid = process.pid;
				session.child = child;
				yield* this.childOpened(input.sessionId, session, client, child, scope);
				return child;
			}).pipe(
				Effect.provideService(Scope.Scope, scope),
				Effect.onError(() => Scope.close(scope, Exit.void)),
			);
		}).pipe(session.opening.withPermits(1));
	}

	/**
	 * 8.2 (CONTRACT.md 2792): re-read on reconnect; terminals of one that has gone are gone with it.
	 * 6.1, L5: a child replacing another is a new query, so its set carries a raised label and ends
	 * the old one's scope (819ve.15). A new app-server runs no terminals yet, so that set is empty,
	 * as a replacing Claude query's is (8.3), and goes before open returns with no list to fail
	 * (819ve.22; a failed list sends nothing, 2817): the next turn's send is on the old label, so
	 * its rows must follow the raise. The old terminals' rows wait for no finish: only their own
	 * app-server could report one.
	 */
	private childOpened(
		sessionId: string,
		session: CodexSession,
		client: AppServerClient,
		child: object,
		scope: Scope.Scope,
	) {
		const refresh = this.refreshTerminals(
			sessionId,
			session,
			listTerminals(client),
		).pipe(Effect.forkIn(scope), Effect.asVoid);
		if (!this.deps.queryStarted?.(child)) return refresh;
		session.terminals.sent = undefined;
		session.terminals.commands.clear();
		session.terminals.rows.clear();
		return this.refreshTerminals(sessionId, session, () =>
			Effect.succeed([]),
		).pipe(Effect.andThen(refresh));
	}

	/**
	 * 8.2 (CONTRACT.md 2791-2793): re-reads the thread's background terminals, sends the Task Run
	 * facts its frames reported, then the list of its runs (8.3, hyx7k.12): the terminals that
	 * outlived their turn and have not ended, whatever a list read earlier still names. Gap (2791): a
	 * list equal to the one last sent sends nothing; the first always sends, so a reattach has a
	 * snapshot to replay (8.3, 2812-2815). Gap (2817): a failed list sends only the facts. Returns
	 * the read terminals, if any were read.
	 */
	private refreshTerminals<E>(
		sessionId: string,
		session: CodexSession,
		read: (
			threadId: string,
		) => Effect.Effect<
			typeof ThreadBackgroundTerminalsListResponseSchema.Type.data,
			E
		>,
	) {
		const table = this.deps.tasks;
		return session.terminals.lock
			.withPermits(1)(
				Effect.gen(function* () {
					const threadId = session.threadId;
					const sink = session.active?.sink ?? session.last?.sink;
					if (!threadId || !sink) return undefined;
					const { commands, facts } = session.terminals;
					const answer = yield* Effect.result(read(threadId));
					const now = Date.now();
					const listed = listedCommands(
						commands,
						Result.getOrElse(answer, () => []),
						now,
					);
					// Every terminal needs the runner, one whose turn still runs too (8.3).
					if (table && Result.isSuccess(answer)) {
						table.session(sessionId).list(
							listed.map(({ key, taskType, description, firstSeenAt }) => ({
								id: key.taskId,
								type: taskType,
								description,
								firstSeenAt,
							})),
						);
						table.markListsKnown();
					}
					yield* sendFacts(facts, sink);
					const terminals = yield* Effect.fromResult(answer);
					const tasks = outlivedCommands(commands, listed);
					const sent = JSON.stringify(tasks);
					if (sent === session.terminals.sent) return terminals;
					yield* sink.push({
						...taskEvidence(sessionId, threadId, now),
						type: "evidence.tasks_snapshot",
						data: { label: "", tasks },
					});
					session.terminals.sent = sent;
					return terminals;
				}),
			)
			.pipe(
				Effect.catch((cause) =>
					Effect.sync(() => {
						log.warn("codex.terminals_list_failed", {
							sessionId,
							message: turnFailure(cause).message,
						});
						return undefined;
					}),
				),
			);
	}

	private persistIdentity(
		sessionId: string,
		session: CodexSession,
		threadId: string,
	) {
		return Effect.try(() =>
			writeCodexSessionIdentity(this.deps.daemonConfigDir, sessionId, {
				threadId,
				cwd: session.cwd,
				controllerPid: process.pid,
				...(session.inheritedThreadIds
					? { inheritedThreadIds: session.inheritedThreadIds }
					: {}),
				...(session.codexHome ? { codexHome: session.codexHome } : {}),
				...(session.forkSeedPending ? { forkSeedPending: true } : {}),
				...(session.resumeFallbackDigest
					? { resumeFallbackDigest: session.resumeFallbackDigest }
					: {}),
				...(session.continuationKind
					? { continuationKind: session.continuationKind }
					: {}),
				...(session.continuationInputId
					? { continuationInputId: session.continuationInputId }
					: {}),
			}),
		);
	}

	private result(
		outcome: Pick<TurnResult, "status" | "tokens" | "error">,
		durationMs: number,
	): TurnResult {
		return {
			...outcome,
			cost: 0,
			durationMs,
			...(outcome.error
				? { error: { ...outcome.error, retryHandled: true } }
				: {}),
			providerStateUpdates: [],
		};
	}
}

export const makeCodexSessionRunner = (
	deps: CodexRunnerDeps,
	emit: (
		output: SessionOutput,
	) => Effect.Effect<SessionOutputReply, SessionFailure>,
	onTurnStateChanged?: (inFlight: boolean) => void,
) =>
	makeInProcessSessionRunner(
		(sinks) =>
			Effect.gen(function* () {
				const scope = yield* Effect.scope;
				return new CodexRunnerPayload(
					deps,
					sinks,
					emit,
					scope,
					onTurnStateChanged,
				);
			}),
		emit,
	);
