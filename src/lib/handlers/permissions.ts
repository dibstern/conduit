//
// Browser ids name Conduit's persisted prompts. OpenCode answers use the
// provider reference on that row, so questions survive project reopens.

import { Data, Effect, Exit, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
	getProviderDriver,
	MANAGED_OPENCODE_ACCOUNT_ID,
	PROVIDER_DRIVERS,
} from "../contracts/provider-instance.js";
import { WsRpcError } from "../contracts/ws-rpc.js";
import { saveGlobalSettings } from "../daemon/global-settings.js";
import { OpenCodeInstancesTag } from "../domain/daemon/Services/opencode-instances-service.js";
import { SessionActivityTag } from "../domain/daemon/Services/session-activity.js";
import {
	PendingInteractionServiceTag,
	type PendingQuestion,
} from "../domain/project-services/Services/pending-interaction-service.js";
import { publishGlobalProjectSetting } from "../domain/project-services/Services/project-settings.js";
import { ProviderRuntimeIngestionTag } from "../domain/project-services/Services/provider-runtime-ingestion-service.js";
import { ProviderTurnServiceTag } from "../domain/project-services/Services/provider-turn-service.js";
import {
	ConfigTag,
	LoggerTag,
	OrchestrationEngineTag,
} from "../domain/project-services/Services/services.js";
import {
	OverridesStateTag,
	PROCESSING_TIMEOUT_DURATION,
	startProcessingTimeout,
} from "../domain/project-services/Services/session-overrides-state.js";
import { SessionWorkspaceTag } from "../domain/project-services/Services/session-workspace.js";
import { makeSilenceNotice } from "../domain/project-services/Services/turn-failure.js";
import { fixupConfigFile } from "../instance/opencode-config-fixup.js";
import { makeCommitAndSignal } from "../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../persistence/effect/event-store-effect.js";
import { ProjectionRunnerEffectTag } from "../persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../persistence/effect/read-query-effect.js";
import { retirePendingPrompts } from "../persistence/effect/retire-pending-prompts.js";
import {
	type CanonicalEvent,
	canonicalEvent,
	createCommandId,
} from "../persistence/events.js";
import { CONDUIT_APPROVAL_PROCESS_ID } from "../provider/conduit-approvals.js";
import { StaleCommandRejected } from "../provider/errors.js";
import type { OrchestrationEngine } from "../provider/orchestration-engine.js";
import { ProviderRegistryTag } from "../provider/provider-registry.js";
import { RunnerProviderInstance } from "../provider/runner/runner-provider-instance.js";
import {
	type PermissionId,
	type ProviderPermissionUpdateDestination,
	ProviderPermissionUpdateSchema,
	type SessionPermissionMode,
} from "../shared-types.js";
import { sendMessageToSession } from "./prompt.js";

class GlobalSettingsSaveError extends Data.TaggedError(
	"GlobalSettingsSaveError",
)<{ readonly cause: unknown }> {}

export const setDefaultPermissionModeGlobally = (input: {
	readonly clientId: string;
	readonly mode: SessionPermissionMode;
}) =>
	Effect.gen(function* () {
		const config = yield* ConfigTag;
		const log = yield* LoggerTag;

		yield* Effect.try({
			try: () =>
				saveGlobalSettings(
					{ defaultPermissionMode: input.mode },
					config.configDir,
				),
			catch: (cause) => new GlobalSettingsSaveError({ cause }),
		});
		yield* publishGlobalProjectSetting("defaultPermissionMode");
		log.info(
			`client=${input.clientId} Set default permission mode to: ${input.mode}`,
		);
		return input.mode;
	});

interface PermissionResponsePayload {
	readonly requestId: PermissionId;
	readonly commandId?: string;
	readonly decision: string;
	readonly persistScope?: "tool" | "pattern";
	readonly persistPattern?: string;
	readonly permissionDestination?: ProviderPermissionUpdateDestination;
}

interface AskUserResponsePayload {
	readonly toolId: string;
	readonly commandId?: string;
	readonly answers: Record<string, string>;
}

interface QuestionRejectPayload {
	readonly toolId: string;
	readonly commandId?: string;
}

interface StoredPromptReference {
	readonly id: string;
	readonly session_id: string;
	readonly type: "permission" | "question";
	readonly status: "pending" | "resolved";
	readonly tool_name: string | null;
	readonly provider_process_id: string | null;
	readonly provider_request_id: string | null;
	readonly run_id: string | null;
	readonly permission_suggestions: string | null;
	readonly has_secret: number;
}

const promptSettled = new WsRpcError({
	message:
		"This prompt was already answered or ended with its run, so your answer was not sent.",
	code: "prompt-settled",
});

/** The engine commits an answer only while its ask is pending; a loser of a race is refused alike. */
const refuseSettledAnswer = <A, E, R>(dispatch: Effect.Effect<A, E, R>) =>
	Effect.mapError(dispatch, (error) =>
		error instanceof StaleCommandRejected && error.scopeKind === "interaction"
			? promptSettled
			: error,
	);

