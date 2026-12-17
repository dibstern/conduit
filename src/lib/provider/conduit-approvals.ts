// conduit's own permission prompt for the conduit tools that ask first. It is
// the same prompt a provider raises, so the chat card and the phone push show
// it, but the answer goes to the waiting call instead of a provider. A Run's
// stop, or its session's, ends the wait and clears the prompt. Always allow
// lets the tool's later calls skip it for the rest of the Run, while the
// session's permission mode stays the same; a restart forgets it.

import { randomUUID } from "node:crypto";
import { type Context, Deferred, Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { CONDUIT_APPROVAL_WAIT_MS } from "../contracts/page-constants.js";
import type { ProviderAdapterProjectContext } from "../domain/daemon/Services/provider-adapters.js";
import { PendingInteractionServiceTag } from "../domain/project-services/Services/pending-interaction-service.js";
import { getPermissionMode } from "../domain/project-services/Services/session-manager-permission-mode.js";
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
	/** Each session's Always allow answers, by tool: the [Run, permission mode key] they hold for, as JSON. */
	readonly always: Map<string, Map<string, string>>;
}

/** The user's answer, and whether it was Always allow. */
interface Answer {
	readonly answer: ConduitApproval;
	readonly always?: boolean;
}

const STOPPED: Answer = { answer: "stopped" };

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

/** Whether an Always allow answer covers this call: its Run, not stopped, under the same permission mode key. */
const covered = (
	asks: Asks,
	sessionId: string,
	toolName: string,
	runId: string | undefined,
	mode: string,
): boolean =>
	runId !== undefined &&
	!asks.stoppedRuns.has(runId) &&
	asks.always.get(sessionId)?.get(toolName) === JSON.stringify([runId, mode]);

/** Remembers Always allow for the rest of the Run; a call with no Run is not remembered. */
const remember = (
	asks: Asks,
	sessionId: string,
	toolName: string,
	runId: string | undefined,
	mode: string,
	decision: string,
) => {
	if (decision !== "always" || runId === undefined) return;
	asks.always.set(
		sessionId,
		(asks.always.get(sessionId) ?? new Map()).set(
			toolName,
			JSON.stringify([runId, mode]),
		),
	);
};

/** The decision history records for a settled answer. */
const recordedDecision = (settled: ConduitApproval, always?: boolean) =>
	settled !== "allowed" ? "reject" : always ? "always" : "once";

/** The session's permission mode and its latest change, so a change and back still ends Always allow. */
const permissionModeKey = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [changed] = yield* sql<{ readonly sequence: number | null }>`
			SELECT MAX(sequence) AS sequence FROM events
			WHERE session_id = ${sessionId} AND type = 'session.permission_mode_changed'`;
		return `${yield* getPermissionMode(sessionId)}:${changed?.sequence ?? 0}`;
	});

const ask = (
	asks: Asks,
	sessionId: string,
	toolName: string,
	input: Record<string, unknown>,
	runId: string | undefined,
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const mode = yield* permissionModeKey(sessionId);
		if (covered(asks, sessionId, toolName, runId, mode))
			return "allowed" satisfies ConduitApproval;
		const pending = yield* PendingInteractionServiceTag;
		const store = yield* EventStoreEffectTag;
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
		): Effect.Effect<Answer, unknown> =>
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
								({ decision }): Answer =>
									decision === "reject"
										? { answer: "declined" }
										: { answer: "allowed", always: decision === "always" },
							),
							Effect.orElseSucceed(() => STOPPED),
						),
						Deferred.await(entry.stopped).pipe(
							Effect.as(STOPPED),
							Effect.timeoutOrElse({
								duration: CONDUIT_APPROVAL_WAIT_MS,
								orElse: () => Effect.succeed<Answer>({ answer: "expired" }),
							}),
						),
					),
				),
			);
		// Whatever ended the wait, the prompt leaves the chat with its answer. The
		// stop is checked under the write, so one that lands while it waits still wins.
		const settle = ({ answer, always }: Answer) =>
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
							const decision = recordedDecision(settled, always);
							if (row?.status === "pending")
								yield* project(
									yield* store.appendBatch([
										canonicalEvent(
											"permission.resolved",
											sessionId,
											{
												id,
												providerProcessId: CONDUIT_APPROVAL_PROCESS_ID,
												decision,
											},
											event,
										),
									]),
								);
							remember(asks, sessionId, toolName, runId, mode, decision);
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
					? Effect.succeed(STOPPED)
					: answered(awaitResponse),
			(_, exit) =>
				settle(Exit.isSuccess(exit) ? exit.value : STOPPED).pipe(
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

/**
 * Fences the Runs and takes the waiting asks in one step, so an ask registering
 * in between cannot miss both. The whole session's cancel, once its asks have
 * settled, also forgets its Always allow answers.
 */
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
		).pipe(
			Effect.andThen(
				Effect.sync(() => {
					if (runIds === undefined) asks.always.delete(sessionId);
				}),
			),
		);
	});

export const makeConduitApprovals = (deps: {
	readonly projectOf: ProjectOf;
}): ConduitApprovals => {
	const asks: Asks = {
		waiting: new Set(),
		stoppedRuns: new Set(),
		always: new Map(),
	};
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
