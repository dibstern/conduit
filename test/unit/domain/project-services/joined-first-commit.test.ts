// cjak5.1: a session's creation, its first input's admission and its draft's
// promotion compose into one commit through the join option.
// Failure modes: the admission or the promotion commits on its own; a failure
// later in the commit leaves the session, the input or the promotion behind;
// the promotion is announced before the commit lands; a write that opens its
// own commit inside the caller's no longer dies; a first input on a limited
// account waits without asking for its reset, or asks inside the commit.

import { describe, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Option, Queue, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import type { UsageReading } from "../../../../src/lib/contracts/limit-recovery.js";
import type { InputDraftEnvelope } from "../../../../src/lib/contracts/ws-rpc.js";
import { Usage } from "../../../../src/lib/domain/daemon/Services/usage.js";
import { ContinuationTag } from "../../../../src/lib/domain/project-services/Services/continuation.js";
import { InputDraftsTag } from "../../../../src/lib/domain/project-services/Services/input-drafts.js";
import { ProviderTurnServiceTag } from "../../../../src/lib/domain/project-services/Services/provider-turn-service.js";
import { applySessionCommand } from "../../../../src/lib/domain/project-services/Services/session-command.js";
import { SessionEventBusTag } from "../../../../src/lib/domain/project-services/Services/session-event-bus.js";
import {
	SessionInboxLive,
	SessionInboxTag,
} from "../../../../src/lib/domain/project-services/Services/session-inbox.js";
import {
	type CommitAndSignalProject,
	makeCommitAndSignal,
	NestedCommitAndSignal,
} from "../../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../../src/lib/persistence/effect/live.js";
import { DaemonTurnsOrOwn } from "../../../helpers/daemon-turns.js";
import { makeTestHandlerLayer } from "../../../helpers/mock-factories.js";
import { usageReading } from "../../../helpers/usage.js";

/** The account's latest reading, and where requested continuations land. */
interface Fixture {
	readonly reading?: UsageReading;
	readonly continued?: unknown[];
}

const deps = ({ reading, continued }: Fixture) =>
	Layer.mergeAll(
		makeTestHandlerLayer({
			persistenceLayer: makePersistenceEffectLayer(":memory:", "test-project"),
		}),
		Layer.succeed(SessionEventBusTag, {
			publish: () => Effect.void,
			publishAdvance: () => Effect.void,
			subscribe: () => Effect.succeed(Stream.empty),
			subscribeAdvances: () => Effect.succeed(Stream.empty),
		}),
		Layer.succeed(Usage, {
			readings: Stream.empty,
			latest: () => Effect.succeed(reading),
			refresh: (_options) => Effect.succeed([]),
			turnEnded: () => Effect.void,
			pickFailover: () => Effect.succeed(undefined),
		}),
		Layer.succeed(ContinuationTag, {
			requestContinuation: (sessionId, request) =>
				Effect.sync(() => continued?.push({ sessionId, ...request })),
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
	);

const layer = (fixture: Fixture = {}) =>
	SessionInboxLive.pipe(
		Layer.provide(DaemonTurnsOrOwn),
		Layer.provideMerge(deps(fixture)),
	);

const draft = { draft: "launch-draft" };
const input = {
	clientId: "client",
	sessionId: "launched",
	inputId: "first",
	delivery: "queue",
	request: { text: "hello" },
} as const;

/** A claimed draft holding the first message, and a feed of what its composer is told. */
const claimedDraft = Effect.gen(function* () {
	const drafts = yield* InputDraftsTag;
	yield* drafts.write(draft, "hello", undefined, "test-project");
	expect(yield* drafts.claim(draft.draft, "test-project")).toBe(true);
	const feed = yield* Queue.unbounded<InputDraftEnvelope>();
	yield* Stream.runForEach(drafts.subscribe(draft), (envelope) =>
		Queue.offer(feed, envelope),
	).pipe(Effect.forkScoped);
	yield* Queue.take(feed);
	return feed;
});

/** session.created, then the inbox's admission and the draft's promotion, in the caller's commit. */
const firstCommit =
	(provider = "opencode") =>
	(project: CommitAndSignalProject) =>
		Effect.gen(function* () {
			yield* applySessionCommand(
				{
					type: "session.created",
					data: {
						sessionId: input.sessionId,
						title: "Launched",
						provider,
					},
				},
				{ project, upstreamAdapter: null },
			);
			const admitted = yield* (yield* SessionInboxTag).admit(input, {
				project,
			});
			const promoted = yield* (yield* InputDraftsTag).promote(
				draft,
				input.sessionId,
				"hello",
				{ project, claimed: true },
			);
			return Effect.andThen(admitted, promoted);
		});

const stored = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return {
		sessions: yield* sql`SELECT id FROM sessions`,
		events: yield* sql`SELECT type FROM events ORDER BY sequence`,
		inputs: yield* sql`SELECT input_id, state FROM pending_inputs`,
		drafts:
			yield* sql`SELECT draft_key, text, promoted_session_id IS NOT NULL AS claimed FROM input_drafts ORDER BY draft_key`,
	};
});

describe("a session's first commit", () => {
	it.effect(
		"creates the session, admits its first input and promotes its draft in one commit",
		() =>
			Effect.gen(function* () {
				const feed = yield* claimedDraft;
				const commit = yield* makeCommitAndSignal;
				const publish = yield* commit.write(firstCommit());
				expect(Option.isNone(yield* Queue.poll(feed))).toBe(true);
				yield* publish;
				expect(yield* Queue.take(feed)).toEqual({
					_tag: "promoted",
					sessionId: input.sessionId,
					text: "hello",
				});
				expect(yield* stored).toEqual({
					sessions: [{ id: input.sessionId }],
					// The handoff waits for the drain once the commit lands.
					events: [{ type: "session.created" }, { type: "input.admitted" }],
					inputs: [{ input_id: input.inputId, state: "queued" }],
					drafts: [
						{ draft_key: draft.draft, text: "", claimed: 1 },
						{ draft_key: input.sessionId, text: "hello", claimed: 0 },
					],
				});
			}).pipe(Effect.provide(layer(), { local: true })),
	);

	it.effect("a failure later in that commit leaves none of it", () =>
		Effect.gen(function* () {
			const feed = yield* claimedDraft;
			const before = yield* stored;
			const commit = yield* makeCommitAndSignal;
			const exit = yield* commit
				.write((project) =>
					Effect.andThen(firstCommit()(project), Effect.fail("launch failed")),
				)
				.pipe(Effect.exit);
			expect(exit).toEqual(Exit.fail("launch failed"));
			expect(yield* stored).toEqual(before);
			expect(Option.isNone(yield* Queue.poll(feed))).toBe(true);
		}).pipe(Effect.provide(layer(), { local: true })),
	);

	it.effect("the inbox's own commit still dies inside a caller's", () =>
		Effect.gen(function* () {
			yield* claimedDraft;
			const before = yield* stored;
			const inbox = yield* SessionInboxTag;
			const commit = yield* makeCommitAndSignal;
			const exit = yield* commit
				.write((project) =>
					Effect.andThen(
						firstCommit()(project),
						inbox.cancel({
							clientId: input.clientId,
							sessionId: input.sessionId,
							inputId: input.inputId,
							restoreTo: draft,
						}),
					),
				)
				.pipe(Effect.exit);
			expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(
				NestedCommitAndSignal,
			);
			expect(yield* stored).toEqual(before);
		}).pipe(Effect.provide(layer(), { local: true })),
	);
	it.effect(
		"a first input on a limited account asks for its reset once the commit lands",
		() => {
			const continued: unknown[] = [];
			const reading = usageReading("claude", {
				status: "limited",
				windows: [
					{
						kind: "seven_day",
						utilization: 100,
						resetsAt: new Date(3_600_000).toISOString(),
					},
				],
			});
			return Effect.gen(function* () {
				yield* claimedDraft;
				const commit = yield* makeCommitAndSignal;
				const after = yield* commit.write(firstCommit("claude"));
				expect(continued).toEqual([]);
				yield* after;
				expect(continued).toEqual([
					{
						sessionId: input.sessionId,
						instanceId: "claude",
						expectedInstanceId: "claude",
						reason: "reset",
						at: 3_600,
						onlyIfUnscheduled: true,
					},
				]);
				expect((yield* stored).inputs).toEqual([
					{ input_id: input.inputId, state: "queued" },
				]);
			}).pipe(Effect.provide(layer({ reading, continued }), { local: true }));
		},
	);
});