const readPromptReference = (
	id: string,
	type: "permission" | "question",
	sessionId?: string,
	commandId?: string,
) =>
	Effect.gen(function* () {
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		if (Option.isNone(sql)) return undefined;
		const [stored] = yield* sql.value<StoredPromptReference>`
			SELECT id, session_id, type, status, tool_name,
				provider_process_id, provider_request_id,
				json_extract(details, '$.permissionSuggestions') AS permission_suggestions,
				CASE WHEN type = 'question' THEN EXISTS (
					SELECT 1 FROM json_each(input)
					WHERE CASE WHEN json_each.type = 'object'
						THEN json_extract(value, '$.isSecret') ELSE 0 END = 1
				) ELSE 0 END AS has_secret,
				(SELECT json_extract(metadata, '$.runId') FROM events
				 WHERE session_id = pending_approvals.session_id AND type = ${`${type}.asked`}
					AND json_extract(data, '$.id') = pending_approvals.id
				 ORDER BY sequence LIMIT 1) AS run_id
			FROM pending_approvals WHERE id = ${id} AND type = ${type}`;
		if (stored?.status === "pending") {
			// A missing waiter cannot expire an ask still owned by a quarantined runner.
			const registry = Option.getOrUndefined(
				yield* Effect.serviceOption(ProviderRegistryTag),
			);
			for (const providerId of registry?.listProviders() ?? []) {
				const provider = registry?.getInstance(providerId);
				if (!(provider instanceof RunnerProviderInstance)) continue;
				const failure = yield* provider.getSessionFailureEffect(
					stored.session_id,
				);
				if (failure) return yield* new WsRpcError({ message: failure.message });
			}
		}
		if (stored?.status === "resolved") {
			// A retry of the command that answered it is that same answer.
			const [retry] = commandId
				? yield* sql.value`SELECT 1 FROM command_receipts WHERE command_id = ${commandId} LIMIT 1`
				: [];
			if (retry) return stored;
			const [expired] = yield* sql.value`
				SELECT 1 FROM events WHERE session_id = ${stored.session_id}
					AND type = ${`${type}.resolved`}
					AND json_extract(data, '$.id') = ${stored.id}
					AND json_extract(metadata, '$.source') = 'provider-process-expired'
				LIMIT 1`;
			// The first answer wins and a run's end resolves its asks (CONTRACT.md
			// 1007, 1028), so a later answer is refused, never silently accepted.
			return yield* expired
				? new WsRpcError({
						message:
							"This prompt expired because its provider process is no longer running.",
					})
				: promptSettled;
		}
		if (!stored && sessionId) {
			const [referenced] = yield* sql.value<{ id: string }>`
				SELECT id FROM pending_approvals
				WHERE session_id = ${sessionId} AND type = ${type} AND status = 'pending'
					AND (provider_process_id IS NOT NULL OR provider_request_id IS NOT NULL)
				LIMIT 1`;
			if (referenced)
				return yield* new WsRpcError({
					message:
						"This prompt is no longer available. Refresh the session before answering.",
				});
		}
		return stored;
	});

const expirePrompt = (prompt: StoredPromptReference) =>
	Effect.gen(function* () {
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		const eventStore = yield* Effect.serviceOption(EventStoreEffectTag);
		const projector = yield* Effect.serviceOption(ProjectionRunnerEffectTag);
		if (
			Option.isNone(sql) ||
			Option.isNone(eventStore) ||
			Option.isNone(projector)
		)
			return yield* new WsRpcError({
				message:
					"Could not expire this prompt because persistence is unavailable.",
			});
		yield* retirePendingPrompts([
			{
				id: prompt.id,
				sessionId: prompt.session_id,
				type: prompt.type,
			},
		]).pipe(
			Effect.provideService(SqlClient.SqlClient, sql.value),
			Effect.provideService(EventStoreEffectTag, eventStore.value),
			Effect.provideService(ProjectionRunnerEffectTag, projector.value),
		);
		const log = yield* LoggerTag;
		log.info(
			`Expired ${prompt.type} ${prompt.id} from provider process ${prompt.provider_process_id}`,
		);
		return yield* new WsRpcError({
			message:
				"This prompt expired because its provider process is no longer running.",
		});
	});

/**
 * Convert browser answer format `Record<string, string>` to OpenCode's
 * `string[][]` format.  Each numeric key maps to one question; the value
 * is a single selected label (or comma-separated labels for multi-select).
 */
function formatAnswers(rawAnswers: Record<string, string>): string[][] {
	const formatted: string[][] = [];
	const keys = Object.keys(rawAnswers)
		.map(Number)
		.filter((n) => !Number.isNaN(n))
		.sort((a, b) => a - b);
	for (const key of keys) {
		const val = rawAnswers[String(key)] ?? "";
		formatted.push(val ? [val] : []);
	}
	return formatted;
}

/**
 * Restart the inactivity timeout after a question/permission response.
 * After a question is answered or rejected, the model resumes processing.
 * (The timeout was cleared when the question was asked — see event-pipeline.ts.)
 */
const restartProcessingTimeout = (sessionId: string, runId?: string | null) =>
	Effect.gen(function* () {
		if (!sessionId || !runId) return;
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		if (Option.isNone(sql)) return;
		const active = sql.value`SELECT 1 FROM provider_runs reservation
			JOIN provider_runs run ON run.id = COALESCE(reservation.joined_into, reservation.id)
			WHERE reservation.id = ${runId} AND run.session_id = ${sessionId}
				AND run.status = 'running' AND run.started_at IS NOT NULL`.pipe(
			Effect.orDie,
		);
		// A late answer must not replace a newer run's inactivity timer.
		if (!(yield* active).length) return;
		const overrides = yield* Effect.serviceOption(OverridesStateTag);
		const ingestion = yield* Effect.serviceOption(ProviderRuntimeIngestionTag);
		if (Option.isNone(overrides) || Option.isNone(ingestion)) return;
		const notice = yield* makeSilenceNotice.pipe(
			Effect.provideService(SqlClient.SqlClient, sql.value),
			Effect.provideService(ProviderRuntimeIngestionTag, ingestion.value),
		);

		yield* startProcessingTimeout(sessionId, PROCESSING_TIMEOUT_DURATION, () =>
			notice(sessionId, runId),
		).pipe(Effect.provideService(OverridesStateTag, overrides.value));
	});

