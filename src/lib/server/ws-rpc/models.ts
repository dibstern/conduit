import { Effect, Sink, Stream } from "effect";
import { PROVIDER_DRIVERS } from "../../contracts/provider-instance.js";
import { WsRpcError } from "../../contracts/ws-rpc.js";
import { AccountDirectory } from "../../domain/daemon/Services/account-directory.js";
import { OpenCodeInstancesTag } from "../../domain/daemon/Services/opencode-instances-service.js";
import { AgentServiceTag } from "../../domain/project-services/Services/agent-service.js";
import { readTextGenerationState } from "../../domain/project-services/Services/project-settings.js";
import { ConfigTag } from "../../domain/project-services/Services/services.js";
import * as Failure from "../../effect/failure-classification.js";
import { switchContextWindowForSession } from "../../handlers/context-window.js";
import {
	getModelsResponse,
	setDefaultModelGlobally,
	setHarnessDefaultGlobally,
	setTextGenerationGlobally,
	switchModelForSession,
	switchVariantForSession,
} from "../../handlers/model.js";
import { getCommandsForSession } from "../../handlers/settings.js";
import { getHiddenEntries } from "../../handlers/visibility.js";
import { isPickRejection } from "../../provider/turn-settings.js";
import type { WsRpcHandlerMap } from "./shared.js";

export const modelsHandlers = {
	GetAgents: (request) =>
		Effect.gen(function* () {
			const config = yield* ConfigTag;
			const agentService = yield* AgentServiceTag;
			const result = yield* agentService.listAgents(
				"sessionId" in request ? request.sessionId : undefined,
				request.instanceId === undefined
					? undefined
					: { _tag: "Id", id: request.instanceId },
			);
			return {
				projectSlug: config.slug,
				...(result.instanceId === undefined
					? {}
					: { instanceId: result.instanceId }),
				providerScope: result.providerScope,
				agents: result.agents,
				...(result.activeAgentId != null
					? { activeAgentId: result.activeAgentId }
					: {}),
				hiddenAgents: getHiddenEntries(config.configDir).hiddenAgents,
			};
		}).pipe(
			Effect.catch((error) =>
				Effect.fail(
					new WsRpcError({
						message: `GetAgents failed: ${String(error)}`,
					}),
				),
			),
		),
	GetCommands: (request) =>
		Effect.flatMap(ConfigTag, (config) =>
			getCommandsForSession(
				"sessionId" in request ? request.sessionId : undefined,
				request.instanceId,
			).pipe(
				Effect.map((commands) => ({
					projectSlug: config.slug,
					commands,
				})),
				Effect.catch((error) =>
					Effect.fail(
						new WsRpcError({
							message: `GetCommands failed: ${String(error)}`,
						}),
					),
				),
			),
		),
	SwitchAgent: (request) =>
		Effect.gen(function* () {
			const agentService = yield* AgentServiceTag;
			yield* agentService.switchAgent({
				clientId: request.originId ?? "rpc",
				sessionId: request.sessionId,
				agentId: request.agentId,
			});
			return { ok: true as const };
		}).pipe(
			Effect.catch((error) =>
				Effect.fail(
					new WsRpcError({
						message: `SwitchAgent failed: ${String(error)}`,
					}),
				),
			),
		),
	SwitchContextWindow: (request) =>
		Effect.flatMap(ConfigTag, (config) =>
			switchContextWindowForSession({
				clientId: request.originId ?? "rpc",
				sessionId: request.sessionId,
				contextWindow: request.contextWindow,
			}).pipe(
				Effect.map((result) => ({ projectSlug: config.slug, ...result })),
				Effect.catch((error) =>
					Effect.fail(
						new WsRpcError({
							message: isPickRejection(error)
								? error.message
								: `SwitchContextWindow failed: ${String(error)}`,
						}),
					),
				),
			),
		),
	SwitchModel: (request) =>
		Effect.flatMap(ConfigTag, (config) =>
			switchModelForSession({
				clientId: request.originId ?? "rpc",
				sessionId: request.sessionId,
				modelId: request.modelId,
				providerId: request.providerId,
			}).pipe(
				Effect.map((result) => ({ projectSlug: config.slug, ...result })),
				Effect.catch((error) =>
					Effect.fail(
						new WsRpcError({
							message: isPickRejection(error)
								? error.message
								: `SwitchModel failed: ${String(error)}`,
						}),
					),
				),
			),
		),
	SetDefaultModel: (request) =>
		setDefaultModelGlobally({
			clientId: request.originId ?? "rpc",
			model: request.model,
			provider: request.provider,
		}).pipe(
			Effect.map((result) => ({ projectSlug: request.projectSlug, ...result })),
			Effect.catch((error) =>
				Effect.fail(
					new WsRpcError({
						message: isPickRejection(error)
							? error.message
							: `SetDefaultModel failed: ${String(error)}`,
					}),
				),
			),
		),
	SetHarnessDefault: (request) =>
		setHarnessDefaultGlobally(request).pipe(
			Effect.map((state) => ({
				projectSlug: request.projectSlug,
				harness: request.harness,
				state,
			})),
			Effect.catch((error) =>
				Effect.fail(
					new WsRpcError({
						message: isPickRejection(error)
							? error.message
							: `SetHarnessDefault failed: ${String(error)}`,
					}),
				),
			),
		),
	GetTitleGeneration: (request) =>
		readTextGenerationState("titleGeneration").pipe(
			Effect.map((state) => ({
				projectSlug: request.projectSlug,
				...state,
			})),
		),
	SetTitleGeneration: (request) =>
		setTextGenerationGlobally("titleGeneration", request.selection).pipe(
			Effect.map((state) => ({
				projectSlug: request.projectSlug,
				...state,
			})),
			Effect.catch((error) =>
				Effect.fail(new WsRpcError({ message: error.message })),
			),
		),
	SetSummaryGeneration: (request) =>
		setTextGenerationGlobally("summaryGeneration", request.selection).pipe(
			Effect.map((state) => ({
				projectSlug: request.projectSlug,
				...state,
			})),
			Effect.catch((error) =>
				Effect.fail(new WsRpcError({ message: error.message })),
			),
		),
	SwitchVariant: (request) =>
		Effect.flatMap(ConfigTag, (config) =>
			switchVariantForSession({
				clientId: request.originId ?? "rpc",
				sessionId: request.sessionId,
				variant: request.variant,
			}).pipe(
				Effect.map((result) => ({ projectSlug: config.slug, ...result })),
				Effect.catch((error) =>
					Effect.fail(
						new WsRpcError({
							message: isPickRejection(error)
								? error.message
								: `SwitchVariant failed: ${String(error)}`,
						}),
					),
				),
			),
		),
	GetModels: (request) =>
		Effect.gen(function* () {
			const config = yield* ConfigTag;
			const response = yield* getModelsResponse({
				projectSlug: config.slug,
				...("sessionId" in request ? { sessionId: request.sessionId } : {}),
				...(request.instanceId != null
					? { instanceId: request.instanceId }
					: {}),
			});
			return {
				...response,
				hiddenModels: getHiddenEntries(config.configDir).hiddenModels,
			};
		}).pipe(
			Effect.catch((error) =>
				Effect.fail(
					new WsRpcError({
						message: `GetModels failed: ${String(error)}`,
					}),
				),
			),
		),
} satisfies Pick<
	WsRpcHandlerMap,
	| "GetAgents"
	| "GetCommands"
	| "SwitchAgent"
	| "SwitchContextWindow"
	| "SwitchModel"
	| "SetDefaultModel"
	| "SetHarnessDefault"
	| "GetTitleGeneration"
	| "SetTitleGeneration"
	| "SetSummaryGeneration"
	| "SwitchVariant"
	| "GetModels"
