import {
	type Array as Arr,
	type Cause,
	Context,
	Effect,
	Fiber,
	Layer,
	Option,
	Predicate,
	Queue,
	type Scope,
	Stream,
} from "effect";
import { Rpc, type RpcGroup, RpcSchema } from "effect/rpc";
import type { UsageReading } from "../contracts/limit-recovery.js";
import {
	type DraftListItem,
	type InputDraftEnvelope,
	type OpenCodeInstance,
	type PageToolsSettings,
	type ProjectSetting,
	type PublicDaemonSettings,
	type ServerStatus,
	type ShellEnvelope,
	WsRpcError,
	WsRpcGroup,
} from "../contracts/ws-rpc.js";
import { SessionActivityTag } from "../domain/daemon/Services/session-activity.js";
import { SessionDirectory } from "../domain/daemon/Services/session-directory.js";
import { subscribeAlerts } from "../domain/project-services/Services/alerts.js";
import { subscribeApprovals } from "../domain/project-services/Services/approvals-subscription.js";
import { InputDraftsTag } from "../domain/project-services/Services/input-drafts.js";
import { subscribeProjectSettings } from "../domain/project-services/Services/project-settings.js";
import { subscribePtys } from "../domain/project-services/Services/pty-subscription.js";
import { RecapServiceTag } from "../domain/project-services/Services/recap-service.js";
import { subscribeRootTasks } from "../domain/project-services/Services/root-tasks-subscription.js";
import { ConfigTag } from "../domain/project-services/Services/services.js";
import { subscribeSessionDetail } from "../domain/project-services/Services/session-detail-subscription.js";
import { subscribeSessionFamily } from "../domain/project-services/Services/session-family-subscription.js";
import { subscribeSessionPromptIndex } from "../domain/project-services/Services/session-prompt-index.js";
import { subscribeShell } from "../domain/project-services/Services/shell-subscription.js";
import { subscribeSessionTodos } from "../domain/project-services/Services/todo-subscription.js";
import * as Failure from "../effect/failure-classification.js";
import type { PairedAccess } from "./environment-access.js";
import {
	CurrentEventDelivery,
	currentEventDelivery,
	deliverEventStream,
	deliverPtyRows,
	deliverSessionRows,
	type subscriptionAudiences,
} from "./event-delivery.js";
import { conversationHandlers } from "./ws-rpc/conversation.js";
import {
	daemonOnlyHandlers,
	subscribeDaemonSettings,
} from "./ws-rpc/daemon.js";
import { filesHandlers } from "./ws-rpc/files.js";
import { instancesHandlers } from "./ws-rpc/instances.js";
import { modelsHandlers, subscribeDraftModels } from "./ws-rpc/models.js";
import { projectsHandlers } from "./ws-rpc/projects.js";
import {
	sessionDiffHandlers,
	subscribeSessionDiff,
} from "./ws-rpc/session-diff.js";
import { sessionSkillsHandlers } from "./ws-rpc/session-skills.js";
import { sessionsHandlers } from "./ws-rpc/sessions.js";
import { settingsHandlers } from "./ws-rpc/settings.js";
import { terminalsHandlers } from "./ws-rpc/terminals.js";

export * from "../contracts/ws-rpc.js";

const unaryHandlers = {
	...daemonOnlyHandlers,
	...projectsHandlers,
	...instancesHandlers,
	...settingsHandlers,
	...terminalsHandlers,
	...filesHandlers,
	...sessionDiffHandlers,
	...sessionSkillsHandlers,
	...modelsHandlers,
	...sessionsHandlers,
	...conversationHandlers,
};

/** The tab views the session while its detail stream is open. */
const subscribeSessionDetailWithPresence = (
	options: Parameters<typeof subscribeSessionDetail>[0],
) =>
	Stream.unwrap(
		Effect.gen(function* () {
			yield* (yield* SessionActivityTag).view(options.sessionId);
			return subscribeSessionDetail(options);
		}),
	);

type WsRpcs = RpcGroup.Rpcs<typeof WsRpcGroup>;

