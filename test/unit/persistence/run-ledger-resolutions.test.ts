// An interaction the Run Ledger resolves (CONTRACT.md 3.10) reaches the event log end to end over
// real SQLite: main's write folds each event through the arm and the daemon's ledger scheduler
// appends what the ledger decided. How it could fail:
// 1. an OpenCode permission pending at a Stop commit keeps its card pending (OpenCode's abort
//    carries no interaction, so no provider event resolves it);
// 2. an OpenCode question pending at session end keeps its card pending;
// 3. a prompt the user already answered gets a second resolution;
// 4. a Claude prompt, whose runner records its own resolution when the Stop cancels its ask, gets
//    a second one from the ledger;
// 5. the appended resolution is re-sent to the provider as an answer;
// 6. a restart between the deciding fold and the append leaves the card pending.
// Each run writes the resolved events to test-results/5dwwx-49-ledger-resolutions.json.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, expect } from "vitest";
import type { CanonicalEvent } from "../../../src/lib/contracts/stored-event.js";
import { makeRunLedgerSchedulerLive } from "../../../src/lib/domain/persistence/Services/run-ledger-scheduler.js";
import {
	type CommitAndSignal,
	makeCommitAndSignal,
} from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { backfillLegacyControlAnswers } from "../../../src/lib/provider/legacy-control-outbox.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";

const artifact: Record<string, unknown> = {};

afterAll(() => {
	mkdirSync("test-results", { recursive: true });
	writeFileSync(
		"test-results/5dwwx-49-ledger-resolutions.json",
		`${JSON.stringify(artifact, null, 2)}\n`,
	);
});

/** One store over the file, with the daemon's scheduler running unless `down` (a restart's unit). */
const open = <A, E>(
	file: string,
	body: (
		commit: CommitAndSignal,
	) => Effect.Effect<A, E, PersistenceEffectContext>,
	down = false,
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			if (!down)
				yield* Layer.build(
					makeRunLedgerSchedulerLive(Effect.succeed(["test-project"])).pipe(
						Layer.provide(
							Layer.effect(
								UnboundEventStoreEffectTag,
								makeUnboundEventStoreEffect,
							),
						),
					),
				);
			return yield* body(commit);
		}),
	).pipe(Effect.provide(makePersistenceEffectLayer(file, "test-project")));

const inTempDir = <A, E, R>(body: (file: string) => Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-resolutions-"))),
		(dir) => body(join(dir, "events.db")),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

/** A session whose process reported `label`, with a Run working on it unless `idle`. */
const session = (
	sessionId: string,
	provider: "opencode" | "claude",
	idle = false,
): CanonicalEvent[] => {
	const at = { provider, createdAt: 100 };
	const runId = `run-${sessionId}`;
	const inputId = `in-${sessionId}`;
	return [
		makeSessionCreatedEvent(sessionId, { provider, createdAt: 100 }),
		canonicalEvent(
			"evidence.process_started",
			sessionId,
			{
				runnerId: `rn-${sessionId}`,
				label: `rn-${sessionId}:1`,
				reattached: false,
			},
			at,
		),
		...(idle
			? []
			: [
					canonicalEvent(
						"input.admitted",
						sessionId,
						{
							sessionId,
							inputId,
							delivery: "queue",
							request: { text: "hi", images: [] },
						},
						at,
					),
					canonicalEvent("input.sent", sessionId, { sessionId, inputId }, at),
					canonicalEvent(
						"run.requested",
						sessionId,
						{ runId, inputId },
						{ ...at, metadata: { runId } },
					),
					canonicalEvent(
						"run.started",
						sessionId,
						{ inputId, requestedRunId: runId },
						{ ...at, metadata: { runId } },
					),
				]),
	];
};

const permission = (sessionId: string, id: string, runner = false) =>
	canonicalEvent(
		"permission.asked",
		sessionId,
		{
			id,
			sessionId,
			toolName: "bash",
			input: { command: "ls" },
			...(runner ? { providerProcessId: `rn-${sessionId}` } : {}),
		},
		{ createdAt: 200 },
	);

const stop = (sessionId: string) =>
	canonicalEvent(
		"interrupt.requested",
		sessionId,
		{ providerProcessId: `rn-${sessionId}`, stop: null },
		{ createdAt: 300, metadata: { commandId: `stop-${sessionId}` } },
	);

/** The prompts' cards and every resolution the log holds, in order. */
const observed = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return {
		cards: yield* sql<{
			id: string;
			status: string;
		}>`SELECT id, status FROM pending_approvals ORDER BY id`,
		resolutions: yield* sql<{
			id: string;
			type: string;
			data: string;
			source: string | null;
		}>`SELECT json_extract(data, '$.id') AS id, type, data,
				json_extract(metadata, '$.source') AS source
			FROM events WHERE type IN ('permission.resolved', 'question.resolved')
			ORDER BY sequence`,
		answersSent: yield* sql<{
			command_id: string;
		}>`SELECT command_id FROM provider_command_outbox
			WHERE effect_type IN ('resolve_permission', 'resolve_question')`,
	};
});