/**
 * Persist that an approval stopped being pending, and say so out loud if it
 * cannot be.
 *
 * The badge counts unresolved questions out of the read model, so a resolution
 * that only goes out over the socket clears the card in front of the user and
 * leaves the count behind: reload, and the session is asking again, forever.
 * Appending the canonical event is what makes the answer survive — the approval
 * projector flips `pending_approvals` to resolved, stamps `sessions.version`
 * with the version it projected at, and the seam publishes that advance after
 * COMMIT, which is how a subscriber learns the badge moved.
 *
 * The OpenCode REST paths come through here, so does a recovered question
 * skipped with no turn left to record it, and so does an OpenCode permission
 * conduit timed out. A live approval owned by the provider runtime is
 * resolved through its event sink, which records the resolution itself;
 * appending a second one would be a duplicate event, not a second fact.
 *
 * The services are options because handler tests and the CLI's degenerate
 * stacks run without persistence. An unwired store is reported, never skipped
 * in silence.
 */
export const recordApprovalResolved = (
	resolution: Extract<
		CanonicalEvent,
		{ type: "question.resolved" | "permission.resolved" }
	>,
) =>
	Effect.gen(function* () {
		const log = yield* LoggerTag;
		const { sessionId } = resolution;
		const what = `${resolution.type.split(".")[0]} ${resolution.data.id}`;
		if (!sessionId) {
			log.warn(
				`${what} resolved without a session id — nothing to clear the badge on`,
			);
			return;
		}

		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		const eventStore = yield* Effect.serviceOption(EventStoreEffectTag);
		const projectionRunner = yield* Effect.serviceOption(
			ProjectionRunnerEffectTag,
		);
		if (
			Option.isNone(sql) ||
			Option.isNone(eventStore) ||
			Option.isNone(projectionRunner)
		) {
			log.warn(
				`${what} resolution not recorded: no read model is wired to write it to`,
			);
			return;
		}

		const written = yield* Effect.gen(function* () {
			const commitAndSignal = yield* makeCommitAndSignal;
			yield* commitAndSignal([resolution]);
		}).pipe(
			Effect.provideService(SqlClient.SqlClient, sql.value),
			Effect.provideService(EventStoreEffectTag, eventStore.value),
			Effect.provideService(ProjectionRunnerEffectTag, projectionRunner.value),
			Effect.result,
		);
		if (written._tag === "Failure") {
			log.error(
				`${what} resolution not recorded for session=${sessionId}`,
				written.failure,
			);
		}
	});

/**
 * Tell everyone a question is answered: the read model that counts it (and
 * whose approvals subscription takes the card off every browser), and the
 * inactivity timer that stopped while it waited.
 *
 * One helper because the two have to happen together. Every exit that skipped
 * the record is how the badge came to outlive the question.
 */
const announceQuestionResolved = (
	sessionId: string,
	questionId: string,
	answers: Record<string, unknown>,
	runId?: string | null,
) =>
	Effect.gen(function* () {
		yield* recordApprovalResolved(
			canonicalEvent("question.resolved", sessionId, {
				id: questionId,
				answers,
			}),
		);
		yield* restartProcessingTimeout(sessionId, runId);
	});

const resolveAsyncQuestion = <E = never, R = never>(
	question: PendingQuestion,
	answers: Record<string, string> | null,
	sendAnswer: Effect.Effect<unknown, E, R> = Effect.void,
) =>
	Effect.gen(function* () {
		const pendingOption = yield* Effect.serviceOption(
			PendingInteractionServiceTag,
		);
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		const eventStore = yield* Effect.serviceOption(EventStoreEffectTag);
		const projector = yield* Effect.serviceOption(ProjectionRunnerEffectTag);
		if (
			Option.isNone(pendingOption) ||
			Option.isNone(sql) ||
			Option.isNone(eventStore) ||
			Option.isNone(projector)
		)
			return yield* Effect.fail(
				new Error("Async question persistence is unavailable"),
			);
		const pending = pendingOption.value;
		const durableAnswers = Object.fromEntries(
			Object.entries(answers ?? {}).map(([index, answer]) => [
				index,
				question.questions[Number(index)]?.isSecret ? "[redacted]" : answer,
			]),
		);
		yield* Effect.acquireUseRelease(
			pending.resolveQuestionFromBrowser(question.requestId, answers ?? {}),
			(resolved) =>
				Option.isNone(resolved)
					? Effect.void
					: Effect.gen(function* () {
							yield* sendAnswer;
							const commit = yield* makeCommitAndSignal;
							const events: CanonicalEvent[] = [];
							if (question.messageId && question.partId) {
								events.push(
									canonicalEvent("tool.completed", question.sessionId, {
										messageId: question.messageId,
										partId: question.partId,
										result:
											answers === null
												? null
												: question.questions
														.map(
															(item, index) =>
																`${item.question}\n${durableAnswers[String(index)] ?? ""}`,
														)
														.join("\n\n"),
										duration: 0,
									}),
								);
							}
							events.push(
								canonicalEvent("question.resolved", question.sessionId, {
									id: question.requestId,
									answers: durableAnswers,
								}),
							);
							yield* commit(events);
						}).pipe(
							Effect.provideService(SqlClient.SqlClient, sql.value),
							Effect.provideService(EventStoreEffectTag, eventStore.value),
							Effect.provideService(ProjectionRunnerEffectTag, projector.value),
						),
			(resolved, exit) =>
				Option.isSome(resolved) && Exit.isFailure(exit)
					? pending.recordQuestionRequest(question).pipe(Effect.asVoid)
					: Effect.void,
		);
	});

/**
 * Dismisses the session's open Codex async questions asked before the input was
 * first admitted. A typed reply moves past them, and nothing else would close
 * their cards: the provider never waits on them, so no turn end retires them.
 * The admission time, not now, is the cutoff: the input's own turn, or a retry
 * of it, must not dismiss a question asked since.
 */