const daemonOnlyStreamHandlers = {
	SubscribeInstances: () =>
		Stream.fail(
			new WsRpcError({ message: "SubscribeInstances requires daemon mode" }),
		),
	SubscribeUsage: () =>
		Stream.fail(
			new WsRpcError({ message: "SubscribeUsage requires daemon mode" }),
		),
	SubscribeServerStatus: () =>
		Stream.fail(
			new WsRpcError({ message: "SubscribeServerStatus requires daemon mode" }),
		),
	SubscribeDaemonSettings: subscribeDaemonSettings,
	SubscribePageTools: () =>
		Stream.fail(
			new WsRpcError({ message: "SubscribePageTools requires daemon mode" }),
		),
	SubscribeBrowserTabs: () =>
		Stream.fail(
			new WsRpcError({ message: "SubscribeBrowserTabs requires daemon mode" }),
		),
};

// Paired interactive clients need composer defaults, never provider configuration.
const composerSetting = (row: ProjectSetting) =>
	[
		"defaultModel",
		"defaultPermissionMode",
		"defaultSessionMode",
		"visibility",
		"harnessDefaults",
		"providerModels",
	].includes(row._tag);
const composerSettings = () =>
	subscribeProjectSettings().pipe(
		Stream.filter(
			(frame) => frame._tag !== "upsert" || composerSetting(frame.item),
		),
		Stream.map((frame) =>
			frame._tag === "snapshot"
				? { ...frame, rows: frame.rows.filter(composerSetting) }
				: frame,
		),
	);

const streamHandlers = {
	SubscribeRecaps: (request) =>
		Stream.unwrap(
			Effect.map(RecapServiceTag, (service) =>
				service.subscribe(request).pipe(
					Stream.mapError(
						(error) =>
							new WsRpcError({
								message: error.message,
								...(error.code === undefined ? {} : { code: error.code }),
							}),
					),
				),
			),
		),
	SubscribeShell: (request) =>
		deliverSessionRows(
			subscribeShell({
				...(request.resumeFromSequence === undefined
					? {}
					: { resumeFromSequence: request.resumeFromSequence }),
				...(request.resumeBase === undefined
					? {}
					: { resumeBase: request.resumeBase }),
				...(request.resumePoint === undefined
					? {}
					: { resumePoint: request.resumePoint }),
			}),
		),
	SubscribeApprovals: (request) =>
		subscribeApprovals(
			request.resumeFromSequence === undefined
				? {}
				: { resumeFromSequence: request.resumeFromSequence },
		),
	SubscribeSessionPromptIndex: (request) =>
		subscribeSessionPromptIndex(request),
	SubscribeSessionDetail: (request) =>
		subscribeSessionDetailWithPresence({
			sessionId: request.sessionId,
			...(request.window === undefined ? {} : { window: request.window }),
			...(request.resumeFromSequence === undefined
				? {}
				: { resumeFromSequence: request.resumeFromSequence }),
			...(request.resumeBase === undefined
				? {}
				: { resumeBase: request.resumeBase }),
			...(request.resumePoint === undefined
				? {}
				: { resumePoint: request.resumePoint }),
		}),
	SubscribeSessionTodos: (request) =>
		subscribeSessionTodos({
			sessionId: request.sessionId,
			...(request.resumeFromSequence === undefined
				? {}
				: { resumeFromSequence: request.resumeFromSequence }),
		}),
	SubscribeSessionFamily: (request) =>
		deliverSessionRows(
			subscribeSessionFamily({
				sessionId: request.sessionId,
				...(request.resumeFromSequence === undefined
					? {}
					: { resumeFromSequence: request.resumeFromSequence }),
			}),
		).pipe(
			Stream.filter(
				(envelope) => envelope._tag !== "projects" && envelope._tag !== "roots",
			),
		),
	SubscribeRootTasks: ({ sessionId }) => subscribeRootTasks(sessionId),
	SubscribeSessionDiff: subscribeSessionDiff,
	SubscribePtys: () => deliverPtyRows(subscribePtys(), undefined),
	SubscribeProjectSettings: () => subscribeProjectSettings(),
	SubscribeDraftModels: (request) => subscribeDraftModels(request),
	SubscribeAlerts: () => subscribeAlerts(),
	SubscribeInputDraft: (request) =>
		Stream.unwrap(
			Effect.map(InputDraftsTag, (drafts) => drafts.subscribe(request.key)),
		),
	SubscribeDrafts: () =>
		Stream.unwrap(Effect.map(InputDraftsTag, (drafts) => drafts.listDrafts())),
	...daemonOnlyStreamHandlers,
} satisfies {
	[K in WsRpcs as Rpc.IsStream<K, K["_tag"]> extends never
		? never
		: K["_tag"]]: (
		request: Rpc.Payload<K>,
	) => Stream.Stream<Rpc.SuccessChunk<K>, unknown, unknown>;
};

