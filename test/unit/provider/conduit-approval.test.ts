// A conduit tool that needs approval, answered by the daemon against a real store.
//
// How it could fail:
// - a mode that should ask runs the tool, or one that never asks waits on a prompt
// - an unknown mode, a closed project or a missing approvals service lets it run
// - an approval runs the tool after its Run was stopped, or after the durable
//   prompt was already resolved as a rejection
// - a stop leaves the prompt pending in the read model, or a rejection runs the tool
// - an ask that arrives after its Run's stop raises a prompt nobody will answer

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Effect, Fiber, Layer, Queue, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { expect, it, vi } from "vitest";
import type { ReadModelAdvance } from "../../../src/lib/contracts/read-model-advance.js";
import type { ProviderAdapterProjectContext } from "../../../src/lib/domain/daemon/Services/provider-adapters.js";
import {
	PendingInteractionServiceLive,
	PendingInteractionServiceTag,
} from "../../../src/lib/domain/project-services/Services/pending-interaction-service.js";
import {
	type SessionEventBus,
	SessionEventBusTag,
} from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import {
	makeOverridesStateLive,
	type OverridesStateTag,
} from "../../../src/lib/domain/project-services/Services/session-overrides-state.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { createAllEffectProjectors } from "../../../src/lib/persistence/effect/projectors-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { makeConduitApprovals } from "../../../src/lib/provider/conduit-approvals.js";
import {
	answerConduitTool,
	type ConduitApprovals,
	type ConduitToolServices,
	cancelConduitToolCalls,
	TEST_APPROVAL_TOOL_NAME,
} from "../../../src/lib/provider/conduit-tools.js";
import type { PermissionDecision } from "../../../src/lib/provider/types.js";
import type { SessionPermissionMode } from "../../../src/lib/shared-types.js";
import { seedPermissionMode } from "../../helpers/persistence-factories.js";

vi.hoisted(() => {
	process.env["CONDUIT_TEST_APPROVAL_TOOL"] = "1";
});

const SESSION = "session-1";
const RUN = "run-1";
const call = {
	toolName: TEST_APPROVAL_TOOL_NAME,
	arguments: { note: "hi" },
	runId: RUN,
};
const ran = {
	ok: true,
	content: [{ type: "text", text: JSON.stringify({ ran: { note: "hi" } }) }],
};
const refused = (error: string) => ({ ok: false, error });
const STOPPED = "The Run was stopped, so the note was not echoed.";
const UNAVAILABLE = `Conduit could not ask the user to approve ${TEST_APPROVAL_TOOL_NAME}, so it did not run.`;

type Store =
	| PersistenceEffectContext
	| PendingInteractionServiceTag
	| OverridesStateTag
	| SessionEventBusTag;

interface Harness {
	readonly approvals: ConduitApprovals;
	readonly answer: (
		services?: ConduitToolServices,
	) => ReturnType<typeof answerConduitTool>;
	/** Resolves once conduit has raised its prompt, with the prompt's id. */
	readonly asked: Effect.Effect<string, unknown, SqlClient.SqlClient>;
	readonly rows: Effect.Effect<
		ReadonlyArray<{
			readonly status: string;
			readonly decision: string | null;
		}>,
		unknown,
		SqlClient.SqlClient
	>;
}

const withStore = async (
	body: (harness: Harness) => Effect.Effect<void, unknown, Store>,
): Promise<void> => {
	const dir = mkdtempSync(join(tmpdir(), "conduit-approval-"));
	const advances = Effect.runSync(Queue.unbounded<ReadModelAdvance>());
	const bus = Layer.succeed(SessionEventBusTag)({
		publish: () => Effect.void,
		publishAdvance: (advance) =>
			Queue.offer(advances, advance).pipe(Effect.asVoid),
		subscribe: () => Effect.succeed(Stream.empty),
		subscribeAdvances: () => Effect.succeed(Stream.empty),
	} satisfies SessionEventBus);
	const persistence = makePersistenceEffectLayer(
		join(dir, "events.db"),
		"test-project",
		createAllEffectProjectors(),
		bus,
	);
	const layer = Layer.mergeAll(
		persistence,
		bus,
		PendingInteractionServiceLive,
		makeOverridesStateLive(),
	);
	const pendingIds = Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return yield* sql<{
			readonly id: string;
		}>`SELECT id FROM pending_approvals WHERE session_id = ${SESSION} AND status = 'pending'`;
	});
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				yield* commit([
					canonicalEvent("session.created", SESSION, {
						sessionId: SESSION,
						title: SESSION,
						provider: "claude",
					}),
				]);
				yield* Queue.clear(advances);
				// The approvals read only the services this store provides.
				const context =
					(yield* Effect.context<Store>()) as unknown as Context.Context<ProviderAdapterProjectContext>;
				const approvals = makeConduitApprovals({
					projectOf: () => Effect.succeed({ context }),
				});
				yield* body({
					approvals,
					answer: (services = { approvals }) =>
						answerConduitTool(services, SESSION, call),
					// An earlier prompt's resolution also advances the store.
					asked: Queue.take(advances).pipe(
						Effect.andThen(pendingIds),
						Effect.repeat({ until: (rows) => rows.length > 0 }),
						Effect.map((rows) => rows[0]?.id ?? "none"),
					),
					rows: Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						return yield* sql<{
							readonly status: string;
							readonly decision: string | null;
						}>`SELECT status, decision FROM pending_approvals WHERE session_id = ${SESSION}`;
					}),
				});
			}).pipe(Effect.provide(layer, { local: true }), Effect.orDie),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