export const retireAsyncQuestions = (sessionId: string, inputId: string) =>
	Effect.gen(function* () {
		const pending = yield* Effect.serviceOption(PendingInteractionServiceTag);
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		if (Option.isNone(pending) || Option.isNone(sql)) return;
		const [admitted] = yield* sql.value<{ at: number | null }>`
			SELECT MIN(created_at) AS at FROM events
			WHERE session_id = ${sessionId} AND type = 'input.admitted'
				AND json_extract(data, '$.inputId') = ${inputId}`;
		const admittedAt = admitted?.at;
		if (admittedAt == null) return;
		const questions = yield* pending.value.listPendingQuestions(sessionId);
		yield* Effect.forEach(
			questions.filter(
				(question) =>
					question.delivery === "async" &&
					question.sessionId === sessionId &&
					question.timestamp < admittedAt,
			),
			(question) => resolveAsyncQuestion(question, null),
			{ discard: true },
		);
	});

/**
 * An OpenCode permission conduit timed out with no turn awaiting it: recorded
 * as rejected, which takes its card down. OpenCode itself is not told.
 */
export const recordPermissionTimedOut = (entry: {
	readonly id: string;
	readonly sessionId: string;
}) =>
	Effect.gen(function* () {
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		if (Option.isSome(sql)) {
			const [resolved] = yield* sql.value`SELECT id FROM pending_approvals
				WHERE id = ${entry.id} AND session_id = ${entry.sessionId} AND type = 'permission' AND status = 'resolved'`;
			if (resolved) return;
		}
		yield* recordApprovalResolved(
			canonicalEvent(
				"permission.resolved",
				entry.sessionId,
				{
					id: entry.id,
					decision: "reject",
				},
				{ metadata: { source: "permission-timeout" } },
			),
		);
	}).pipe(
		Effect.catch((cause) =>
			Effect.logWarning("Could not record permission timeout", cause),
		),
	);

/** Persist permission rule to opencode.jsonc. */
const persistPermissionRule = (
	instanceId: string,
	toolName: string,
	scope: "tool" | "pattern",
	pattern?: string,
) =>
	Effect.gen(function* () {
		const instances = yield* OpenCodeInstancesTag;
		const config = yield* ConfigTag;
		const log = yield* LoggerTag;

		const persistResult = yield* Effect.result(
			Effect.gen(function* () {
				// The rule lives in the project's opencode.jsonc, so the request names the project folder.
				const client = yield* instances.use(instanceId, config.projectDir);
				const configData = yield* Effect.tryPromise(() => client.config.get());
				const rawPermission = configData["permission"];

				let currentPermission: Record<string, unknown>;
				if (typeof rawPermission === "string") {
					currentPermission = { "*": rawPermission };
				} else if (
					rawPermission &&
					typeof rawPermission === "object" &&
					!Array.isArray(rawPermission)
				) {
					currentPermission = {
						...(rawPermission as Record<string, unknown>),
					};
				} else {
					currentPermission = {};
				}

				if (scope === "tool") {
					currentPermission[toolName] = "allow";
				} else if (scope === "pattern" && pattern) {
					const currentRule = currentPermission[toolName];
					const ruleObject =
						typeof currentRule === "object" &&
						currentRule !== null &&
						!Array.isArray(currentRule)
							? { ...(currentRule as Record<string, unknown>) }
							: {};
					ruleObject[pattern] = "allow";
					currentPermission[toolName] = ruleObject;
				} else {
					return;
				}

				yield* Effect.tryPromise(() =>
					client.config.update({ permission: currentPermission }),
				);
				yield* Effect.tryPromise(() => fixupConfigFile(config.projectDir, log));
				log.info(`Persisted: ${toolName} ${scope}=${pattern ?? "*"}`);
			}),
		);
		if (persistResult._tag === "Failure") {
			log.warn(`Config persist failed: ${persistResult.failure}`);
		}
	});

/**
 * The engine that carries an answer to the prompt's provider. conduit raised its
 * own prompts, so their answer goes straight to the waiting call instead.
 */
const providerEngine = (stored: StoredPromptReference | undefined) =>
	stored?.provider_process_id === CONDUIT_APPROVAL_PROCESS_ID
		? Effect.succeed(Option.none<OrchestrationEngine>())
		: Effect.serviceOption(OrchestrationEngineTag);