type RegisteredStreamHandlers = {
	[K in keyof typeof streamHandlers]: (
		request: Rpc.Payload<Rpc.ExtractTag<WsRpcs, K>>,
	) => Rpc.Wrapper<
		Stream.Stream<
			Stream.Success<ReturnType<(typeof streamHandlers)[K]>>,
			WsRpcError,
			Stream.Services<ReturnType<(typeof streamHandlers)[K]>>
		>
	>;
};

type StreamHandlerContext = Stream.Services<
	ReturnType<(typeof streamHandlers)[keyof typeof streamHandlers]>
>;

export const wsRpcHandlers = WsRpcGroup.of({
	...unaryHandlers,
	// entries/fromEntries erases the correlation between each tag and its handler.
	...(Object.fromEntries(
		Object.entries(streamHandlers).map(([name, handler]) => [
			name,
			(request: never) => {
				const stream: Stream.Stream<unknown, unknown, StreamHandlerContext> =
					handler(request);
				return Rpc.fork(
					deliverEventStream(
						name as keyof typeof subscriptionAudiences,
						request,
						stream,
					).pipe(
						Failure.mapStreamFailures((error) =>
							error instanceof WsRpcError
								? error
								: new WsRpcError({
										message: `${name} failed: ${String(error)}`,
									}),
						),
					),
				);
			},
		]),
	) as RegisteredStreamHandlers),
});

export const WsRpcServerLayer = WsRpcGroup.toLayer(wsRpcHandlers);

export class RpcSubscriptionScopeTag extends Context.Service<
	RpcSubscriptionScopeTag,
	Scope.Scope
>()("RpcSubscriptionScope") {}

export const RpcSubscriptionScopeLive = Layer.effect(
	RpcSubscriptionScopeTag,
	Effect.scope,
);

export type ResolveRpcContext = (
	projectSlug: string,
) => Effect.Effect<
	Context.Context<
		Layer.Services<typeof WsRpcServerLayer> | RpcSubscriptionScopeTag
	>,
	WsRpcError
>;

export type DaemonRpcName =
	| keyof typeof daemonOnlyHandlers
	| "GetProjects"
	| "SaveProject"
	| "RemoveProject"
	| "StartInstance"
	| "StopInstance"
	| "RemoveInstance"
	| "RenameInstance"
	| "AddInstance"
	| "UpdateInstance"
	| "SetDefault"
	| "GetAutoSettleSetting"
	| "GetAvatar"
	| "SetAvatar"
	| "SetAutoSettleSetting"
	| "GetAutoArchiveSetting"
	| "SetAutoArchiveSetting"
	| "GetAutoDeleteArchivedSetting"
	| "SetAutoDeleteArchivedSetting"
	| "GetWorktreeCleanupSetting"
	| "SetWorktreeCleanupSetting"
	| "CleanUpWorktreesNow"
	| "SetTerminalKeys"
	| "GetTerminalKeys"
	| "GetUsageLimitsSetting"
	| "SetUsageLimitsSetting"
	| "GetSnapshotBudgetSetting"
	| "SetSnapshotBudgetSetting"
	| "SetCursorUsageKeychain"
	| "ScanNow"
	| "DetectProxy"
	| "FindFolders"
	| "ListDaemonSessions"
	| "ListArchivedSessions"
	| "SetLogLevel"
	| "ResolveSession";