/** Waits for the scheduler's write: it runs on its own fiber after the commit that woke it. */
const settled = (ids: readonly string[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		for (let turn = 0; turn < 200; turn++) {
			const open = yield* sql<{ id: string }>`SELECT id FROM pending_approvals
				WHERE status = 'pending' AND id IN ${sql.in(ids)}`;
			if (open.length === 0) return;
			yield* Effect.yieldNow;
		}
	});

describe("ledger-decided interaction resolutions (CONTRACT.md 3.10)", () => {
	it.effect(
		"resolves OpenCode's at a Stop commit and at session end, once, and leaves Claude's to its runner",
		() =>
			inTempDir((file) =>
				open(file, (commit) =>
					Effect.gen(function* () {
						yield* commit([
							...session("oc-stop", "opencode"),
							permission("oc-stop", "perm-stop", true),
							// 3: answered before the Stop, by the user.
							permission("oc-stop", "perm-answered"),
							canonicalEvent(
								"permission.resolved",
								"oc-stop",
								{ id: "perm-answered", decision: "once" },
								{ createdAt: 250 },
							),
							...session("oc-end", "opencode", true),
							canonicalEvent(
								"question.asked",
								"oc-end",
								{
									id: "q-end",
									sessionId: "oc-end",
									questions: [
										{
											question: "Which?",
											header: "Pick",
											options: [{ label: "a", description: "" }],
											multiSelect: false,
										},
									],
								},
								{ createdAt: 200 },
							),
							...session("cl-stop", "claude"),
							// The runner's turn is its label's work, so the Stop resolves its prompt.
							canonicalEvent(
								"evidence.turn_started",
								"cl-stop",
								{ label: "rn-cl-stop:1" },
								{ provider: "claude", createdAt: 100 },
							),
							permission("cl-stop", "perm-claude", true),
						]);
						yield* commit([stop("oc-stop"), stop("cl-stop")]);
						yield* settled(["perm-stop"]);
						const atStop = yield* observed;
						yield* commit([
							canonicalEvent(
								"session.end_requested",
								"oc-end",
								{ providerProcessId: "rn-oc-end", stop: null },
								{ createdAt: 400, metadata: { commandId: "end-oc-end" } },
							),
						]);
						const beforeEnd = yield* observed;
						yield* commit([
							canonicalEvent(
								"evidence.effect_outcome",
								"oc-end",
								{
									commandId: "end-oc-end",
									transmission: 1,
									outcome: { tag: "succeeded" },
								},
								{ createdAt: 500 },
							),
						]);
						yield* settled(["q-end"]);
						// 5: main's backfill of committed answers finds none to send.
						yield* backfillLegacyControlAnswers({
							sql: yield* SqlClient.SqlClient,
							projectId: "test-project",
							write: commit.write,
						});
						return { atStop, beforeEnd, atEnd: yield* observed };
					}),
				),
			).pipe(
				Effect.tap((result) =>
					Effect.sync(() => {
						artifact["stopAndEnd"] = result;
						const status = (cards: typeof result.atStop.cards) =>
							Object.fromEntries(cards.map((card) => [card.id, card.status]));
						// 1, 4: OpenCode's resolves at the Stop; Claude's waits for its runner.
						expect(status(result.atStop.cards)).toEqual({
							"perm-answered": "resolved",
							"perm-claude": "pending",
							"perm-stop": "resolved",
							"q-end": "pending",
						});
						// 2: the end request alone resolves nothing; its success does.
						expect(status(result.beforeEnd.cards)["q-end"]).toBe("pending");
						expect(status(result.atEnd.cards)["q-end"]).toBe("resolved");
						// 3: one resolution each, the ledger's rejecting with no answers.
						expect(
							result.atEnd.resolutions.map(({ id, data, source }) => ({
								id,
								data: JSON.parse(data),
								source,
							})),
						).toEqual([
							{
								id: "perm-answered",
								data: { id: "perm-answered", decision: "once" },
								source: null,
							},
							{
								id: "perm-stop",
								data: { id: "perm-stop", decision: "reject" },
								source: "run-ledger",
							},
							{
								id: "q-end",
								data: { id: "q-end", answers: {} },
								source: "run-ledger",
							},
						]);
						// 5
						expect(result.atEnd.answersSent).toEqual([]);
					}),
				),
			),
	);

	it.effect(
		"appends a resolution the ledger decided while its scheduler was down when it starts",
		() =>
			inTempDir((file) =>
				Effect.gen(function* () {
					yield* open(
						file,
						(commit) =>
							commit([
								...session("oc-down", "opencode"),
								permission("oc-down", "perm-down"),
								stop("oc-down"),
							]),
						true,
					);
					return yield* open(file, () =>
						Effect.gen(function* () {
							yield* settled(["perm-down"]);
							return yield* observed;
						}),
					);
				}),
			).pipe(
				Effect.tap((result) =>
					Effect.sync(() => {
						artifact["restart"] = result;
						// 6
						expect(result.cards).toEqual([
							{ id: "perm-down", status: "resolved" },
						]);
						expect(result.resolutions.map(({ source }) => source)).toEqual([
							"run-ledger",
						]);
					}),
				),
			),
	);
});