export const handlePermissionResponse = (
	clientId: string,
	payload: PermissionResponsePayload,
) =>
	Effect.gen(function* () {
		const activity = yield* SessionActivityTag;
		const slug = (yield* ConfigTag).slug;
		const log = yield* LoggerTag;
		const pendingInteractions = yield* PendingInteractionServiceTag;

		const {
			requestId,
			decision,
			persistScope,
			persistPattern,
			permissionDestination,
		} = payload;
		const visibleSessionId = activity.selectedSession(slug, clientId) ?? "";
		const stored = yield* readPromptReference(
			requestId,
			"permission",
			undefined,
			payload.commandId,
		);
		if (stored?.status === "resolved") return;
		if (stored?.provider_process_id?.startsWith("opencode:"))
			yield* resolveOpenCodePromptTarget(stored.session_id, stored);
		const engineOption = yield* providerEngine(stored);
		if (Option.isSome(engineOption)) {
			const pending =
				(yield* pendingInteractions.listPendingPermissions()).find(
					(entry) => entry.requestId === requestId,
				);
			const mapped =
				decision === "allow"
					? "once"
					: decision === "allow_always"
						? "always"
						: decision === "deny"
							? "reject"
							: undefined;
			if (!mapped || (!stored && !pending)) return;
			const sessionId =
				stored?.session_id || pending?.sessionId || visibleSessionId;
			const suggestions =
				pending?.permissionSuggestions ??
				(stored?.permission_suggestions
					? yield* Schema.decodeUnknownEffect(
							Schema.fromJsonString(
								Schema.Array(ProviderPermissionUpdateSchema),
							),
						)(stored.permission_suggestions)
					: []);
			const permissionUpdates =
				mapped === "always" && permissionDestination != null
					? suggestions.filter(
							(suggestion) => suggestion.destination === permissionDestination,
						)
					: undefined;
			yield* engineOption.value
				.dispatchEffect({
					type: "resolve_permission",
					commandId: payload.commandId ?? createCommandId(),
					sessionId,
					requestId,
					decision: mapped,
					...(stored?.provider_process_id
						? { providerProcessId: stored.provider_process_id }
						: {}),
					...(stored?.provider_request_id
						? { nativeRequestId: stored.provider_request_id }
						: {}),
					response: {
						decision: mapped,
						...(permissionUpdates != null ? { permissionUpdates } : {}),
					},
				})
				.pipe(refuseSettledAnswer);
			if (decision === "allow_always" && persistScope) {
				const providerId =
					yield* engineOption.value.getProviderForSessionEffect(sessionId);
				if (
					(getProviderDriver(providerId) ?? PROVIDER_DRIVERS.opencode)
						.runsOpenCodeServer
				)
					yield* persistPermissionRule(
						providerId ?? MANAGED_OPENCODE_ACCOUNT_ID,
						stored?.tool_name ?? pending?.toolName ?? "",
						persistScope,
						persistPattern,
					);
			}
			yield* restartProcessingTimeout(sessionId, stored?.run_id);
			return;
		}
		const resultOption =
			yield* pendingInteractions.resolvePermissionFromBrowser(
				requestId,
				decision,
				permissionDestination != null ? { permissionDestination } : undefined,
			);
		if (
			stored?.provider_process_id &&
			!stored.provider_process_id.startsWith("opencode:")
		) {
			if (Option.isNone(resultOption)) return yield* expirePrompt(stored);
			// The runner sink owns the native reply and durable resolution.
			return;
		}
		const mapped =
			decision === "allow"
				? ("once" as const)
				: decision === "allow_always"
					? ("always" as const)
					: decision === "deny"
						? ("reject" as const)
						: undefined;
		const result =
			Option.getOrUndefined(resultOption) ??
			(stored && mapped
				? {
						sessionId: stored.session_id,
						toolName: stored.tool_name ?? "",
						mapped,
					}
				: undefined);

		if (result) {
			const sessionId = result.sessionId || visibleSessionId || "?";
			log.info(
				`client=${clientId} session=${sessionId} ${result.toolName}: ${result.mapped}`,
			);

			const engine = yield* OrchestrationEngineTag;
			const call = yield* engine.resolveSessionCallContextEffect(
				sessionId,
				undefined,
				{
					...(stored?.run_id ? { runId: stored.run_id } : {}),
					prompt: { id: stored?.id ?? requestId, kind: "permission" },
				},
			);
			const bindingId = yield* engine.getProviderForSessionEffect(sessionId);
			const traits =
				getProviderDriver(call?.account.driver ?? bindingId) ??
				PROVIDER_DRIVERS.opencode;

			// The adapter owns the reply: it scopes "always" to the session.
			const opencode = traits.runsOpenCodeServer
				? (yield* ProviderRegistryTag).getInstance("opencode")
				: undefined;
			if (opencode) {
				const replied = yield* Effect.result(
					opencode.resolvePermissionEffect(
						sessionId,
						stored?.provider_request_id ?? requestId,
						result.mapped,
						stored?.provider_process_id ?? undefined,
						...(call ? ([call] as const) : []),
					),
				);
				if (replied._tag === "Failure" && stored?.provider_process_id) {
					yield* resolveOpenCodePromptTarget(sessionId, stored);
					return yield* Effect.fail(replied.failure);
				}
				if (replied._tag === "Success" && stored) {
					yield* recordApprovalResolved(
						canonicalEvent("permission.resolved", sessionId, {
							id: stored.id,
							decision: result.mapped,
						}),
					);
				}
			}

			// Persist to opencode.jsonc when the user chose "Always Allow"
			if (
				decision === "allow_always" &&
				persistScope &&
				traits.runsOpenCodeServer
			) {
				yield* persistPermissionRule(
					call?.account.id ?? bindingId ?? MANAGED_OPENCODE_ACCOUNT_ID,
					result.toolName,
					persistScope,
					persistPattern,
				);
			}
			yield* restartProcessingTimeout(sessionId, stored?.run_id);
		}
	}).pipe(Effect.scoped);

const resolveOpenCodePromptTarget = (
	sessionId: string,
	prompt?: StoredPromptReference,
) =>
	Effect.gen(function* () {
		const providerProcessId = prompt?.provider_process_id;
		const engine = yield* Effect.serviceOption(OrchestrationEngineTag);
		const instances = yield* OpenCodeInstancesTag;
		const workspace = yield* Effect.serviceOption(SessionWorkspaceTag);
		const call =
			prompt && engine._tag === "Some"
				? yield* engine.value.resolveSessionCallContextEffect(
						sessionId,
						undefined,
						{
							...(prompt.run_id ? { runId: prompt.run_id } : {}),
							prompt: { id: prompt.id, kind: prompt.type },
						},
					)
				: undefined;
		const directory =
			call?.workspaceRoot ??
			(workspace._tag === "Some"
				? yield* workspace.value.get(sessionId)
				: undefined);
		const boundId =
			call?.account.id ??
			(engine._tag === "Some"
				? yield* engine.value.getProviderForSessionEffect(sessionId)
				: undefined) ??
			MANAGED_OPENCODE_ACCOUNT_ID;
		const running = providerProcessId
			? yield* instances.ifRunning(boundId, directory ?? null)
			: Option.some(yield* instances.use(boundId, directory ?? null));
		if (
			Option.isNone(running) ||
			(providerProcessId && running.value.promptProcessId !== providerProcessId)
		)
			return yield* prompt
				? expirePrompt(prompt)
				: Effect.fail(
						new WsRpcError({
							message: "The provider process is no longer running.",
						}),
					);
		const client = running.value;
		const session = yield* Effect.tryPromise(() =>
			client.session.get(sessionId),
		);
		return { client, directory: directory ?? session.directory };
	});

