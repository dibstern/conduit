import { realpathSync } from "node:fs";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { DEFAULT_CONFIG_DIR } from "../../env.js";
import type { ProviderStateEffect } from "../../persistence/effect/provider-state-effect.js";
import type { ReadQueryEffect } from "../../persistence/effect/read-query-effect.js";
import { ProviderInstanceFailure } from "../errors.js";
import { renderForkDigest } from "../fork-digest.js";
import { historicalMessageText } from "../historical-message-text.js";
import { resolveRunnerForkDigest } from "../runner/runner-fork-digest.js";
import type { RunnerDriverPieces } from "../runner/runner-provider-instance.js";
import type { TurnFacts } from "../runner/turn-facts.js";
import { modelParameterChoices } from "../turn-settings.js";
import { discoverCodex, discoverCodexEffect } from "./codex-discovery.js";
import { codexAccountHome, prepareCodexAccount } from "./codex-home.js";
import {
	readCodexNativeTurns,
	readCodexRemovedTurns,
} from "./codex-native-history.js";
import {
	readCodexSessionIdentity,
	writeCodexSessionIdentity,
} from "./codex-session-store.js";
import { generateCodexText } from "./codex-text-generation.js";

export const makeCodexRunnerDriver = (
	persistence?: {
		readonly read: ReadQueryEffect;
		readonly state: Pick<ProviderStateEffect, "getState" | "saveUpdates">;
		readonly sql?: SqlClient.SqlClient;
	},
	configDir = DEFAULT_CONFIG_DIR,
): RunnerDriverPieces => ({
	driverKind: "codex",
	stopTask: true, // Stop tasks terminates a background terminal (82tn.32.28).
	nativeCommands: true, // Goal actions go as native goal requests (82tn.32.27).
	// A goal action with no live thread launches Codex by itself (1xjj0); nothing else warms it.
	preparePreWarmEffect: (input) =>
		Effect.succeed({ type: "pre-warm", sessionId: input.sessionId, input }),
	discoverEffect: (directory, account, options, call) =>
		discoverCodexEffect(
			call?.account ?? account,
			call?.workspaceRoot ?? directory,
			configDir,
			options,
		),
	generateTextEffect: (input) => generateCodexText(input, configDir),
	prepareTurnEffect: (input) =>
		Effect.gen(function* () {
			const continuationHistory =
				input.continuation && persistence
					? yield* persistence.read
							.getSessionMessagesWithParts(input.sessionId)
							.pipe(
								Effect.mapError(
									(cause) =>
										new ProviderInstanceFailure({
											providerId: "codex",
											operation: "continuation history",
											cause,
										}),
								),
							)
					: undefined;
			const cut = input.continuation?.cutOffMessageId;
			const cutMessage = cut
				? continuationHistory?.find((message) => message.id === cut)
				: undefined;
			const prompt = cutMessage
				? historicalMessageText(cutMessage)
				: input.prompt;
			if (input.continuation && !prompt.trim())
				return yield* Effect.fail(
					new ProviderInstanceFailure({
						providerId: "codex",
						operation: "continuation prompt",
						cause: "The interrupted request could not be read.",
					}),
				);
			const { home, env } = yield* prepareCodexAccount(
				input.account,
				configDir,
			);
			const catalog = yield* discoverCodex(
				home,
				env,
				input.workspaceRoot,
				true,
			);
			// The runner owns the auth error and its durable turn terminal.
			const model = (catalog.signedIn ? catalog.models : []).find(
				({ id }) => id === input.model?.modelId,
			);
			const command = /^\/([^\s]+)(?:\s|$)/.exec(prompt)?.[1];
			const skill = catalog.signedIn
				? catalog.skills.find(({ name }) => name === command)
				: undefined;
			const choice = modelParameterChoices(
				model ?? { id: input.model?.modelId ?? "" },
			).resolve(model ? (input.variant ?? "") : "");
			if (Result.isFailure(choice)) {
				return yield* Effect.fail(
					new ProviderInstanceFailure({
						providerId: "codex",
						operation: "prepare turn",
						cause: choice.failure,
						code: "model_parameters_unavailable",
					}),
				);
			}
			const resolvedEffort = choice.success.values.find(
				({ id }) => id === "effort",
			)?.value;
			const digest = yield* resolveRunnerForkDigest(
				input,
				"codex.forkDigest",
				persistence,
			).pipe(
				Effect.mapError(
					(cause) =>
						new ProviderInstanceFailure({
							providerId: "codex",
							operation: "fork seed",
							cause,
						}),
				),
			);
			const identity = yield* Effect.try({
				try: () => readCodexSessionIdentity(configDir, input.sessionId),
				catch: (cause) =>
					new ProviderInstanceFailure({
						providerId: "codex",
						operation: "session identity",
						cause,
					}),
			});
			const sql = persistence?.sql;
			let revertBeforeTurnId: string | undefined;
			const rewind = input.rewind;
			if (rewind && sql) {
				revertBeforeTurnId = yield* Effect.gen(function* () {
					const messages = yield* sql<{
						id: string;
						turnId: string;
					}>`SELECT id, COALESCE(turn_id, id) AS turnId
						FROM messages WHERE session_id = ${input.sessionId} ORDER BY ordinal, created_at, id`;
					const kept = rewind.resumeSessionAt;
					const keptIndex =
						kept === null ? -1 : messages.findIndex(({ id }) => id === kept);
					if (kept !== null && keptIndex < 0)
						return yield* Effect.fail(
							new Error(`Codex rewind kept message ${kept} was not found`),
						);
					const removed = new Set(
						messages.slice(keptIndex + 1).map(({ turnId }) => turnId),
					);
					// 82tn.51: a head move took these rows off the path Codex holds; their native turns
					// come from their journalled rows, earliest first. An outbox row written before the
					// rewind listed them names only the cut.
					const offHead = yield* readCodexRemovedTurns(
						input.sessionId,
						rewind.removedMessageIds ??
							(rewind.targetMessageId === undefined
								? []
								: [rewind.targetMessageId]),
					).pipe(Effect.provideService(SqlClient.SqlClient, sql));
					const refs = yield* readCodexNativeTurns(input.sessionId).pipe(
						Effect.provideService(SqlClient.SqlClient, sql),
					);
					return [
						...offHead,
						...refs.filter(({ turnId }) => removed.has(turnId)),
					].find(
						({ threadId }) =>
							!identity ||
							threadId === identity.threadId ||
							identity.inheritedThreadIds?.includes(threadId) ||
							threadId === identity.forkSource?.threadId,
					)?.nativeTurnId;
				}).pipe(
					Effect.mapError(
						(cause) =>
							new ProviderInstanceFailure({
								providerId: "codex",
								operation: "rewind boundary",
								cause,
							}),
					),
				);
			}
			const previousHome =
				identity?.codexHome ?? codexAccountHome(undefined, configDir);
			if (revertBeforeTurnId && !identity)
				return yield* Effect.fail(
					new ProviderInstanceFailure({
						providerId: "codex",
						operation: "rewind",
						cause:
							"Codex conversation rewind failed: native thread identity is missing",
					}),
				);
			if (identity && previousHome !== home) {
				const shared = yield* Effect.try(
					() =>
						realpathSync(join(previousHome, "sessions")) ===
						realpathSync(join(home, "sessions")),
				).pipe(Effect.orElseSucceed(() => false));
				// Pending forks keep their frozen cut when the launch account changes.
				let resumeFallbackDigest =
					identity.forkSource || identity.forkSeedPending
						? identity.resumeFallbackDigest
						: undefined;
				if (!shared && persistence && !resumeFallbackDigest) {
					const history =
						continuationHistory ??
						(yield* persistence.read
							.getSessionMessagesWithParts(input.sessionId)
							.pipe(
								Effect.mapError(
									(cause) =>
										new ProviderInstanceFailure({
											providerId: "codex",
											operation: "continuation history",
											cause,
										}),
								),
							));
					const index = cut
						? history.findIndex((message) => message.id === cut)
						: -1;
					resumeFallbackDigest = renderForkDigest(
						index >= 0 ? history.slice(0, index) : history,
					);
				}
				yield* Effect.try({
					try: () => {
						const moved = {
							...identity,
							codexHome: home,
							continuationKind: "native-thread" as const,
							continuationInputId: input.inputId,
						};
						if (resumeFallbackDigest)
							moved.resumeFallbackDigest = resumeFallbackDigest;
						else delete moved.resumeFallbackDigest;
						writeCodexSessionIdentity(configDir, input.sessionId, moved);
					},
					catch: (cause) =>
						new ProviderInstanceFailure({
							providerId: "codex",
							operation: "switch account home",
							cause,
						}),
				});
			}
			const facts: TurnFacts = {
				_tag: "Codex",
				...(resolvedEffort ? { effort: resolvedEffort } : {}),
				skill: skill?.path
					? { _tag: "Skill", name: skill.name, path: skill.path }
					: { _tag: "None" },
				truncate: revertBeforeTurnId
					? { _tag: "Before", turnId: revertBeforeTurnId }
					: { _tag: "None" },
				...(typeof digest === "string" ? { forkDigest: digest } : {}),
			};
			return {
				input: {
					...input,
					prompt,
					instanceId: input.account?.id ?? input.instanceId ?? "codex",
					facts,
				},
			};
		}),
});
