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
import { isRecord } from "../utils.js";
import type { ConduitApproval, ConduitApprovals } from "./conduit-tools.js";

/** The provider process a conduit-raised prompt names, so its answer comes back to conduit. */
export const CONDUIT_APPROVAL_PROCESS_ID = "conduit";

interface Waiting {
	readonly sessionId: string;
	readonly runId: string | undefined;
	readonly stopped: Deferred.Deferred<void>;
	readonly settled: Deferred.Deferred<void>;
}

interface Asks {
	readonly waiting: Set<Waiting>;
	/** An ask can reach the daemon after its Run's stop, sent before the runner heard of it. */
	readonly stoppedRuns: Set<string>;
}

/** The session's open project; none while it is closed. */
type ProjectOf = (
	sessionId: string,
) => Effect.Effect<
	| { readonly context: Context.Context<ProviderAdapterProjectContext> }
	| undefined,
	unknown
>;

const inProject = <A>(
	projectOf: ProjectOf,
	sessionId: string,
	effect: Effect.Effect<A, unknown, ProviderAdapterProjectContext>,
	closed: A,
): Effect.Effect<A> =>
	projectOf(sessionId).pipe(
		Effect.flatMap((project) =>
			project
				? effect.pipe(Effect.provide(project.context))
				: Effect.succeed(closed),
		),
		Effect.orElseSucceed(() => closed),
	);

const ALLOWING = new Set(["once", "always"]);

/** A stop wins over an approval, and so does a resolution someone else recorded first. */
const settledAnswer = (
	answer: ConduitApproval,
	stopped: boolean,
	row:
		| { readonly status: string; readonly decision: string | null }
		| undefined,
): ConduitApproval => {
	if (answer !== "allowed") return answer;
	if (stopped) return "stopped";
	return row?.status !== "resolved" || ALLOWING.has(row.decision ?? "")
		? "allowed"
		: "declined";
};

const ask = (
	asks: Asks,
	sessionId: string,
	toolName: string,
	input: Record<string, unknown>,
	runId: string | undefined,
) =>
	Effect.gen(function* () {
		const pending = yield* PendingInteractionServiceTag;
		const store = yield* EventStoreEffectTag;
		const sql = yield* SqlClient.SqlClient;
		const commit = yield* makeCommitAndSignal;
		const id = `per_${randomUUID()}` as PermissionId;
		const event = {
			metadata: runId ? { runId } : {},
			provider: CONDUIT_APPROVAL_PROCESS_ID,
		};
		const entry: Waiting = {
			sessionId,
			runId,
			stopped: yield* Deferred.make<void>(),
			settled: yield* Deferred.make<void>(),
		};
		const answered = (
			awaitResponse: Effect.Effect<{ readonly decision: string }, unknown>,
		) =>
			commit([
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
					event,
				),
			]).pipe(
				Effect.andThen(
					Effect.raceFirst(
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
					),
				),
			);
		// Whatever ended the wait, the prompt leaves the chat with its answer. The
		// stop is checked under the write, so one that lands while it waits still wins.
		const settle = (answer: ConduitApproval) =>
			pending.resolvePermissionRequest(id, { decision: "reject" }).pipe(
				Effect.andThen(
					commit.write((project) =>
						Effect.gen(function* () {
							const [row] = yield* sql<{
								readonly status: string;
								readonly decision: string | null;
							}>`SELECT status, decision FROM pending_approvals WHERE id = ${id}`;
							const settled = settledAnswer(
								answer,
								yield* Deferred.isDone(entry.stopped),
								row,
							);
							if (row?.status === "pending")
								yield* project(
									yield* store.appendBatch([
										canonicalEvent(
											"permission.resolved",
											sessionId,
											{
												id,
												providerProcessId: CONDUIT_APPROVAL_PROCESS_ID,
												decision: settled === "allowed" ? "once" : "reject",
											},
											event,
										),
									]),
								);
							return settled;
						}),
					),
				),
			);
		// The durable row has the last word; a failed settle never allows.
		let verdict: ConduitApproval = "unavailable";
		yield* Effect.acquireUseRelease(
			Effect.sync(() => asks.waiting.add(entry)).pipe(
				Effect.andThen(
					pending.beginPermissionRequest({
						requestId: id,
						sessionId,
						toolName,
						toolInput: input,
						always: [],
					}),
				),
			),
			({ awaitResponse }) =>
				asks.stoppedRuns.has(runId ?? "")
					? Effect.succeed<ConduitApproval>("stopped")
					: answered(awaitResponse),
			(_, exit) =>
				settle(Exit.isSuccess(exit) ? exit.value : "stopped").pipe(
					Effect.tap((settled) => Effect.sync(() => (verdict = settled))),
					Effect.ignore,
					Effect.ensuring(
						Effect.sync(() => asks.waiting.delete(entry)).pipe(
							Effect.andThen(Deferred.succeed(entry.settled, undefined)),
						),
					),
				),
		);
		return verdict;
	});

/** Fences the Runs and takes the waiting asks in one step, so an ask registering in between cannot miss both. */
const cancel = (asks: Asks, sessionId: string, runIds?: readonly string[]) =>
	Effect.suspend(() => {
		for (const runId of runIds ?? []) asks.stoppedRuns.add(runId);
		return Effect.forEach(
			[...asks.waiting].filter(
				(entry) =>
					entry.sessionId === sessionId &&
					(runIds === undefined ||
						runIds.some((runId) => runId === entry.runId)),
			),
			(entry) =>
				Deferred.succeed(entry.stopped, undefined).pipe(
					Effect.andThen(Deferred.await(entry.settled)),
				),
			{ discard: true, concurrency: "unbounded" },
		);
	});

export const makeConduitApprovals = (deps: {
	readonly projectOf: ProjectOf;
}): ConduitApprovals => {
	const asks: Asks = { waiting: new Set(), stoppedRuns: new Set() };
	return {
		mode: (sessionId) =>
			inProject(
				deps.projectOf,
				sessionId,
				getPermissionMode(sessionId),
				undefined,
			),
		ask: (sessionId, tool, call) =>
			inProject(
				deps.projectOf,
				sessionId,
				ask(
					asks,
					sessionId,
					tool.name,
					isRecord(call.arguments) ? call.arguments : {},
					call.runId,
				),
				"unavailable",
			),
		cancel: (sessionId, runIds) => cancel(asks, sessionId, runIds),
	};
};