/** Starts the call, answers its prompt once raised, and returns the call's reply. */
const answered = (
	harness: Harness,
	respond: (id: string) => Effect.Effect<unknown, unknown, Store>,
) =>
	Effect.gen(function* () {
		const reply = yield* harness.answer().pipe(Effect.forkChild);
		yield* respond(yield* harness.asked);
		return yield* Fiber.join(reply);
	});

const browserAnswer = (decision: PermissionDecision) => (id: string) =>
	Effect.gen(function* () {
		const pending = yield* PendingInteractionServiceTag;
		return yield* pending.resolvePermissionRequest(id, { decision });
	});

it("runs the tool once the user allows it, and records the answer", async () => {
	await withStore((harness) =>
		Effect.gen(function* () {
			expect(yield* answered(harness, browserAnswer("once"))).toEqual(ran);
			expect(yield* harness.rows).toEqual([
				{ status: "resolved", decision: "once" },
			]);
		}),
	);
});

it("refuses the tool when the user declines it", async () => {
	await withStore((harness) =>
		Effect.gen(function* () {
			expect(yield* answered(harness, browserAnswer("reject"))).toEqual(
				refused(
					`The user declined ${TEST_APPROVAL_TOOL_NAME}, so it did not run.`,
				),
			);
			expect(yield* harness.rows).toEqual([
				{ status: "resolved", decision: "reject" },
			]);
		}),
	);
});

it("refuses an approval that arrives after the prompt was already rejected", async () => {
	await withStore((harness) =>
		Effect.gen(function* () {
			const reply = yield* answered(harness, (id) =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					yield* sql`UPDATE pending_approvals SET status = 'resolved', decision = 'reject' WHERE id = ${id}`;
					yield* browserAnswer("once")(id);
				}),
			);
			expect(reply).toEqual(
				refused(
					`The user declined ${TEST_APPROVAL_TOOL_NAME}, so it did not run.`,
				),
			);
		}),
	);
});

for (const stop of [
	{ name: "its Run", runIds: [RUN] },
	{ name: "its session", runIds: undefined },
] as const) {
	it(`a stop of ${stop.name} ends the wait and clears the prompt`, async () => {
		await withStore((harness) =>
			Effect.gen(function* () {
				yield* seedPermissionMode(SESSION, "plan");
				expect(
					yield* answered(harness, () =>
						cancelConduitToolCalls({ approvals: harness.approvals })(
							SESSION,
							stop.runIds,
						),
					),
				).toEqual(refused(STOPPED));
				expect(yield* harness.rows).toEqual([
					{ status: "resolved", decision: "reject" },
				]);
			}),
		);
	});
}

it("skips the prompt for the rest of the Run after Always allow, until its session's cancel", async () => {
	await withStore((harness) =>
		Effect.gen(function* () {
			expect(yield* answered(harness, browserAnswer("always"))).toEqual(ran);
			expect(yield* harness.answer()).toEqual(ran);
			yield* harness.approvals.cancel(SESSION);
			expect(yield* answered(harness, browserAnswer("once"))).toEqual(ran);
			expect(yield* harness.rows).toEqual([
				{ status: "resolved", decision: "always" },
				{ status: "resolved", decision: "once" },
			]);
		}),
	);
});

it("refuses without a prompt when the call arrives after its Run stopped", async () => {
	await withStore((harness) =>
		Effect.gen(function* () {
			yield* harness.approvals.cancel(SESSION, [RUN]);
			expect(yield* harness.answer()).toEqual(refused(STOPPED));
			expect(yield* harness.rows).toEqual([]);
		}),
	);
});

it("runs or refuses without asking in the modes that never ask", async () => {
	await withStore((harness) =>
		Effect.gen(function* () {
			const replies: Partial<Record<SessionPermissionMode, unknown>> = {};
			for (const mode of ["acceptEdits", "auto", "full", "dontAsk"] as const) {
				yield* seedPermissionMode(SESSION, mode);
				replies[mode] = yield* harness.answer();
			}
			expect(replies).toEqual({
				acceptEdits: ran,
				auto: ran,
				full: ran,
				dontAsk: refused(
					`${TEST_APPROVAL_TOOL_NAME} needs the user's approval, and this session's permission mode never asks, so it did not run.`,
				),
			});
			expect(yield* harness.rows).toEqual([]);
		}),
	);
});

it("refuses when it cannot learn the mode or ask", async () => {
	await withStore((harness) =>
		Effect.gen(function* () {
			const closed = makeConduitApprovals({
				projectOf: () => Effect.succeed(undefined),
			});
			const unknownMode = {
				...harness.approvals,
				mode: () =>
					Effect.succeed("someday" as unknown as SessionPermissionMode),
			};
			const cannotAsk = {
				mode: () => Effect.succeed<SessionPermissionMode>("ask"),
				ask: closed.ask,
			};
			expect([
				yield* harness.answer({}),
				yield* harness.answer({ approvals: closed }),
				yield* harness.answer({ approvals: unknownMode }),
				yield* harness.answer({ approvals: cannotAsk }),
			]).toEqual(Array(4).fill(refused(UNAVAILABLE)));
		}),
	);
});