/** The Serve origin a browser came through. Only a signed-in browser has a `login`. */
export interface ServedHost {
	readonly origin: string;
	/** Digest of the sign-in cookie, which names the browser without revealing it. */
	readonly login?: string;
}

export class RpcCaller extends Context.Service<
	RpcCaller,
	| {
			readonly kind: "browser";
			readonly ip: string;
			readonly secure?: boolean;
			readonly served?: Effect.Effect<ServedHost | undefined> | undefined;
			readonly paired?: PairedAccess | undefined;
	  }
	| { readonly kind: "cli" }
>()("RpcCaller") {}

/** Browser mutations revoke connections after their reply has been written. */
export class RpcPinChangeResponse extends Context.Service<
	RpcPinChangeResponse,
	(invalidate: () => void) => void
>()("RpcPinChangeResponse") {}

/** Connection invalidators share the daemon lifetime; Unix clients never register. */
export class BrowserRpcConnectionsTag extends Context.Service<
	BrowserRpcConnectionsTag,
	Set<() => void>
>()("BrowserRpcConnections") {}

export const BrowserRpcConnectionsLive = Layer.sync(
	BrowserRpcConnectionsTag,
	() => new Set<() => void>(),
);

export type DaemonRpcHandlers = {
	[K in DaemonRpcName]: (
		payload: Parameters<(typeof unaryHandlers)[K]>[0],
	) => Effect.Effect<
		Rpc.Success<
			Extract<RpcGroup.Rpcs<typeof WsRpcGroup>, { readonly _tag: K }>
		>,
		Rpc.Error<Extract<RpcGroup.Rpcs<typeof WsRpcGroup>, { readonly _tag: K }>>,
		K extends
			| "SetPin"
			| "ManageEnvironment"
			| "ManageWorkerPool"
			| "UpdateMessageSurfacing"
			| "MarkServer"
			| "CreateMcpToken"
			| "ListMcpTokens"
			| "RevokeMcpToken"
			| "OpenCodePageTool"
			? RpcCaller
			: never
	>;
} & {
	readonly SubscribeInstances: () => Stream.Stream<
		{ readonly instances: readonly OpenCodeInstance[] },
		WsRpcError
	>;
	readonly SubscribeUsage: () => Stream.Stream<
		{ readonly readings: readonly UsageReading[] },
		WsRpcError
	>;
	readonly SubscribeShell: (
		request: Rpc.Payload<Rpc.ExtractTag<WsRpcs, "SubscribeShell">>,
	) => Stream.Stream<ShellEnvelope, WsRpcError>;
	readonly SubscribeServerStatus: () => Stream.Stream<ServerStatus, WsRpcError>;
	readonly SubscribeDaemonSettings: () => Stream.Stream<
		PublicDaemonSettings,
		WsRpcError
	>;
	readonly SubscribePageTools: () => Stream.Stream<
		PageToolsSettings,
		WsRpcError
	>;
	readonly SubscribeBrowserTabs: () => Stream.Stream<
		Rpc.SuccessChunk<Rpc.ExtractTag<WsRpcs, "SubscribeBrowserTabs">>,
		WsRpcError
	>;
	/** Every project's asks, for every tab (82tn.13). */
	readonly SubscribeApprovals: (
		request: Rpc.Payload<Rpc.ExtractTag<WsRpcs, "SubscribeApprovals">>,
	) => Stream.Stream<
		Rpc.SuccessChunk<Rpc.ExtractTag<WsRpcs, "SubscribeApprovals">>,
		WsRpcError
	>;
	readonly SubscribeAlerts: () => Stream.Stream<
		Rpc.SuccessChunk<Rpc.ExtractTag<WsRpcs, "SubscribeAlerts">>,
		WsRpcError
	>;
	readonly SubscribeInputDraft?: (
		request: Rpc.Payload<Rpc.ExtractTag<WsRpcs, "SubscribeInputDraft">>,
	) => Stream.Stream<InputDraftEnvelope, WsRpcError>;
	readonly SubscribeDrafts?: () => Stream.Stream<
		readonly DraftListItem[],
		WsRpcError
	>;
	/** Runs a request that starts work, or refuses it while the server drains. */
	readonly startWork: <A, E, R>(
		work: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | WsRpcError, R>;
	/** Told after a session is created in `projectSlug`. */
	readonly sessionCreated: (projectSlug: string) => Effect.Effect<void>;
};

/**
 * The requests that start a provider turn or a process, so a drain refuses them.
 * Answers, Stops, reads and messages already queued go through: they let the
 * work in hand finish.
 */
const startsWork = [
	"input.submit",
	"CreateSession",
	"ForkSession",
	"StartSideThread",
	"CommitHeadMove",
	"MoveSessionWorkspace",
	"ContinueSession",
	"SetGoal",
	"ResumeGoal",
	"CreatePty",
	"StartInstance",
	"SetKeepAwakeCommand",
	"PreWarmSession",
	"PreWarmDraft",
	"GenerateRecap",
	"GenerateGoalSummary",
	"ExplainAsk",
	"ProposeCategoryTuning",
	"ScoreCategorySet",
] as const satisfies readonly (keyof typeof unaryHandlers)[];

/** The session a routed payload names: its sessionId, or the session its draft key belongs to. */
const sessionOfPayload = (payload: object) =>
	Predicate.hasProperty(payload, "sessionId") &&
	Predicate.isString(payload.sessionId)
		? { id: payload.sessionId, byDraftKey: false }
		: Predicate.hasProperty(payload, "key") &&
				Predicate.hasProperty(payload.key, "session") &&
				Predicate.isString(payload.key.session)
			? { id: payload.key.session, byDraftKey: true }
			: undefined;

function connectionHandlers(paired?: PairedAccess) {
	return {
		allowed: paired?.allows,
		streams:
			paired && !paired.administrative
				? { ...streamHandlers, SubscribeProjectSettings: composerSettings }
				: streamHandlers,
	};
}

export const makeRoutedWsRpcServerLayer = <
	D extends DaemonRpcHandlers | undefined = undefined,
>(
	resolveContext: ResolveRpcContext,
	daemonHandlers?: D,
	paired?: PairedAccess,
) =>
	Layer.unwrap(
		Effect.gen(function* () {
			const { allowed, streams } = connectionHandlers(paired);
			const directory = yield* SessionDirectory;
			const projectSlugFor = (payload: object) =>
				Effect.gen(function* () {
					const session = sessionOfPayload(payload);
					const slug =
						"projectSlug" in payload && typeof payload.projectSlug === "string"
							? payload.projectSlug
							: undefined;
					if (session !== undefined) {
						const owner = yield* directory.projectOf(session.id).pipe(
							Failure.mapEffectFailures(
								(error) =>
									new WsRpcError({
										message: error.message,
									}),
							),
						);
						if (Option.isSome(owner)) return owner.value;
						// A draft write keyed by a session that has ended goes to the project it names,
						// whose drafts hand it to the draft a failed launch returned to, or drop it.
						if (!session.byDraftKey || slug === undefined)
							return yield* new WsRpcError({
								code: "unknown-session",
								message: `Unknown session: ${session.id}`,
							});
						return slug;
					}
					if (slug === undefined)
						return yield* new WsRpcError({
							message: "projectSlug is required",
						});
					return slug;
				});
			const routeHandler =
				<P extends object, A, E, R>(
					handler: (payload: P) => Effect.Effect<A, E, R>,
				) =>
				(payload: P) =>
					Effect.gen(function* () {
						const slug = yield* projectSlugFor(payload);
						const context = yield* resolveContext(slug);
						// A fork into another project needs that project open.
						if (
							"targetProjectSlug" in payload &&
							typeof payload.targetProjectSlug === "string"
						)
							yield* resolveContext(payload.targetProjectSlug);
						return yield* Effect.provide(handler(payload), context);
					});

			const daemon: DaemonRpcHandlers | undefined = daemonHandlers;
			const daemonUnaryHandlers =
				daemon &&
				(Object.fromEntries(
					Object.entries(daemon).filter(([name]) => {
						const rpc = WsRpcGroup.requests.get(name);
						return (
							rpc !== undefined && !RpcSchema.isStreamSchema(rpc.successSchema)
						);
					}),
				) as
					| Pick<
							DaemonRpcHandlers,
							Extract<keyof DaemonRpcHandlers, keyof typeof unaryHandlers>
					  >
					| undefined);
			const daemonStreamHandlers = daemon && {
				...(Object.fromEntries(
					Object.entries(daemon).filter(([name]) => {
						const rpc = WsRpcGroup.requests.get(name);
						return (
							rpc !== undefined && RpcSchema.isStreamSchema(rpc.successSchema)
						);
					}),
				) as
					| Pick<
							DaemonRpcHandlers,
							Extract<keyof DaemonRpcHandlers, keyof typeof streamHandlers>
					  >
					| undefined),
				SubscribeShell: (
					request: Rpc.Payload<Rpc.ExtractTag<WsRpcs, "SubscribeShell">>,
				) => deliverSessionRows(daemon.SubscribeShell(request)),
			};

			// Test-only: the named unary RPC dies, so the process harness can pin
			// how an unexpected defect reaches the browser.
			const defectRpc =
				process.env["NODE_ENV"] === "test"
					? process.env["CONDUIT_TEST_RPC_DEFECT"]
					: undefined;
			// Object.entries/fromEntries loses the key-to-payload/result correlation.
			// Each wrapper preserves its original handler's payload and success type.
			const handlers = Object.fromEntries(
				Object.entries({ ...unaryHandlers, ...daemonUnaryHandlers }).map(
					([name, handler]) => [
						name,
						name === defectRpc
							? () => Effect.die(new Error(`Test RPC defect: ${name}`))
							: (daemonUnaryHandlers &&
										Object.hasOwn(daemonUnaryHandlers, name)) ||
									Object.hasOwn(daemonOnlyHandlers, name)
								? handler
								: routeHandler<never, unknown, unknown, unknown>(handler),
					],
				),
			) as {
				-readonly [K in keyof typeof unaryHandlers]: (
					payload: Parameters<(typeof unaryHandlers)[K]>[0],
				) => Effect.Effect<
					Effect.Success<ReturnType<(typeof unaryHandlers)[K]>>,
					Effect.Error<ReturnType<(typeof unaryHandlers)[K]>> | WsRpcError,
					K extends "SetPin"
						? D extends DaemonRpcHandlers
							? Effect.Services<ReturnType<D["SetPin"]>>
							: never
						: never
				>;
			};
			if (daemonHandlers) {
				const routeCreateSession = routeHandler(unaryHandlers.CreateSession);
				handlers.CreateSession = (
					payload: Parameters<(typeof unaryHandlers)["CreateSession"]>[0],
				) =>
					routeCreateSession(payload).pipe(
						Effect.tap(() =>
							daemonHandlers.sessionCreated(payload.projectSlug),
						),
					);
				Object.assign(
					handlers,
					Object.fromEntries(
						startsWork.map((name) => {
							const handler = handlers[name] as (
								payload: unknown,
							) => Effect.Effect<unknown, unknown, unknown>;
							return [
								name,
								(payload: unknown) =>
									daemonHandlers.startWork(handler(payload)),
							];
						}),
					),
				);
			}
			const routeStream = <
				A,
				E,
				R extends Layer.Services<typeof WsRpcServerLayer>,
			>(
				method: keyof typeof subscriptionAudiences,
				payload: never,
				make: () => Stream.Stream<A, E, R>,
			) =>
				Rpc.fork(
					Stream.unwrap(
						Effect.gen(function* () {
							const projectSlug = yield* projectSlugFor(payload);
							const context = yield* resolveContext(projectSlug);
							const producerProject = Context.get(context, ConfigTag).slug;
							const delivery = yield* currentEventDelivery;
							const source = Stream.unwrap(
								Effect.gen(function* () {
									const queue = yield* Effect.acquireRelease(
										Queue.bounded<Arr.NonEmptyReadonlyArray<A>, E | Cause.Done>(
											2,
										),
										Queue.shutdown,
									);
									// Project removal and browser cancellation both await this producer
									// before SQLite closes. Queue shutdown ends the consumer cleanly.
									yield* Effect.acquireRelease(
										Stream.runForEachArray(
											make().pipe(
												Stream.provideService(CurrentEventDelivery, delivery),
												Stream.provideContext(context),
											),
											(values) => Queue.offer(queue, values),
										).pipe(
											Effect.matchCauseEffect({
												onFailure: (cause) => Queue.failCause(queue, cause),
												onSuccess: () => Queue.end(queue),
											}),
											Effect.interruptible,
											Effect.onInterrupt(() =>
												// Shutdown retains Done and discards buffered batches on project removal.
												Queue.end(queue).pipe(
													Effect.andThen(Queue.shutdown(queue)),
													Effect.asVoid,
												),
											),
											Effect.forkIn(
												Context.get(context, RpcSubscriptionScopeTag),
											),
										),
										Fiber.interrupt,
									);
									return Stream.fromQueue(queue).pipe(Stream.flattenArray);
								}),
							);
							return deliverEventStream(method, payload, source, {
								projectId: producerProject,
							}).pipe(
								Stream.provideService(CurrentEventDelivery, delivery),
								Stream.provideService(SessionDirectory, directory),
								Failure.mapStreamFailures((error) =>
									error instanceof WsRpcError
										? error
										: new WsRpcError({
												message: `Subscription failed: ${String(error)}`,
											}),
								),
							);
						}),
					),
				);
			return WsRpcGroup.toLayer({
				...guardUnary(handlers, allowed),
				// The same stream definitions serve direct and project-routed clients.
				...(Object.fromEntries(
					Object.entries(streams).map(([name, handler]) => {
						const daemonHandler =
							daemonStreamHandlers?.[
								name as keyof typeof daemonStreamHandlers
							] ??
							(Object.hasOwn(daemonOnlyStreamHandlers, name)
								? daemonOnlyStreamHandlers[
										name as keyof typeof daemonOnlyStreamHandlers
									]
								: undefined);
						return [
							name,
							(
								request: never,
							): Rpc.Wrapper<Stream.Stream<unknown, WsRpcError>> => {
								return guardSubscription(allowed, name, () => {
									if (daemonHandler)
										return Rpc.fork(
											deliverEventStream<
												keyof typeof subscriptionAudiences,
												unknown,
												WsRpcError,
												never
											>(
												name as keyof typeof subscriptionAudiences,
												request,
												daemonHandler(request),
												{ projectId: undefined },
											).pipe(
												Stream.provideService(SessionDirectory, directory),
											),
										);
									return routeStream<unknown, unknown, StreamHandlerContext>(
										name as keyof typeof subscriptionAudiences,
										request,
										() => handler(request),
									);
								});
							},
						];
					}),
				) as {
					[K in keyof typeof streamHandlers]: (
						request: Rpc.Payload<Rpc.ExtractTag<WsRpcs, K>>,
					) => Rpc.Wrapper<
						Stream.Stream<
							Rpc.SuccessChunk<Rpc.ExtractTag<WsRpcs, K>>,
							WsRpcError
						>
					>;
				}),
			});
		}),
	);

const denied = () => new WsRpcError({ message: "environment-forbidden" });
type Allowed = ((name: string) => boolean) | undefined;

// Wrap the final handlers (including CreateSession and daemon overrides).
// Suspend until execution so queued calls recheck the device version.
function guardUnary<
	T extends Record<
		string,
		(payload: never) => Effect.Effect<unknown, unknown, unknown>
	>,
>(handlers: T, allowed: Allowed): T {
	if (!allowed) return handlers;
	return Object.fromEntries(
		Object.entries(handlers).map(([name, handler]) => [
			name,
			(payload: never) =>
				Effect.suspend(() =>
					allowed(name) ? handler(payload) : Effect.fail(denied()),
				),
		]),
	) as T;
}
function guardSubscription(
	allowed: Allowed,
	name: string,
	open: () => Rpc.Wrapper<Stream.Stream<unknown, WsRpcError>>,
) {
	return allowed && !allowed(name) ? Rpc.fork(Stream.fail(denied())) : open();
}
