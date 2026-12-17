// cjak5.6: a local launch is one commit. Session Launch chooses the id and composes the session's
// creation, its ready launch, the first message's admission and the draft's promotion.
// Failure modes: any of those commits without the others; a prewarmed session id is ignored, or
// lingers when the launch is refused; a draft already sent starts a second session; a retried
// send starts a second session; the first message loses the session's model pick; another
// composer on the draft is told of the promotion before the session exists; a launch reads as
// preparing once ready, or ready before; a launch recorded before session.created carried one
// stops projecting.

import { describe, it } from "@effect/vitest";
import { Effect, Layer, Option, Queue, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { LAUNCHED_SOURCE } from "../../../../src/lib/contracts/session-workspace.js";
import {
	DraftAlreadySent,
	DraftAttachmentMissing,
	type InputDraftEnvelope,
} from "../../../../src/lib/contracts/ws-rpc.js";
import { AccountDirectory } from "../../../../src/lib/domain/daemon/Services/account-directory.js";
import { DaemonEventBusLive } from "../../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import { Usage } from "../../../../src/lib/domain/daemon/Services/usage.js";
import { ContinuationTag } from "../../../../src/lib/domain/project-services/Services/continuation.js";
import { DraftPreWarmTag } from "../../../../src/lib/domain/project-services/Services/draft-prewarm.js";
import { InputDraftsTag } from "../../../../src/lib/domain/project-services/Services/input-drafts.js";
import { ProviderTurnServiceTag } from "../../../../src/lib/domain/project-services/Services/provider-turn-service.js";
import { SessionEventBusTag } from "../../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { SessionInboxLive } from "../../../../src/lib/domain/project-services/Services/session-inbox.js";
import {
	type LocalLaunchPlan,
	launch,
} from "../../../../src/lib/domain/project-services/Services/session-launch.js";
import { makeCommitAndSignal } from "../../../../src/lib/persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../../src/lib/persistence/effect/live.js";
import { ReadQueryEffectTag } from "../../../../src/lib/persistence/effect/read-query-effect.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../../src/lib/persistence/events.js";
import { DaemonTurnsOrOwn } from "../../../helpers/daemon-turns.js";
import { makeTestHandlerLayer } from "../../../helpers/mock-factories.js";

/** The prewarmed session id a take hands over, and what the launch asked of the prewarm. */
interface Prewarm {
	readonly reserved?: string;
	readonly taken: unknown[];
	readonly discarded: unknown[];
}

const prewarm = (reserved?: string): Prewarm => ({
	...(reserved === undefined ? {} : { reserved }),
	taken: [],
	discarded: [],
});

const layer = (warm: Prewarm = prewarm(), titles: unknown[] = []) =>
	SessionInboxLive.pipe(
		Layer.provide(DaemonTurnsOrOwn),
		Layer.provideMerge(
			Layer.mergeAll(
				makeTestHandlerLayer({
					persistenceLayer: makePersistenceEffectLayer(
						":memory:",
						"test-project",
					),
					sessionTitleService: {
						titleFromMessage: (input) =>
							Effect.sync(() => {
								titles.push(input);
							}),
					},
				}),
				DaemonEventBusLive,
				Layer.succeed(SessionEventBusTag, {
					publish: () => Effect.void,
					publishAdvance: () => Effect.void,
					subscribe: () => Effect.succeed(Stream.empty),
					subscribeAdvances: () => Effect.succeed(Stream.empty),
				}),
				Layer.succeed(Usage, {
					readings: Stream.empty,
					latest: () => Effect.succeed(undefined),
					refresh: (_options) => Effect.succeed([]),
					turnEnded: () => Effect.void,
					pickFailover: () => Effect.succeed(undefined),
				}),
				Layer.succeed(ContinuationTag, {
					requestContinuation: () => Effect.void,
					intakeLimit: () => Effect.succeed(false),
					dismissCutOff: () => Effect.void,
					cancelContinuation: () => Effect.void,
					sweepDueContinuations: () => Effect.void,
					queueLimitPolicy: () => Effect.void,
					applyLimitPolicy: () => Effect.void,
				}),
				Layer.succeed(ProviderTurnServiceTag, {
					holdUserTurnsForAccountSwitch: () => Effect.void,
					prepareTurnSession: () => Effect.succeed("opencode"),
					turnFences: () => ({ stopping: false, switching: false }),
					fenceLifts: Effect.succeed(Stream.never),
					beginStop: () => Effect.succeed(Effect.void),
					sendTurn: () => Effect.void,
				}),
				Layer.succeed(DraftPreWarmTag, {
					discardDraft: () => Effect.void,
					discardProject: () => Effect.void,
					discardSession: (sessionId, call) =>
						Effect.sync(() => warm.discarded.push({ sessionId, call })),
					warmDirectory: () => Effect.void,
					warm: () => Effect.void,
					take: (originId, draftId, launchKey) =>
						Effect.sync(() => {
							warm.taken.push({ originId, draftId, launchKey });
							return warm.reserved;
						}),
				}),
			),
		),
	);

const draftId = "launch-draft";

const plan = Effect.gen(function* () {
	const { accounts } = yield* (yield* AccountDirectory).snapshot;
	const account = accounts.find((candidate) => candidate.id === "claude");
	if (account === undefined) return yield* Effect.die("no claude account");
	return {
		kind: "local",
		originId: "client",
		title: "Launched",
		account,
		pick: {
			harness: "claude",
			model: { providerId: "claude", modelId: "claude-sonnet-4-7" },
			effort: "high",
			contextWindow: "",
		},
		permissionMode: "ask",
		draft: { id: draftId, text: "hello", launchKey: "launch-key" },
		firstMessage: { inputId: "first", text: "hello" },
	} satisfies LocalLaunchPlan;
});

/** A draft holding the first message, and a feed of what another composer on it is told. */
const draftFeed = Effect.gen(function* () {
	const drafts = yield* InputDraftsTag;
	yield* drafts.write({ draft: draftId }, "hello", undefined, "test-project");
	const feed = yield* Queue.unbounded<InputDraftEnvelope>();
	yield* Stream.runForEach(drafts.subscribe({ draft: draftId }), (envelope) =>
		Queue.offer(feed, envelope),
	).pipe(Effect.forkScoped);
	yield* Queue.take(feed);
	return feed;
});

const stored = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return {
		sessions:
			yield* sql`SELECT id, launch_kind, launch_started_at IS NOT NULL AS started, launch_ready_at = launch_started_at AS ready FROM sessions`,
		events:
			yield* sql`SELECT type, json_extract(data, '$.launch.kind') AS launch FROM events ORDER BY sequence`,
		inputs:
			yield* sql`SELECT input_id, state, json_extract(request, '$.model.modelID') AS model FROM pending_inputs`,
		drafts:
			yield* sql`SELECT draft_key, text, promoted_session_id FROM input_drafts ORDER BY kind`,
	};
});

