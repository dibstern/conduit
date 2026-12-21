// Failure modes: an unsettled session with an unmerged, missing or absent
// worktree, or a shared-only session is evicted; eligibility orders by the
// wrong time (settled vs merged, whichever came first); a pass overshoots 90%
// of the budget; a session unsettled after it was picked is evicted anyway; the
// warning names evicted sessions, repeats every pass over the threshold, or
// never re-arms; a crash-interrupted eviction is not finished on start, or an
// empty one is redone.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer, PubSub, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import {
	accountsStateFromInstances,
	NO_OPENCODE_HEALTH,
} from "../../../src/lib/account-directory.js";
import type { Alert } from "../../../src/lib/contracts/ws-rpc.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { FolderTimelineEvictionLive } from "../../../src/lib/domain/daemon/Layers/folder-timeline-eviction-layer.js";
import {
	AccountDirectory,
	makeAccountDirectory,
} from "../../../src/lib/domain/daemon/Services/account-directory.js";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import {
	DaemonSettings,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import {
	FolderTimeline,
	FolderTimelineEviction,
} from "../../../src/lib/domain/daemon/Services/folder-timeline.js";
import { SessionGit } from "../../../src/lib/domain/daemon/Services/session-git.js";
import {
	AlertsLive,
	AlertsTag,
} from "../../../src/lib/domain/project-services/Services/alerts.js";
import { SessionEventBusLive } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	type EventStoreEffectTag,
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import {
	makePersistenceEffectLayer,
	type PersistenceStoreContext,
} from "../../../src/lib/persistence/effect/live.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../src/lib/persistence/events.js";
import { configuredClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import type {
	SessionGit as GitState,
	SessionFolderGit,
} from "../../../src/lib/shared-types.js";

const event = <K extends Parameters<typeof canonicalEvent>[0]>(
	type: K,
	sessionId: string,
	data: Parameters<typeof canonicalEvent<K>>[2],
	createdAt: number,
) => canonicalEvent(type, sessionId, data, { provider: "claude", createdAt });

const captured = (sessionId: string, settledAt?: number): CanonicalEvent[] => [
	event(
		"session.created",
		sessionId,
		{ sessionId, title: `T-${sessionId}`, provider: "claude" },
		1,
	),
	event(
		"run.changes_captured",
		sessionId,
		{
			runId: `run-${sessionId}`,
			folders: [{ directory: "/repo", gap: "failed", message: "" }],
		},
		2,
	),
	...(settledAt === undefined
		? []
		: [event("session.settled", sessionId, { sessionId }, settledAt)]),
];

const folder = (fields: Partial<SessionFolderGit>): SessionFolderGit => ({
	root: "/repo",
	label: "repo",
	...fields,
});

const commit = (events: readonly CanonicalEvent[]) =>
	Effect.flatMap(makeCommitAndSignal, (commitAndSignal) =>
		commitAndSignal(events),
	).pipe(Effect.orDie);

const harness = (git: Record<string, GitState>) => {
	const dir = mkdtempSync(join(tmpdir(), "conduit-eviction-"));
	const persistence = Layer.effect(
		UnboundEventStoreEffectTag,
		makeUnboundEventStoreEffect,
	).pipe(
		Layer.provideMerge(
			makePersistenceEffectLayer(
				join(dir, "events.db"),
				"project-a",
				undefined,
				SessionEventBusLive,
			),
		),
	);
	const base = Layer.mergeAll(
		persistence,
		AlertsLive,
		DaemonSettingsLive(makeDaemonConfigFromOptions({})).pipe(
			Layer.provide(
				Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
			),
		),
		Layer.succeed(AccountDirectory)(
			makeAccountDirectory(
				Effect.succeed(
					accountsStateFromInstances([], configuredClaudeConfigDir(dir)),
				),
				Effect.succeed(NO_OPENCODE_HEALTH),
			),
		),
		Layer.succeed(SessionGit)({
			read: (sessionId) => Effect.succeed(git[sessionId]),
			changes: Stream.empty,
			runReads: Effect.void,
			invalidate: () => Effect.void,
		}),
		Layer.effectDiscard(
			Effect.addFinalizer(() =>
				Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			),
		),
	);
	return base.pipe(Layer.provideMerge(SessionEventBusLive));
};

/** A Folder Timeline over in-memory store sizes; `beforeAppend` runs ahead of the eviction's append. */
const timeline = (
	stores: Map<string, number>,
	beforeAppend: (sessionId: string) => Effect.Effect<void>,
) => {
	const evicted: string[] = [];
	const service: Partial<FolderTimeline["Service"]> = {
		diskUse: Effect.sync(() =>
			[...stores.values()].reduce((sum, bytes) => sum + bytes, 0),
		),
		storeBytes: (sessionId) => Effect.sync(() => stores.get(sessionId) ?? 0),
		evict: (sessionId, append) =>
			Effect.andThen(beforeAppend(sessionId), append).pipe(
				Effect.tap((applied) =>
					Effect.sync(() => {
						if (!applied) return;
						stores.delete(sessionId);
						evicted.push(sessionId);
					}),
				),
			),
	};
	return {
		evicted,
		layer: Layer.succeed(FolderTimeline)(service as FolderTimeline["Service"]),
	};
};

const setBudget = (budgetBytes: number, alertBytes: number) =>
	Effect.flatMap(DaemonSettings, (config) =>
		config.update((current) => ({
			...current,
			snapshotBudget: { budgetBytes, alertBytes },
		})),
	);

const evictionEvents = Effect.flatMap(
	SqlClient.SqlClient,
	(sql) =>
		sql<{ session_id: string; reason: string }>`
		SELECT session_id, json_extract(data, '$.reason') AS reason FROM events
		WHERE type = 'folder_timeline.evicted' ORDER BY sequence`,
).pipe(Effect.orDie);

const drain = (feed: PubSub.Subscription<Alert>) =>
	Effect.gen(function* () {
		const alerts: Alert[] = [];
		while ((yield* PubSub.remaining(feed)) > 0)
			alerts.push(yield* PubSub.take(feed));
		return alerts;
	});

describe("folder timeline eviction layer", () => {
	it.live(
		"finishes an interrupted eviction on start and skips an empty one",
		() => {
			const stores = new Map([
				["crashed", 50],
				["recaptured", 7],
			]);
			const { evicted, layer } = timeline(stores, () => Effect.void);
			return Effect.gen(function* () {
				yield* commit([
					...captured("crashed"),
					event(
						"folder_timeline.evicted",
						"crashed",
						{ sessionId: "crashed", reason: "settled" },
						3,
					),
					...captured("emptied"),
					event(
						"folder_timeline.evicted",
						"emptied",
						{ sessionId: "emptied", reason: "merged" },
						3,
					),
					...captured("recaptured"),
					event(
						"folder_timeline.evicted",
						"recaptured",
						{ sessionId: "recaptured", reason: "merged" },
						3,
					),
					event(
						"run.changes_captured",
						"recaptured",
						{
							runId: "run-2",
							folders: [{ directory: "/repo", gap: "failed", message: "" }],
						},
						4,
					),
				]);
				yield* Layer.build(
					FolderTimelineEvictionLive.pipe(Layer.provide(layer)),
				);
				expect(evicted).toEqual(["crashed"]);
				expect([...stores.keys()]).toEqual(["recaptured"]);
			}).pipe(Effect.scoped, Effect.provide(harness({})));
		},
	);

	it.live(
		"evicts the earliest eligible sessions to 90% of the budget and warns once while over the alert",
		() => {
			const stores = new Map([
				["old-settled", 100],
				["merged-then-settled", 100],
				["unsettled-in-race", 100],
				["between-merges", 100],
				["merged", 100],
				["late-settled", 101],
				["partly-merged", 300],
				["missing", 10],
				["no-git", 11],
				["shared-only", 12],
			]);
			const git: Record<string, GitState> = {
				"merged-then-settled": {
					folders: [folder({ mergedAt: 15 }), folder({ shared: true })],
				},
				"unsettled-in-race": { folders: [folder({ mergedAt: 30 })] },
				merged: {
					folders: [folder({ mergedAt: 25 }), folder({ mergedAt: 22 })],
				},
				"partly-merged": { folders: [folder({ mergedAt: 5 }), folder({})] },
				missing: { folders: [folder({ mergedAt: 5, missing: true })] },
				"shared-only": { folders: [folder({ mergedAt: 5, shared: true })] },
			};
			return Effect.gen(function* () {
				const context = yield* Effect.context<
					PersistenceStoreContext | EventStoreEffectTag
				>();
				const { evicted, layer } = timeline(stores, (sessionId) =>
					sessionId === "unsettled-in-race"
						? commit([
								event("session.unsettled", sessionId, { sessionId }, 60),
							]).pipe(Effect.provide(context))
						: Effect.void,
				);
				yield* commit([
					...captured("old-settled", 10),
					...captured("merged-then-settled", 50),
					...captured("unsettled-in-race", 20),
					// Settled between the merged session's two merges: it goes first
					// only when the last owned merge decides.
					...captured("between-merges", 23),
					...captured("merged"),
					...captured("late-settled", 40),
					...captured("partly-merged"),
					...captured("missing"),
					...captured("no-git"),
					...captured("shared-only"),
				]);
				const feed = yield* PubSub.subscribe(yield* AlertsTag);
				const { pass } = yield* FolderTimelineEviction.pipe(
					Effect.provide(FolderTimelineEvictionLive.pipe(Layer.provide(layer))),
				);
				yield* pass;
				expect(evicted).toEqual([]);

				// 934 bytes against a 650 budget: 634 left after "between-merges" is
				// under the budget but over its 90% (585), so "merged" goes too, and
				// "late-settled" stays.
				yield* setBudget(650, 400);
				yield* pass;
				expect(evicted).toEqual([
					"old-settled",
					"merged-then-settled",
					"between-merges",
					"merged",
				]);
				expect(yield* evictionEvents).toEqual([
					{ session_id: "old-settled", reason: "settled" },
					{ session_id: "merged-then-settled", reason: "merged" },
					{ session_id: "between-merges", reason: "settled" },
					{ session_id: "merged", reason: "merged" },
				]);
				const [warning, ...rest] = yield* drain(feed);
				expect(rest).toEqual([]);
				expect(warning).toMatchObject({
					_tag: "alert",
					kind: "warning",
					message:
						"Turn diff snapshots use 1 KB, over the 1 KB alert, and nothing more can be evicted yet. Largest: T-partly-merged (1 KB), T-late-settled (1 KB), T-unsettled-in-race (1 KB).",
				});

				yield* pass;
				expect(yield* drain(feed)).toEqual([]);
				yield* setBudget(650, 10_000);
				yield* pass;
				yield* setBudget(650, 400);
				yield* pass;
				expect((yield* drain(feed)).map((alert) => alert.kind)).toEqual([
					"warning",
				]);
				expect(evicted).toHaveLength(4);
			}).pipe(Effect.scoped, Effect.provide(harness(git)));
		},
	);

	it.live("writes megabytes in the warning past 1 MiB", () => {
		const stores = new Map([["big", 3 * 1024 * 1024]]);
		const { layer } = timeline(stores, () => Effect.void);
		return Effect.gen(function* () {
			yield* commit(captured("big"));
			const feed = yield* PubSub.subscribe(yield* AlertsTag);
			yield* setBudget(10 * 1024 * 1024, 1024 * 1024);
			const { pass } = yield* FolderTimelineEviction.pipe(
				Effect.provide(FolderTimelineEvictionLive.pipe(Layer.provide(layer))),
			);
			yield* pass;
			const alerts = yield* drain(feed);
			expect(alerts.at(-1)?.message).toBe(
				"Turn diff snapshots use 3 MB, over the 1 MB alert, and nothing more can be evicted yet. Largest: T-big (3 MB).",
			);
		}).pipe(Effect.scoped, Effect.provide(harness({})));
	});
});
