// Failure modes: an ask answered within the grace window is announced; a
// pending ask is announced twice; a permission's tool name is lost or a
// question gains one; the push goes out without the session's project, or not
// at all; no push sender stops the in-app alert.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer, Option, PubSub } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import type { Alert } from "../../../src/lib/contracts/ws-rpc.js";
import { AskAlertsLive } from "../../../src/lib/domain/daemon/Layers/ask-alerts-layer.js";
import { makeProjectRegistryLive } from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	AlertsLive,
	AlertsTag,
} from "../../../src/lib/domain/project-services/Services/alerts.js";
import { SessionEventBusLive } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { PushManagerTag } from "../../../src/lib/domain/server/Services/push-service.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	makePersistenceEffectLayer,
	PersistenceStore,
	type PersistenceStoreContext,
} from "../../../src/lib/persistence/effect/live.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../src/lib/persistence/events.js";
import type { PushNotificationSender } from "../../../src/lib/server/push.js";

let clock = 0;
const at = () => ({ provider: "claude", createdAt: ++clock });

const sessionCreated = (sessionId: string) =>
	canonicalEvent(
		"session.created",
		sessionId,
		{ sessionId, title: sessionId, provider: "claude" },
		at(),
	);
const permissionAsked = (sessionId: string, id: string) =>
	canonicalEvent(
		"permission.asked",
		sessionId,
		{
			id,
			sessionId,
			toolName: "Bash",
			input: { command: "ls" },
			toolUseId: `toolu_${id}`,
			always: [],
		},
		at(),
	);
const permissionResolved = (sessionId: string, id: string) =>
	canonicalEvent(
		"permission.resolved",
		sessionId,
		{ id, decision: "once" },
		at(),
	);
const questionAsked = (sessionId: string, id: string) =>
	canonicalEvent(
		"question.asked",
		sessionId,
		{
			id,
			sessionId,
			questions: [
				{
					question: "Which database?",
					header: "Database",
					options: [{ label: "Postgres", description: "Relational" }],
				},
			],
			toolUseId: id,
		},
		at(),
	);

const commit = (events: readonly CanonicalEvent[]) =>
	Effect.flatMap(makeCommitAndSignal, (commitAndSignal) =>
		commitAndSignal(events),
	);

type Payload = Parameters<PushNotificationSender["sendToAll"]>[0];

const askAlerts = (sender: Option.Option<PushNotificationSender>) => {
	const dir = mkdtempSync(join(tmpdir(), "conduit-ask-alerts-"));
	const base = Layer.mergeAll(
		makePersistenceEffectLayer(
			join(dir, "events.db"),
			"project-a",
			undefined,
			SessionEventBusLive,
		),
		SessionEventBusLive,
		AlertsLive,
		makeProjectRegistryLive([
			{ slug: "project-a", title: "A", folders: [dir] },
		]),
		Layer.succeed(PushManagerTag)({
			subscribe: () => Effect.void,
			unsubscribe: () => Effect.void,
			broadcast: () => Effect.void,
			getPublicKey: Effect.succeed(undefined),
			addSubscription: () => Effect.void,
			removeSubscription: () => Effect.void,
			sendToAll: () => Effect.void,
			getLegacyManager: Effect.succeed(sender),
		}),
		Layer.effectDiscard(
			Effect.addFinalizer(() =>
				Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			),
		),
	);
	const store = Layer.effect(
		PersistenceStore,
		Effect.context<PersistenceStoreContext>(),
	);
	return AskAlertsLive.pipe(Layer.provide(store), Layer.provideMerge(base));
};

const pushes = () => {
	const sent: Payload[] = [];
	const sender: PushNotificationSender = {
		getPublicKey: () => null,
		addSubscription: () => {},
		removeSubscription: () => {},
		sendToAll: async (payload) => {
			sent.push(payload);
			return { delivered: ["device"], failed: [], expired: [] };
		},
	};
	return { sent, sender };
};

/**
 * Real time for committed events to reach the layer. The test clock stays
 * frozen meanwhile, so no grace window can end during it.
 */
const propagate = TestClock.withLive(Effect.sleep("300 millis"));

/** Waits in real time until `count` pushes went out. */
const pushed = (sent: readonly Payload[], count: number) =>
	TestClock.withLive(
		Effect.gen(function* () {
			while (sent.length < count) yield* Effect.sleep("10 millis");
		}).pipe(Effect.timeout("5 seconds")),
	);

describe("ask alerts layer", () => {
	it.effect(
		"announces each pending ask once after the grace window and pushes it with its project",
		() => {
			const { sent, sender } = pushes();
			return Effect.gen(function* () {
				const feed = yield* PubSub.subscribe(yield* AlertsTag);
				yield* commit([
					sessionCreated("s1"),
					permissionAsked("s1", "per_auto"),
					permissionAsked("s1", "per_pending"),
					questionAsked("s1", "que_pending"),
				]);
				yield* propagate;
				yield* TestClock.adjust("100 millis");
				yield* commit([permissionResolved("s1", "per_auto")]);
				yield* propagate;
				yield* TestClock.adjust("1 second");
				yield* pushed(sent, 2);
				yield* propagate;
				const alerts: Alert[] = [];
				while ((yield* PubSub.remaining(feed)) > 0)
					alerts.push(yield* PubSub.take(feed));
				expect(
					[...alerts].sort((a, b) =>
						String(a.alertId).localeCompare(String(b.alertId)),
					),
				).toEqual([
					{
						_tag: "alert",
						kind: "permission",
						alertId: "per_pending",
						sessionId: "s1",
						message: "Bash",
					},
					{
						_tag: "alert",
						kind: "question",
						alertId: "que_pending",
						sessionId: "s1",
					},
				]);
				expect(sent).toHaveLength(2);
				for (const payload of sent) {
					expect(payload["slug"]).toBe("project-a");
					expect(payload["sessionId"]).toBe("s1");
				}
				// A later ask re-reads nothing already told.
				yield* commit([permissionAsked("s1", "per_late")]);
				yield* propagate;
				yield* TestClock.adjust("1 second");
				yield* pushed(sent, 3);
				expect((yield* PubSub.take(feed)).alertId).toBe("per_late");
				expect(yield* PubSub.remaining(feed)).toBe(0);
				expect(sent).toHaveLength(3);
			}).pipe(Effect.provide(askAlerts(Option.some(sender))));
		},
		20_000,
	);

	it.live(
		"alerts the tabs without a push sender",
		() =>
			Effect.gen(function* () {
				const feed = yield* PubSub.subscribe(yield* AlertsTag);
				yield* commit([sessionCreated("s1"), questionAsked("s1", "que_1")]);
				const alert = yield* PubSub.take(feed).pipe(
					Effect.timeout("5 seconds"),
				);
				expect(alert).toEqual({
					_tag: "alert",
					kind: "question",
					alertId: "que_1",
					sessionId: "s1",
				});
			}).pipe(Effect.provide(askAlerts(Option.none()))),
		20_000,
	);
});