describe("a local launch", () => {
	it.effect(
		"creates the session ready, admits its first message and promotes its draft in one commit",
		() =>
			Effect.gen(function* () {
				const feed = yield* draftFeed;
				const { sessionId } = yield* launch(yield* plan);
				expect(yield* Queue.take(feed)).toEqual({
					_tag: "promoted",
					sessionId,
					text: "hello",
				});
				expect(yield* stored).toEqual({
					sessions: [
						{ id: sessionId, launch_kind: "local", started: 1, ready: 1 },
					],
					events: [
						{ type: "session.created", launch: "local" },
						{ type: "session.model_changed", launch: null },
						{ type: "session.variant_changed", launch: null },
						{ type: "session.context_window_changed", launch: null },
						{ type: "session.launch_ready", launch: null },
						{ type: "input.admitted", launch: null },
					],
					// The first message carries the session's pick.
					inputs: [
						{ input_id: "first", state: "queued", model: "claude-sonnet-4-7" },
					],
					drafts: [
						{ draft_key: draftId, text: "", promoted_session_id: sessionId },
						// The send takes the promoted text, as a later send from the session would.
						{ draft_key: sessionId, text: "", promoted_session_id: null },
					],
				});
			}).pipe(Effect.provide(layer(), { local: true })),
	);

	it.effect("a failure anywhere in it leaves nothing behind", () =>
		Effect.gen(function* () {
			const feed = yield* draftFeed;
			const before = yield* stored;
			const launched = yield* plan;
			const refused = yield* launch({
				...launched,
				firstMessage: { ...launched.firstMessage, attachmentIds: ["gone"] },
			}).pipe(Effect.flip);
			expect(refused).toEqual(new DraftAttachmentMissing({ ids: ["gone"] }));
			expect(yield* stored).toEqual(before);
			expect(Option.isNone(yield* Queue.poll(feed))).toBe(true);
		}).pipe(Effect.provide(layer(), { local: true })),
	);

	it.effect("adopts the draft's prewarmed session id", () => {
		const warm = prewarm("ses_prewarmed");
		return Effect.gen(function* () {
			yield* draftFeed;
			expect(yield* launch(yield* plan)).toEqual({
				sessionId: "ses_prewarmed",
			});
			expect(warm.taken).toEqual([
				{ originId: "client", draftId, launchKey: "launch-key" },
			]);
			expect(warm.discarded).toEqual([]);
		}).pipe(Effect.provide(layer(warm), { local: true }));
	});

	it.effect(
		"of a draft already sent is refused with no row, and its prewarmed session ends",
		() => {
			const warm = prewarm();
			return Effect.gen(function* () {
				yield* draftFeed;
				const launched = yield* plan;
				yield* launch(launched);
				const before = yield* stored;
				Object.assign(warm, { reserved: "ses_second" });
				const refused = yield* launch({
					...launched,
					firstMessage: { inputId: "second", text: "hello" },
				}).pipe(Effect.flip);
				expect(refused).toEqual(new DraftAlreadySent({ draftId }));
				expect(yield* stored).toEqual(before);
				expect(warm.discarded).toEqual([
					{ sessionId: "ses_second", call: undefined },
				]);
			}).pipe(Effect.provide(layer(warm), { local: true }));
		},
	);

	it.effect("of a draft another send has claimed is refused with no row", () =>
		Effect.gen(function* () {
			yield* draftFeed;
			// A scratch or existing-worktree launch holds the draft while it prepares.
			expect(
				yield* (yield* InputDraftsTag).claim(draftId, "test-project"),
			).toBe(true);
			const before = yield* stored;
			const refused = yield* launch(yield* plan).pipe(Effect.flip);
			expect(refused).toEqual(new DraftAlreadySent({ draftId }));
			expect(yield* stored).toEqual(before);
		}).pipe(Effect.provide(layer(), { local: true })),
	);

	it.effect(
		"asks for a title from its first message only while the title is a placeholder",
		() => {
			const titles: unknown[] = [];
			return Effect.gen(function* () {
				yield* draftFeed;
				const { title: _, ...untitled } = yield* plan;
				const { sessionId } = yield* launch(untitled);
				expect(titles).toEqual([{ sessionId, message: "hello" }]);
				yield* (yield* InputDraftsTag).write(
					{ draft: "titled" },
					"hi",
					undefined,
					"test-project",
				);
				yield* launch({
					...(yield* plan),
					draft: { id: "titled", text: "hi" },
					firstMessage: { inputId: "titled-first", text: "hi" },
				});
				expect(titles).toHaveLength(1);
			}).pipe(Effect.provide(layer(prewarm(), titles), { local: true }));
		},
	);

	it.effect("sent twice with one input id starts one session", () =>
		Effect.gen(function* () {
			yield* draftFeed;
			const launched = yield* plan;
			const first = yield* launch(launched);
			const before = yield* stored;
			expect(yield* launch(launched)).toEqual(first);
			expect(yield* stored).toEqual(before);
		}).pipe(Effect.provide(layer(), { local: true })),
	);
});