export const handleAskUserResponse = (
	clientId: string,
	payload: AskUserResponsePayload,
) =>
	Effect.gen(function* () {
		const activity = yield* SessionActivityTag;
		const slug = (yield* ConfigTag).slug;
		const log = yield* LoggerTag;

		const { toolId, answers } = payload;
		const stored = yield* readPromptReference(
			toolId,
			"question",
			activity.selectedSession(slug, clientId),
			payload.commandId,
		);
		if (stored?.status === "resolved") return;
		if (stored?.provider_process_id?.startsWith("opencode:"))
			yield* resolveOpenCodePromptTarget(stored.session_id, stored);
		const pendingInteractionsOption = yield* Effect.serviceOption(
			PendingInteractionServiceTag,
		);
		const pendingQuestion = Option.isSome(pendingInteractionsOption)
			? (yield* pendingInteractionsOption.value.listPendingQuestions()).find(
					(question) => question.requestId === toolId,
				)
			: undefined;
		const sessionId =
			stored?.session_id ||
			pendingQuestion?.sessionId ||
			activity.selectedSession(slug, clientId) ||
			"";
		const formatted = formatAnswers(answers);
		const hasSecret =
			stored?.has_secret === 1 ||
			pendingQuestion?.questions.some((question) => question.isSecret);
		const loggedAnswers = hasSecret ? "[redacted]" : formatted;
		log.info(
			`client=${clientId} session=${sessionId} answering: ${toolId} payload=${JSON.stringify({ id: toolId, answers: loggedAnswers })}`,
		);
		// Codex async questions are answered by a follow-up message, not the provider.
		if (pendingQuestion?.delivery === "async") {
			if (hasSecret)
				return yield* new WsRpcError({
					message:
						"Secret answers cannot be sent as persisted follow-up messages.",
				});
			const question = pendingQuestion;
			return yield* resolveAsyncQuestion(
				question,
				answers,
				Effect.gen(function* () {
					const input = {
						clientId,
						sessionId: question.sessionId,
						text: question.questions
							.map(
								(item, index) =>
									`${item.question}\n${answers[String(index)] ?? ""}`,
							)
							.join("\n\n"),
						commandId: `async-question:${question.requestId}`,
					};
					const sent = yield* sendMessageToSession({
						...input,
						delivery: "steer",
					});
					if ("refused" in sent)
						yield* sendMessageToSession({ ...input, delivery: "queue" });
				}),
			);
		}
		const providerProcessId =
			stored?.provider_process_id ?? pendingQuestion?.providerProcessId;
		const nativeRequestId =
			stored?.provider_request_id ?? pendingQuestion?.providerRequestId;
		const providerRequestId = nativeRequestId ?? toolId;
		const engineOption = yield* Effect.serviceOption(OrchestrationEngineTag);
		if (hasSecret && Option.isNone(engineOption))
			return yield* new WsRpcError({
				message: "Secret answers require the secure command service.",
			});
		if (Option.isSome(engineOption)) {
			if (pendingQuestion?.recovered) {
				const read = Option.getOrUndefined(
					yield* Effect.serviceOption(ReadQueryEffectTag),
				);
				const openTool = yield* Effect.result(
					pendingQuestion.toolCallId && read?.getPendingClaudeQuestionTool
						? read.getPendingClaudeQuestionTool(
								sessionId,
								pendingQuestion.toolCallId,
							)
						: Effect.succeed(undefined),
				);
				if (read && (openTool._tag === "Failure" || !openTool.success)) {
					const turns = Option.getOrUndefined(
						yield* Effect.serviceOption(ProviderTurnServiceTag),
					);
					if (turns?.completeRecoveredQuestion)
						yield* turns.completeRecoveredQuestion(pendingQuestion, null);
					return yield* new WsRpcError({
						message:
							"This question is no longer answerable. Send a new message to continue.",
					});
				}
			}
			yield* engineOption.value
				.dispatchEffect({
					type: "resolve_question",
					commandId: payload.commandId ?? createCommandId(),
					sessionId,
					requestId: toolId,
					answers,
					...(hasSecret
						? {
								secretAnswerIndices:
									pendingQuestion?.questions.flatMap((question, index) =>
										question.isSecret ? [String(index)] : [],
									) ?? [],
							}
						: {}),
					...(providerProcessId ? { providerProcessId } : {}),
					...(nativeRequestId ? { nativeRequestId } : {}),
				})
				.pipe(refuseSettledAnswer);
			yield* restartProcessingTimeout(sessionId, stored?.run_id);
			return;
		}

		if (pendingInteractionsOption._tag === "Some") {
			if (
				stored?.provider_process_id &&
				!stored.provider_process_id.startsWith("opencode:")
			) {
				if (pendingQuestion?.recovered) return yield* expirePrompt(stored);
			}
			if (pendingQuestion?.recovered) {
				const answerText = pendingQuestion.questions
					.map(
						(question, index) =>
							`Answer to your question "${question.question}": ${answers[String(index)] ?? ""}`,
					)
					.join("\n");
				const turnsOption = yield* Effect.serviceOption(ProviderTurnServiceTag);
				const turns = Option.getOrUndefined(turnsOption);
				if (!turns?.completeRecoveredQuestion) {
					return yield* new WsRpcError({
						message:
							"This question cannot be answered right now. Send a new message to continue.",
					});
				}
				const completed = yield* turns.completeRecoveredQuestion(
					pendingQuestion,
					answerText,
					answers,
				);
				if (!completed)
					return yield* new WsRpcError({
						message:
							"This question is no longer answerable. Send a new message to continue.",
					});
				yield* sendMessageToSession({
					clientId,
					sessionId: pendingQuestion.sessionId || sessionId,
					text: answerText,
					commandId: payload.commandId ?? createCommandId(),
				});
				// The follow-up send owns its new timeout, not this recovered prompt.
				return;
			}
			const resolvedOption =
				yield* pendingInteractionsOption.value.resolveQuestionFromBrowser(
					toolId,
					answers as Record<string, unknown>,
				);
			const resolved = Option.getOrUndefined(resolvedOption);
			if (resolved) {
				const questionSessionId = resolved.sessionId || sessionId;
				const engineOption = yield* Effect.serviceOption(
					OrchestrationEngineTag,
				);
				if (engineOption._tag === "Some") {
					const providerId =
						yield* engineOption.value.getProviderForSessionEffect(
							questionSessionId,
						);
					if (
						(getProviderDriver(providerId) ?? PROVIDER_DRIVERS.opencode)
							.interactionSink !== "permission-asking"
					) {
						log.warn(
							`client=${clientId} session=${questionSessionId} service-owned question ${toolId} resolved for provider=${providerId ?? "unknown"}`,
						);
					}
				}
				// Not announceQuestionResolved: the event sink or the recovered turn
				// records this resolution, not the handler.
				yield* restartProcessingTimeout(questionSessionId, stored?.run_id);
				return;
			}
		}

		if (
			stored?.provider_process_id &&
			!stored.provider_process_id.startsWith("opencode:")
		)
			return yield* expirePrompt(stored);
		// OpenCode REST API path with fallback for legacy prompt rows.
		const { client, directory } = yield* resolveOpenCodePromptTarget(
			sessionId,
			stored,
		);
		const replyResult = yield* Effect.result(
			Effect.tryPromise(() =>
				client.question.reply(providerRequestId, formatted, directory),
			),
		);
		if (replyResult._tag === "Success") {
			yield* announceQuestionResolved(
				sessionId,
				toolId,
				answers,
				stored?.run_id,
			);
			return;
		}
		if (stored?.provider_request_id) {
			if (stored.provider_process_id)
				yield* resolveOpenCodePromptTarget(sessionId, stored);
			return yield* new WsRpcError({
				message: `OpenCode could not answer this question: ${String(replyResult.failure)}`,
			});
		}

		log.warn(
			`client=${clientId} session=${sessionId} replyQuestion failed for ${toolId}: ${replyResult.failure}`,
		);

		// Fallback: query pending questions and reply to the first match
		const fallbackResult = yield* Effect.result(
			Effect.gen(function* () {
				const pendingQuestions = yield* Effect.tryPromise(() =>
					client.question.list(directory),
				);
				const question =
					pendingQuestions.find(
						(question) => question["sessionID"] === sessionId,
					) ??
					pendingQuestions.find(
						(question) => question["sessionID"] === undefined,
					);
				if (question) {
					const queId = question.id;
					log.info(
						`client=${clientId} session=${sessionId} API fallback: ${toolId} → ${queId}`,
					);
					yield* Effect.tryPromise(() =>
						client.question.reply(queId, formatted, directory),
					);
					yield* announceQuestionResolved(
						sessionId,
						stored?.id ?? queId,
						answers,
						stored?.id === queId ? stored.run_id : undefined,
					);
					return true;
				}
				return false;
			}),
		);

		if (fallbackResult._tag === "Success" && fallbackResult.success) return;

		if (fallbackResult._tag === "Failure") {
			log.warn(
				`client=${clientId} session=${sessionId} API fallback also failed: ${fallbackResult.failure}`,
			);
		}

		log.warn(
			`client=${clientId} session=${sessionId} answer DROPPED (no pending question found): ${toolId}`,
		);

		return yield* new WsRpcError({
			message:
				"This question was asked in a terminal session and can't be answered from the browser. Answer it in the terminal, or send a follow-up message to continue.",
		});
	}).pipe(Effect.scoped);