>;

export const subscribeDraftModels = (request: {
	readonly projectSlug: string;
	readonly instanceId: string;
}) =>
	Stream.unwrap(
		Effect.gen(function* () {
			const config = yield* ConfigTag;
			const account = yield* (yield* AccountDirectory).resolve({
				_tag: "Id",
				id: request.instanceId,
			});
			if (!PROVIDER_DRIVERS[account.driver].runsOpenCodeServer)
				return yield* new WsRpcError({
					message: "Draft model borrowing requires OpenCode",
				});
			const instances = yield* OpenCodeInstancesTag;
			yield* instances.borrow(account.id, config.projectDir);
			// The passive event subscription replays an already-connected stream.
			// Its scope retains the borrow until cancellation or browser disconnect.
			const inventories = instances
				.events([config.projectDir], account.id)
				.pipe(
					Stream.filter(
						(event) =>
							event._tag === "connected" && event.instanceId === account.id,
					),
					Stream.mapEffect(() =>
						getModelsResponse({
							...request,
							instanceId: account.id,
							requireCatalog: true,
						}).pipe(
							Effect.map((response) => ({
								...response,
								hiddenModels: getHiddenEntries(config.configDir).hiddenModels,
							})),
						),
					),
				);
			const [first, rest] = yield* Stream.peel(inventories, Sink.take(1)).pipe(
				Effect.timeoutOrElse({
					duration: "10 seconds",
					orElse: () =>
						Effect.fail(
							new WsRpcError({
								message: "Timed out waiting for OpenCode models",
							}),
						),
				}),
			);
			return Stream.concat(Stream.fromArray(first), rest);
		}),
	).pipe(
		Failure.mapStreamFailures(
			(error) =>
				new WsRpcError({
					message: `OpenCode model discovery failed: ${String(error)}`,
				}),
		),
	);