describe("a launch's projection", () => {
	const created = (
		sessionId: string,
		launch?: { kind: "new-worktree"; startedAt: number },
		source?: string,
	) =>
		canonicalEvent(
			"session.created",
			sessionId,
			{
				sessionId,
				title: sessionId,
				provider: "claude",
				...(launch && { launch }),
			},
			{ createdAt: 100, ...(source && { metadata: { source } }) },
		);

	it.effect(
		"is preparing exactly while started and not ready, and older launches still project",
		() =>
			Effect.gen(function* () {
				const eventStore = yield* EventStoreEffectTag;
				const commit = yield* makeCommitAndSignal;
				const read = yield* ReadQueryEffectTag;
				const append = (events: readonly CanonicalEvent[]) =>
					commit.write((project) =>
						eventStore.appendBatch(events).pipe(Effect.flatMap(project)),
					);
				const launches = read
					.listSessionInfos({ projectIds: ["test-project"] })
					.pipe(
						Effect.map((rows) =>
							Object.fromEntries(rows.map((row) => [row.id, row.launch])),
						),
					);
				yield* append([
					created("worktree", { kind: "new-worktree", startedAt: 5 }),
					created("legacy", undefined, LAUNCHED_SOURCE),
					created("imported"),
				]);
				expect(yield* launches).toEqual({
					worktree: { kind: "new-worktree", phase: "preparing", startedAt: 5 },
					legacy: {
						kind: "local",
						phase: "ready",
						startedAt: 100,
						readyAt: 100,
					},
					imported: undefined,
				});
				yield* append([
					canonicalEvent("session.launch_ready", "worktree", {
						sessionId: "worktree",
						readyAt: 9,
					}),
				]);
				expect((yield* launches)["worktree"]).toEqual({
					kind: "new-worktree",
					phase: "ready",
					startedAt: 5,
					readyAt: 9,
				});
			}).pipe(Effect.provide(layer(), { local: true })),
	);
});
