// conduit's own permission prompt for the conduit tools that ask first. It is
// the same prompt a provider raises, so the chat card and the phone push show
// it, but the answer goes to the waiting call instead of a provider. A Run's
// stop, or its session's, ends the wait and clears the prompt.

import { randomUUID } from "node:crypto";
import { type Context, Deferred, Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { CONDUIT_APPROVAL_WAIT_MS } from "../contracts/page-constants.js";
import type { ProviderAdapterProjectContext } from "../domain/daemon/Services/provider-adapters.js";
import { PendingInteractionServiceTag } from "../domain/project-services/Services/pending-interaction-service.js";
import { getPermissionMode } from "../domain/project-services/Services/session-overrides-state.js";
import { makeCommitAndSignal } from "../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../persistence/effect/event-store-effect.js";
import { canonicalEvent } from "../persistence/events.js";
import type { PermissionId } from "../shared-types.js";
import type { ConduitApproval, ConduitApprovals } from "./conduit-tools.js";

/** The provider process a conduit-raised prompt names, so its answer comes back to conduit. */
export const CONDUIT_APPROVAL_PROCESS_ID = "conduit";

interface Waiting {
	readonly sessionId: string;
	readonly runId: string | undefined;
	readonly stopped: Deferred.Deferred<void>;
	readonly settled: Deferred.Deferred<void>;
}

export const makeConduitApprovals = (deps: {
	/** The session's open project; none while it is closed. */
	readonly projectContext: (
		sessionId: string,
	) => Effect.Effect<
		Context.Context<ProviderAdapterProjectContext> | undefined
	>;
}): ConduitApprovals => {
	const waiting = new Set<Waiting>();
	// An ask can reach the daemon after its Run's stop, sent before the runner heard of it.
	const stoppedRuns = new Set<string>();

	const ask = (
		sessionId: string,
		toolName: string,
		input: unknown,
		runId: string | undefined,
	) =>
		Effect.gen(function* () {
			const pending = yield* PendingInteractionServiceTag;
			const store = yield* EventStoreEffectTag;
			const sql = yield* SqlClient.SqlClient;
			const commit = yield* makeCommitAndSignal;
			const id = `per_${randomUUID()}` as PermissionId;
			const metadata = runId ? { runId } : {};
			const entry: Waiting = {
				sessionId,
				runId,
				stopped: yield* Deferred.make<void>(),
				settled: yield* Deferred.make<void>(),
			};
			// The release settles the answer: the durable row has the last word.
			let verdict: ConduitApproval = "unavailable";
			yield* Effect.acquireUseRelease(
				Effect.gen(function* () {
					waiting.add(entry);
					const toolInput =
						typeof input === "object" && input !== null && !Array.isArray(input)
							? (input as Record<string, unknown>)
							: {};
					return yield* pending.beginPermissionRequest({
						requestId: id,
						sessionId,
						toolName,
						toolInput,
						always: [],
					});
				}),
				({ awaitResponse }) =>
					Effect.gen(function* () {
						if (runId && stoppedRuns.has(runId))
							return "stopped" satisfies ConduitApproval;
						yield* commit([
							canonicalEvent(
								"permission.asked",
								sessionId,
								{
									id,
									providerProcessId: CONDUIT_APPROVAL_PROCESS_ID,
									sessionId,
									toolName,
									input,
									always: [],
								},
								{ metadata, provider: CONDUIT_APPROVAL_PROCESS_ID },
							),
						]);
						return yield* Effect.raceFirst(
							awaitResponse.pipe(
								Effect.map(
									({ decision }): ConduitApproval =>
										decision === "reject" ? "declined" : "allowed",
								),
								Effect.orElseSucceed((): ConduitApproval => "stopped"),
							),
							Deferred.await(entry.stopped).pipe(
								Effect.as<ConduitApproval>("stopped"),
								Effect.timeoutOrElse({
									duration: CONDUIT_APPROVAL_WAIT_MS,
									orElse: () => Effect.succeed<ConduitApproval>("expired"),
								}),
							),
						);
					}),
				// Whatever ended the wait, the prompt leaves the chat with its answer.
				(_, exit) =>
					Effect.gen(function* () {
						yield* pending.resolvePermissionRequest(id, {
							decision: "reject",
						});
						const answer: ConduitApproval = Exit.isSuccess(exit)
							? exit.value
							: "stopped";
						verdict = yield* commit.write((project) =>
							Effect.gen(function* () {
								// Checked under the write so a stop that lands while it waits still wins.
								const proposed: ConduitApproval =
									answer === "allowed" &&
									(yield* Deferred.isDone(entry.stopped))
										? "stopped"
										: answer;
								const [row] = yield* sql<{
									readonly status: string;
									readonly decision: string | null;
								}>`SELECT status, decision FROM pending_approvals WHERE id = ${id}`;
								if (row === undefined) return proposed;
								// Someone else resolved it first, such as a second browser's expiry.
								if (row.status !== "pending")
									return proposed === "allowed" &&
										row.decision !== "once" &&
										row.decision !== "always"
										? "declined"
										: proposed;
								yield* project(
									yield* store.appendBatch([
										canonicalEvent(
											"permission.resolved",
											sessionId,
											{
												id,
												providerProcessId: CONDUIT_APPROVAL_PROCESS_ID,
												decision: proposed === "allowed" ? "once" : "reject",
											},
											{ metadata, provider: CONDUIT_APPROVAL_PROCESS_ID },
										),
									]),
								);
								return proposed;
							}),
						);
					}).pipe(
						Effect.ignore,
						Effect.ensuring(
							Effect.sync(() => waiting.delete(entry)).pipe(
								Effect.andThen(Deferred.succeed(entry.settled, undefined)),
							),
						),
					),
			);
			return verdict;
		});

	return {
		mode: (sessionId) =>
			deps
				.projectContext(sessionId)
				.pipe(
					Effect.flatMap((context) =>
						context
							? getPermissionMode(sessionId).pipe(Effect.provide(context))
							: Effect.succeed(undefined),
					),
				),
		ask: (sessionId, tool, call) =>
			deps.projectContext(sessionId).pipe(
				Effect.flatMap((context) =>
					context
						? ask(sessionId, tool.name, call.arguments ?? {}, call.runId).pipe(
								Effect.provide(context),
								Effect.orElseSucceed((): ConduitApproval => "unavailable"),
							)
						: Effect.succeed<ConduitApproval>("unavailable"),
				),
			),
		// Fences the Runs and takes the waiting asks in one step, so an ask
		// registering in between cannot miss both.
		cancel: (sessionId, runIds) =>
			Effect.suspend(() => {
				for (const runId of runIds ?? []) stoppedRuns.add(runId);
				return Effect.forEach(
					[...waiting].filter(
						(entry) =>
							entry.sessionId === sessionId &&
							(runIds === undefined ||
								(entry.runId !== undefined && runIds.includes(entry.runId))),
					),
					(entry) =>
						Deferred.succeed(entry.stopped, undefined).pipe(
							Effect.andThen(Deferred.await(entry.settled)),
						),
					{ discard: true, concurrency: "unbounded" },
				);
			}),
	};
};