export const handleQuestionReject = (
	clientId: string,
	payload: QuestionRejectPayload,
) =>
	Effect.gen(function* () {
		const activity = yield* SessionActivityTag;
		const slug = (yield* ConfigTag).slug;
		const log = yield* LoggerTag;

		const { toolId } = payload;
		if (!toolId) return;

		const stored = yield* readPromptReference(
			toolId,
			"question",
			activity.selectedSession(slug, clientId),
			payload.commandId,
		);
		if (stored?.status === "resolved") return;
		if (stored?.provider_process_id?.startsWith("opencode:"))
			yield* resolveOpenCodePromptTarget(stored.session_id, stored);
		const pendingInteractionsOption = yield* Effect.serviceOption(
			PendingInteractionServiceTag,
		);
		const pendingQuestion = Option.isSome(pendingInteractionsOption)
			? (yield* pendingInteractionsOption.value.listPendingQuestions()).find(
					(question) => question.requestId === toolId,
				)
			: undefined;
		const sessionId =
			stored?.session_id ||
			pendingQuestion?.sessionId ||
			activity.selectedSession(slug, clientId) ||
			"";
		const providerProcessId =
			stored?.provider_process_id ?? pendingQuestion?.providerProcessId;
		const nativeRequestId =
			stored?.provider_request_id ?? pendingQuestion?.providerRequestId;
		const providerRequestId = nativeRequestId ?? toolId;
		// Codex async questions are dismissed locally; the provider never waits on them.
		if (pendingQuestion?.delivery === "async")
			return yield* resolveAsyncQuestion(pendingQuestion, null);
		const engineOption = yield* Effect.serviceOption(OrchestrationEngineTag);
		if (Option.isSome(engineOption)) {
			const call = yield* engineOption.value.resolveSessionCallContextEffect(
				sessionId,
				undefined,
				{
					...(stored?.run_id ? { runId: stored.run_id } : {}),
					prompt: { id: stored?.id ?? toolId, kind: "question" },
				},
			);
			const providerId =
				call?.account.driver ??
				(yield* engineOption.value.getProviderForSessionEffect(sessionId));
			if (providerId === "claude")
				return yield* new WsRpcError({
					message:
						"Claude questions require an answer before the turn can continue.",
				});
			yield* engineOption.value
				.dispatchEffect({
					type: "resolve_question",
					commandId: payload.commandId ?? createCommandId(),
					sessionId,
					requestId: toolId,
					answers: {},
					operation: "reject",
					...(providerProcessId ? { providerProcessId } : {}),
					...(nativeRequestId ? { nativeRequestId } : {}),
				})
				.pipe(refuseSettledAnswer);
			yield* restartProcessingTimeout(sessionId, stored?.run_id);
			return;
		}

		log.info(`client=${clientId} session=${sessionId} rejecting: ${toolId}`);

		if (pendingInteractionsOption._tag === "Some") {
			const pendingQuestions =
				yield* pendingInteractionsOption.value.listPendingQuestions();
			const pendingQuestion = pendingQuestions.find(
				(question) => question.requestId === toolId,
			);
			if (
				stored?.provider_process_id &&
				!stored.provider_process_id.startsWith("opencode:") &&
				pendingQuestion?.recovered
			)
				return yield* expirePrompt(stored);
			if (pendingQuestion) {
				const questionSessionId = pendingQuestion.sessionId || sessionId;
				const engineOption = yield* Effect.serviceOption(
					OrchestrationEngineTag,
				);
				const providerId =
					engineOption._tag === "Some"
						? yield* engineOption.value.getProviderForSessionEffect(
								questionSessionId,
							)
						: undefined;
				if (providerId === "claude") {
					log.warn(
						`client=${clientId} session=${questionSessionId} refused to skip Claude question ${toolId}`,
					);
					return yield* new WsRpcError({
						message:
							"Claude questions require an answer before the turn can continue.",
					});
				}
			}

			const resolvedOption =
				yield* pendingInteractionsOption.value.resolveQuestionFromBrowser(
					toolId,
					{},
				);
			const resolved = Option.getOrUndefined(resolvedOption);
			if (resolved) {
				const questionSessionId = resolved.sessionId || sessionId;
				const engineOption = yield* Effect.serviceOption(
					OrchestrationEngineTag,
				);
				if (engineOption._tag === "Some") {
					const providerId =
						yield* engineOption.value.getProviderForSessionEffect(
							questionSessionId,
						);
					if (
						(getProviderDriver(providerId) ?? PROVIDER_DRIVERS.opencode)
							.interactionSink !== "permission-asking"
					) {
						log.warn(
							`client=${clientId} session=${questionSessionId} service-owned question reject ${toolId} resolved for provider=${providerId ?? "unknown"}`,
						);
					}
				}
				// A live question's event sink records the resolution; a recovered
				// one has no sink left, so it is recorded here.
				if (resolved.question.recovered) {
					yield* announceQuestionResolved(
						questionSessionId,
						toolId,
						{},
						stored?.run_id,
					);
				} else {
					yield* restartProcessingTimeout(questionSessionId, stored?.run_id);
				}
				return;
			}
		}

		if (
			stored?.provider_process_id &&
			!stored.provider_process_id.startsWith("opencode:")
		)
			return yield* expirePrompt(stored);
		// OpenCode REST API path with fallback for legacy prompt rows.
		const { client, directory } = yield* resolveOpenCodePromptTarget(
			sessionId,
			stored,
		);
		const rejectResult = yield* Effect.result(
			Effect.tryPromise(() =>
				client.question.reject(providerRequestId, directory),
			),
		);
		if (rejectResult._tag === "Success") {
			yield* announceQuestionResolved(sessionId, toolId, {}, stored?.run_id);
			return;
		}
		if (stored?.provider_request_id) {
			if (stored.provider_process_id)
				yield* resolveOpenCodePromptTarget(sessionId, stored);
			return yield* new WsRpcError({
				message: `OpenCode could not reject this question: ${String(rejectResult.failure)}`,
			});
		}

		log.warn(
			`client=${clientId} session=${sessionId} rejectQuestion failed for ${toolId}: ${rejectResult.failure}`,
		);

		// Fallback: query pending questions
		const fallbackResult = yield* Effect.result(
			Effect.gen(function* () {
				const pendingQuestions = yield* Effect.tryPromise(() =>
					client.question.list(directory),
				);
				const question =
					pendingQuestions.find(
						(question) => question["sessionID"] === sessionId,
					) ??
					pendingQuestions.find(
						(question) => question["sessionID"] === undefined,
					);
				if (question) {
					const queId = question.id;
					log.info(
						`client=${clientId} session=${sessionId} reject fallback: ${toolId} → ${queId}`,
					);
					yield* Effect.tryPromise(() =>
						client.question.reject(queId, directory),
					);
					yield* announceQuestionResolved(
						sessionId,
						stored?.id ?? queId,
						{},
						stored?.id === queId ? stored.run_id : undefined,
					);
					return true;
				}
				return false;
			}),
		);

		if (fallbackResult._tag === "Success" && fallbackResult.success) return;

		if (fallbackResult._tag === "Failure") {
			log.warn(
				`client=${clientId} session=${sessionId} reject fallback also failed: ${fallbackResult.failure}`,
			);
		}

		// Fail the RPC so the QuestionCard can show why.
		return yield* new WsRpcError({
			message:
				"This question was asked in a terminal session and can't be skipped from the browser. Answer it in the terminal, or send a follow-up message to continue.",
		});
	}).pipe(Effect.scoped);
