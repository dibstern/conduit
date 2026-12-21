// cjak5.7: a new-worktree launch shows its session at once and becomes ready in place, with real
// SQLite and real Git. Failure modes, written before the code:
// - The row waits for Git, or Git writes before the launch's reservation is recorded, so a crash
//   leaves a branch nobody can prove is the launch's.
// - The first message, or a message sent while preparing, starts a turn before the worktree
//   exists, through Submit, Drain, a held submit or a take-for-send; or it is never sent once
//   ready, or is sent in the main checkout.
// - The folder lookup answers with the main checkout while preparing, or waits forever when the
//   session is deleted first.
// - Ready is recorded without the workspace, or apart from it.
// - A failed launch leaves its row, keeps its draft promoted, loses the first message's text or
//   attachments, saves no error, or leaves the branch or checkout behind; a resend from the
//   restored draft is refused as already sent.
// - An undo that fails forgets the checkout it could not remove.
// - The title waits for the first turn.
// cjak5.11, for an existing worktree and a scratch folder:
// - The row waits for the folder check or the folder, or the first message runs in the main checkout.
// - A folder that is not the project's worktree, or a scratch folder already there, leaves the row,
//   keeps the draft promoted, or saves no error; or the failed launch deletes a folder it did not make.
// cjak5.10: a user delete of a preparing session interrupts it after Git and before ready, so
//   nothing undoes the worktree and its branch; or the deletion hands the draft back; or the
//   delete's caller leaving mid-cancel, or a failure ending racing it, undoes the cancel.
// cjak5.22: text typed into the preparing session's composer goes with the session when its
//   launch fails, lands ahead of the first message, or reaches the draft without its clients
//   being told.
// cjak5.24: attachments added to that composer go with the session when its launch fails, lose
//   their bytes, or crowd out the first message's own.
// cjak5.25: text or an upload that reaches the failed session after its ending is dropped, lands
//   ahead of the first message, takes the error with it, or overwrites an edit made to the draft
//   since; a removal that arrives late leaves the attachment in the draft.
// cjak5.26: a first message with no text, handed back by a failed launch or a Cancel, puts a
//   blank line ahead of the composer's text.
// c1sda.1, Session Workspace's Workspace Preparation:
// - A ready commit its caller refuses records the workspace, or leaves the checkout or branch.
// - A crash after the intent or the checkout leaves them for good or the session preparing; one
//   recovery needs the other to run first, or retention drops the intent before it is undone; a
//   stored session.launch_reserved is not undone.
// - Undoing a reused branch deletes it.
// c1sda.5, New worktree:
// - A double request, or a drain that sees the request twice, starts two attempts.
// - A failure after the reused branch is checked out deletes the branch or its commits, leaves
//   the checkout, or leaves the state creating instead of failed.
// c1sda.7, New worktree across restarts and races:
// - A crash after the attempt's reservation, its checkout or its setup leaves the checkout or a
//   created branch, leaves the state creating with no Try again, or holds a message for good;
//   cleanup discovery cannot find the checkout before recovery undoes it.
// - An interrupted attempt records nothing, so its state stays creating.
// - A folder that closes during the attempt is dropped, or ends the attempt's intent so a
//   failure leaves the checkout behind.
// - Deleting the session mid-attempt leaves Git running, or its checkout or created branch.
// - Without the inbox's dedupe, a start refused its reservation undoes the running attempt's
//   intent, or a second start's undo finishes it.

import {
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import {
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Queue,
	Schedule,
	Scope,
	Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import type { WorktreeIntent } from "../../../../src/lib/contracts/session-workspace.js";
import { WorktreeCreationError } from "../../../../src/lib/contracts/worktree.js";
import type { InputDraftEnvelope } from "../../../../src/lib/contracts/ws-rpc.js";
import { makeWorktreeLive } from "../../../../src/lib/domain/daemon/Layers/worktree-layer.js";
import { AccountDirectory } from "../../../../src/lib/domain/daemon/Services/account-directory.js";
import { DaemonEventBusLive } from "../../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import {
	OwnerScopeClosedError,
	OwnerScopes,
} from "../../../../src/lib/domain/daemon/Services/owner-scopes.js";
import { Usage } from "../../../../src/lib/domain/daemon/Services/usage.js";
import {
	type WorktreeService,
	WorktreeServiceTag,
} from "../../../../src/lib/domain/daemon/Services/worktree-service.js";
import { EventRetentionTag } from "../../../../src/lib/domain/persistence/Services/event-retention.js";
import { ContinuationTag } from "../../../../src/lib/domain/project-services/Services/continuation.js";
import { DraftPreWarmTag } from "../../../../src/lib/domain/project-services/Services/draft-prewarm.js";
import { InputDraftsTag } from "../../../../src/lib/domain/project-services/Services/input-drafts.js";
import { ProviderTurnServiceTag } from "../../../../src/lib/domain/project-services/Services/provider-turn-service.js";
import type { ConfigTag } from "../../../../src/lib/domain/project-services/Services/services.js";
import type { SessionEventBusTag } from "../../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { SessionEventBusLive } from "../../../../src/lib/domain/project-services/Services/session-event-bus.js";
import {
	SessionInboxLive,
	SessionInboxTag,
} from "../../../../src/lib/domain/project-services/Services/session-inbox.js";
import {
	cancelLaunch,
	endLaunch,
	launch,
	type NewWorktreeLaunchPlan,
} from "../../../../src/lib/domain/project-services/Services/session-launch.js";
import { SessionManagerServiceTag } from "../../../../src/lib/domain/project-services/Services/session-manager-service.js";
import { SessionSetupTag } from "../../../../src/lib/domain/project-services/Services/session-setup.js";
import {
	provision,
	requestNewWorktree,
	SessionGone,
	SessionWorkspaceRecoveryLive,
	SessionWorkspaceTag,
	startNewWorktree,
} from "../../../../src/lib/domain/project-services/Services/session-workspace.js";
import { deleteSessionForClient } from "../../../../src/lib/handlers/session.js";
import { makeCommitAndSignal } from "../../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../../src/lib/persistence/effect/live.js";
import type { ReadQueryEffectTag } from "../../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../../src/lib/persistence/events.js";
import { readWorktreeCleanupPaths } from "../../../../src/lib/session/worktree-cleanup-sweep.js";
import { DaemonTurnsOrOwn } from "../../../helpers/daemon-turns.js";
import {
	makeMockConfig,
	makeTestHandlerLayer,
} from "../../../helpers/mock-factories.js";
import { worktreeFixture } from "../../daemon/worktree-service-fixture.js";

const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
const draftId = "launch-draft";
const project = "test-project";

interface Recorded {
	readonly titles: unknown[];
	/** Each turn handed off, with the folder its session resolved to when it was sent. */
	readonly sends: { text: string; root: string }[];
}

describe("a launch that prepares its folder", () => {
	const context = worktreeFixture();
	const gate = () => join(context.fixture, "gate");
	const reached = () => join(context.fixture, "reached");
	const checkedOut = () => join(context.fixture, "checked-out");
	/**
	 * Git that stops at its first write until the gate opens, and says when it got there and when
	 * it has made the worktree.
	 */
	const gatedGit = () =>
		context.gitWrapper(`const add = args.includes("worktree") && args.includes("add");
if (args.includes("update-ref") || add) {
	writeFileSync(${JSON.stringify(reached())}, "");
	const { existsSync } = require("node:fs");
	while (!existsSync(${JSON.stringify(gate())})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
${context.runRealGit}
if (add) writeFileSync(${JSON.stringify(checkedOut())}, "");
process.exit(result.status ?? 1);`);
	/** Git whose worktree add writes the checkout then reports failure, and which can remove nothing. */
	const unremovableGit = () =>
		context.gitWrapper(`const add = args.includes("worktree") && args.includes("add");
const remove = (args.includes("worktree") && args.includes("remove")) || (args.includes("update-ref") && args.includes("-d"));
if (remove) process.exit(1);
${context.runRealGit}
process.exit(add ? 1 : (result.status ?? 1));`);

	const layer = (
		recorded: Recorded,
		gitExecutable?: string,
		owners: Layer.Layer<never> = Layer.empty,
		options: {
			/** A store file a later layer reopens, as a restart does. */
			readonly store?: string;
			readonly worktrees?: (live: WorktreeService) => WorktreeService;
			readonly extraFolders?: readonly string[];
		} = {},
	) => {
		const worktrees = makeWorktreeLive(context.configDir, {
			...(gitExecutable && { gitExecutable }),
			gitTimeoutMs: 60_000,
			checkoutTimeoutMs: 60_000,
		});
		const base = Layer.mergeAll(
			makeTestHandlerLayer({
				persistenceLayer: makePersistenceEffectLayer(
					options.store ?? ":memory:",
					project,
				),
				config: makeMockConfig({
					projectDir: context.repository,
					configDir: context.configDir,
					...(options.extraFolders && { extraFolders: options.extraFolders }),
				}),
				sessionTitleService: {
					titleFromMessage: (input) =>
						Effect.sync(() => {
							recorded.titles.push(input);
						}),
				},
			}),
			DaemonEventBusLive,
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
			Layer.succeed(DraftPreWarmTag, {
				discardDraft: () => Effect.void,
				discardProject: () => Effect.void,
				discardSession: () => Effect.void,
				warmDirectory: () => Effect.void,
				warm: () => Effect.void,
				take: () => Effect.succeed(undefined),
			}),
		);
		// A turn resolves its folders before it runs, as the provider turn service does.
		const turns = Layer.effect(
			ProviderTurnServiceTag,
			Effect.gen(function* () {
				const workspace = yield* SessionWorkspaceTag;
				const services = yield* Effect.context<
					ConfigTag | ReadQueryEffectTag | SessionEventBusTag
				>();
				return {
					holdUserTurnsForAccountSwitch: () => Effect.void,
					prepareTurnSession: () => Effect.succeed("claude"),
					turnFences: () => ({ stopping: false, switching: false }),
					fenceLifts: Effect.succeed(Stream.never),
					beginStop: () => Effect.succeed(Effect.void),
					sendTurn: (input) =>
						workspace.folders(input.sessionId).pipe(
							Effect.flatMap(({ workspaceRoot }) =>
								Effect.sync(() => {
									recorded.sends.push({
										text: input.text,
										root: workspaceRoot,
									});
								}),
							),
							Effect.provide(services),
							Effect.orDie,
						),
				};
			}),
		);
		return SessionInboxLive.pipe(
			Layer.provide(DaemonTurnsOrOwn),
			Layer.provideMerge(turns),
			Layer.provideMerge(Layer.merge(base, owners)),
			Layer.provideMerge(
				Layer.mergeAll(
					SessionEventBusLive,
					options.worktrees === undefined
						? worktrees
						: Layer.effect(
								WorktreeServiceTag,
								Effect.map(WorktreeServiceTag, options.worktrees),
							).pipe(Layer.provide(worktrees)),
				),
			),
		);
	};

	const plan = (
		worktree: NewWorktreeLaunchPlan["worktree"] = {},
		attachmentIds: readonly string[] = [],
	) =>
		Effect.gen(function* () {
			const { accounts } = yield* (yield* AccountDirectory).snapshot;
			const account = accounts.find((candidate) => candidate.id === "claude");
			if (account === undefined) return yield* Effect.die("no claude account");
			return {
				kind: "new-worktree",
				originId: "client",
				account,
				pick: {
					harness: "claude",
					model: { providerId: "claude", modelId: "claude-sonnet-4-7" },
					effort: "high",
					contextWindow: "",
				},
				permissionMode: "ask",
				worktree,
				draft: { id: draftId, text: "hello" },
				firstMessage: { inputId: "first", text: "hello", attachmentIds },
			} satisfies NewWorktreeLaunchPlan;
		});

	/** A draft holding the first message, and feeds of what its composers and the session's are told. */
	const draftFeed = Effect.gen(function* () {
		const drafts = yield* InputDraftsTag;
		yield* drafts.write({ draft: draftId }, "hello", undefined, project);
		const feed = yield* Queue.unbounded<InputDraftEnvelope>();
		yield* Stream.runForEach(drafts.subscribe({ draft: draftId }), (envelope) =>
			Queue.offer(feed, envelope),
		).pipe(Effect.forkScoped);
		yield* Queue.take(feed);
		return feed;
	});

	const eventually = <R>(ready: Effect.Effect<boolean, unknown, R>) =>
		ready.pipe(
			Effect.flatMap((done) => (done ? Effect.void : Effect.fail("not yet"))),
			Effect.retry(Schedule.spaced("20 millis")),
			Effect.timeout("90 seconds"),
			Effect.orDie,
		);

	const takeUntil = <A>(
		queue: Queue.Dequeue<A>,
		found: (value: A) => boolean,
	) =>
		Queue.take(queue).pipe(
			Effect.repeat({ until: found }),
			Effect.timeout("30 seconds"),
			Effect.orDie,
		);

	const rows = (sessionId: string) =>
		Effect.flatMap(
			SqlClient.SqlClient,
			(sql) =>
				sql<{
					launch_kind: string;
					started: number;
					ready: number;
				}>`SELECT launch_kind, launch_started_at IS NOT NULL AS started, launch_ready_at IS NOT NULL AS ready FROM sessions WHERE id = ${sessionId}`,
		);

	const eventTypes = (sessionId: string) =>
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			sql<{
				type: string;
			}>`SELECT type FROM events WHERE session_id = ${sessionId} ORDER BY sequence`.pipe(
				Effect.map((events) => events.map(({ type }) => type)),
			),
		);

	it.live(
		"into a new worktree shows its preparing session at once, holds every message, and becomes ready in place in the worktree",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				const inbox = yield* SessionInboxTag;
				const workspace = yield* SessionWorkspaceTag;
				yield* inbox.start;
				const feed = yield* draftFeed;
				const before = context.repositoryState();
				const { sessionId } = yield* launch(yield* plan());
				// The session and the promotion are there before Git has written anything.
				expect(yield* rows(sessionId)).toEqual([
					{ launch_kind: "new-worktree", started: 1, ready: 0 },
				]);
				expect(yield* Queue.take(feed)).toEqual({
					_tag: "promoted",
					sessionId,
					projectSlug: "test-project",
					text: "hello",
				});
				yield* eventually(Effect.sync(() => existsSync(reached())));
				expect(yield* eventTypes(sessionId)).toContain(
					"session.workspace_reserved",
				);
				expect(context.repositoryState()).toEqual(before);
				// The title is asked for from the first message while the launch prepares.
				expect(recorded.titles).toEqual([{ sessionId, message: "hello" }]);

				// Submit, its take-for-send, and SendNow all hold while preparing.
				expect(
					yield* inbox.submit({
						clientId: "client",
						sessionId,
						inputId: "second",
						delivery: "steer",
						request: { text: "second" },
						draft: { key: { session: sessionId }, attachmentIds: [] },
					}),
				).toEqual({ handedOff: false });
				expect(
					yield* inbox.sendNow({
						clientId: "client",
						sessionId,
						inputId: "first",
					}),
				).toBe("accepted");
				const folders = yield* Deferred.make<string>();
				yield* workspace.folders(sessionId).pipe(
					Effect.flatMap(({ workspaceRoot }) =>
						Deferred.succeed(folders, workspaceRoot),
					),
					Effect.forkScoped,
				);
				yield* Effect.sleep("150 millis");
				expect(recorded.sends).toEqual([]);
				expect(yield* Deferred.isDone(folders)).toBe(false);

				writeFileSync(gate(), "");
				const directory = yield* Deferred.await(folders);
				expect(directory).not.toBe(context.repository);
				expect(existsSync(join(directory, "tracked.txt"))).toBe(true);
				yield* eventually(Effect.sync(() => recorded.sends.length > 0));
				expect(recorded.sends[0]).toEqual({ text: "hello", root: directory });
				expect(yield* rows(sessionId)).toEqual([
					{ launch_kind: "new-worktree", started: 1, ready: 1 },
				]);
				// The reservation precedes Git; the workspace and ready commit together.
				const types = yield* eventTypes(sessionId);
				expect(types.slice(0, 6)).toEqual([
					"session.created",
					"session.model_changed",
					"session.variant_changed",
					"session.context_window_changed",
					"input.admitted",
					"session.workspace_reserved",
				]);
				const ready = types.indexOf("session.launch_ready");
				expect(types[ready - 1]).toBe("session.workspace_changed");
			}).pipe(
				Effect.provide(layer(recorded, gatedGit()), { local: true }),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"fails a folder lookup with SessionGone when the session is deleted while it waits",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				const workspace = yield* SessionWorkspaceTag;
				yield* draftFeed;
				const before = context.repositoryState();
				const { sessionId } = yield* launch(yield* plan());
				yield* eventually(Effect.sync(() => existsSync(reached())));
				const lookup = yield* workspace
					.folders(sessionId)
					.pipe(Effect.flip, Effect.forkScoped);
				yield* Effect.sleep("100 millis");
				yield* (yield* SessionManagerServiceTag)
					.forProject(project)
					.deleteSession(sessionId, { cause: "user" });
				expect(yield* Fiber.join(lookup)).toEqual(
					new SessionGone({ sessionId }),
				);
				// The launch finds its session gone once Git has made the worktree, and undoes it.
				writeFileSync(gate(), "");
				yield* eventually(Effect.sync(() => existsSync(checkedOut())));
				yield* eventually(
					Effect.sync(
						() =>
							JSON.stringify(context.repositoryState()) ===
							JSON.stringify(before),
					),
				);
			}).pipe(
				Effect.provide(layer(recorded, gatedGit()), { local: true }),
				Effect.scoped,
			);
		},
		120_000,
	);

	/** Owners whose session scopes outlive the layer, as a crash leaves them, and close only when asked. */
	const sessionOwners = Layer.effect(
		OwnerScopes,
		Effect.gen(function* () {
			const project = yield* Scope.make();
			const sessions = new Map<string, Scope.Closeable>();
			const closed = new Set<string>();
			return {
				projectScope: () =>
					Effect.succeed({
						acquire: (resource) => resource.pipe(Scope.provide(project)),
					}),
				sessionScope: (sessionId) =>
					Effect.gen(function* () {
						if (closed.has(sessionId))
							return yield* new OwnerScopeClosedError({
								target: { kind: "session", sessionId },
								reason: "remove",
							});
						const scope = sessions.get(sessionId) ?? (yield* Scope.make());
						sessions.set(sessionId, scope);
						return {
							acquire: (resource) => resource.pipe(Scope.provide(scope)),
						};
					}),
				close: (target) =>
					Effect.suspend(() => {
						if (target.kind !== "session" || closed.has(target.sessionId))
							return Effect.void;
						closed.add(target.sessionId);
						const scope = sessions.get(target.sessionId);
						return scope ? Scope.close(scope, Exit.void) : Effect.void;
					}),
			} satisfies OwnerScopes["Service"];
		}),
	);

	/** Owners whose close interrupts the session's work, and a setup that holds its launch after Git. */
	const heldAfterGit = (
		settingUp: Deferred.Deferred<void>,
		held: Effect.Effect<void> = Effect.never,
	) =>
		Layer.mergeAll(
			sessionOwners,
			Layer.succeed(SessionSetupTag, {
				start: () =>
					Deferred.succeed(settingUp, undefined).pipe(Effect.andThen(held)),
				wait: () => Effect.void,
				recover: () => Effect.void,
			}),
		);

	it.live(
		"a user delete after Git and before ready stops the launch, undoes its worktree and branch, and discards the draft",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const settingUp = Deferred.makeUnsafe<void>();
			return Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* draftFeed;
				const before = context.repositoryState();
				const { sessionId } = yield* launch(yield* plan());
				yield* Deferred.await(settingUp);
				expect(context.repositoryState()).not.toEqual(before);
				yield* (yield* InputDraftsTag).addAttachment(
					{ session: sessionId },
					"typed-image",
					PNG,
					"typed.png",
					project,
				);

				expect(
					yield* deleteSessionForClient({ clientId: "client", sessionId }),
				).toEqual([]);
				expect(yield* rows(sessionId)).toEqual([]);
				expect(context.repositoryState()).toEqual(before);
				expect(
					yield* sql`SELECT json_extract(data, '$.cause') AS cause, json_extract(data, '$.returnedTo') AS returnedTo FROM events WHERE type = 'session.deleted' AND session_id = ${sessionId}`,
				).toEqual([{ cause: "user", returnedTo: null }]);
				expect(
					yield* sql`SELECT draft_key FROM input_drafts WHERE draft_key = ${draftId}`,
				).toEqual([]);
				expect(
					yield* sql`SELECT id FROM draft_attachments WHERE draft_key IN (${draftId}, ${sessionId})`,
				).toEqual([]);
				expect(yield* eventTypes(sessionId)).not.toContain(
					"session.launch_ready",
				);
				expect(recorded.sends).toEqual([]);
			}).pipe(
				Effect.provide(layer(recorded, undefined, heldAfterGit(settingUp)), {
					local: true,
				}),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"a user delete whose caller leaves while the launch stops still ends it",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const settingUp = Deferred.makeUnsafe<void>();
			const slowToStop = Effect.never.pipe(
				Effect.onInterrupt(() => Effect.sleep("300 millis")),
			);
			return Effect.gen(function* () {
				yield* draftFeed;
				const before = context.repositoryState();
				const { sessionId } = yield* launch(yield* plan());
				yield* Deferred.await(settingUp);
				const deleting = yield* deleteSessionForClient({
					clientId: "client",
					sessionId,
				}).pipe(Effect.forkChild);
				yield* Effect.sleep("100 millis");
				yield* Fiber.interrupt(deleting);
				expect(yield* rows(sessionId)).toEqual([]);
				expect(context.repositoryState()).toEqual(before);
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, heldAfterGit(settingUp, slowToStop)),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"a launch that fails while a user delete holds the launch lock ends as the delete, its draft discarded",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const settingUp = Deferred.makeUnsafe<void>();
			const failNow = Deferred.makeUnsafe<void>();
			const failing = Deferred.await(failNow).pipe(
				Effect.andThen(Effect.die("setup failed")),
			);
			return Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* draftFeed;
				const before = context.repositoryState();
				const { sessionId } = yield* launch(yield* plan());
				yield* Deferred.await(settingUp);
				// What the client delete does: the cancel runs under the project's launch lock.
				const cancelled = yield* (yield* SessionWorkspaceTag).withProjectLaunch(
					Effect.gen(function* () {
						yield* Deferred.succeed(failNow, undefined);
						yield* Effect.sleep("500 millis");
						return yield* cancelLaunch(sessionId);
					}),
				);
				expect(cancelled).toBe(true);
				expect(
					yield* sql`SELECT json_extract(data, '$.cause') AS cause, json_extract(data, '$.returnedTo') AS returnedTo FROM events WHERE type = 'session.deleted' AND session_id = ${sessionId}`,
				).toEqual([{ cause: "user", returnedTo: null }]);
				// The failure's ending, let in after the delete, finds nothing to hand back.
				yield* Effect.sleep("200 millis");
				expect(
					yield* sql`SELECT draft_key FROM input_drafts WHERE draft_key = ${draftId}`,
				).toEqual([]);
				expect(context.repositoryState()).toEqual(before);
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, heldAfterGit(settingUp, failing)),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"a failed launch returns what was typed and attached in its preparing session to the draft, after the first message",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const settingUp = Deferred.makeUnsafe<void>();
			const failNow = Deferred.makeUnsafe<void>();
			const failing = Deferred.await(failNow).pipe(
				Effect.andThen(Effect.die("setup failed")),
			);
			const typed = "and check the tests";
			return Effect.gen(function* () {
				const drafts = yield* InputDraftsTag;
				const sql = yield* SqlClient.SqlClient;
				const feed = yield* draftFeed;
				yield* drafts.addAttachment(
					{ draft: draftId },
					"image-1",
					PNG,
					"one.png",
					project,
				);
				yield* Queue.take(feed);
				const before = context.repositoryState();
				const { sessionId } = yield* launch(yield* plan({}, ["image-1"]));
				yield* Deferred.await(settingUp);
				yield* drafts.write({ session: sessionId }, typed, undefined, project);
				yield* drafts.addAttachment(
					{ session: sessionId },
					"typed-image",
					PNG,
					"typed.png",
					project,
				);
				yield* Deferred.succeed(failNow, undefined);
				yield* eventually(
					Effect.map(rows(sessionId), (found) => found.length === 0),
				);
				const returned = `hello\n\n${typed}`;
				expect(
					yield* sql`SELECT text, promoted_session_id, launch_error IS NOT NULL AS failed FROM input_drafts WHERE draft_key = ${draftId}`,
				).toEqual([{ text: returned, promoted_session_id: null, failed: 1 }]);
				expect(
					yield* sql`SELECT attachment.id, attachment.state, blob.size > 0 AS stored FROM draft_attachments attachment
						JOIN attachment_blobs blob ON blob.hash = attachment.hash
						WHERE attachment.draft_key = ${draftId} ORDER BY attachment.position`,
				).toEqual([
					{ id: "first:0", state: "live", stored: 1 },
					{ id: "typed-image", state: "live", stored: 1 },
				]);
				expect(
					yield* takeUntil(feed, (told) => told._tag === "draft"),
				).toMatchObject({
					_tag: "draft",
					text: returned,
					attachments: [
						{ id: "first:0", name: "one.png" },
						{ id: "typed-image", name: "typed.png" },
					],
				});
				expect(context.repositoryState()).toEqual(before);
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, heldAfterGit(settingUp, failing)),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"what reaches a failed launch's session after its ending goes to the draft it returned to, until the draft is edited",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const settingUp = Deferred.makeUnsafe<void>();
			const failNow = Deferred.makeUnsafe<void>();
			const failing = Deferred.await(failNow).pipe(
				Effect.andThen(Effect.die("setup failed")),
			);
			return Effect.gen(function* () {
				const drafts = yield* InputDraftsTag;
				const sql = yield* SqlClient.SqlClient;
				const feed = yield* draftFeed;
				const { sessionId } = yield* launch(yield* plan());
				const session = { session: sessionId };
				yield* Deferred.await(settingUp);
				yield* drafts.write(session, "and check", undefined, undefined);
				yield* drafts.addAttachment(
					session,
					"typed-image",
					PNG,
					"typed.png",
					undefined,
				);
				// A removal that overtook its upload leaves the id ended.
				yield* drafts.removeAttachment(session, "overtaken-image", undefined);
				yield* Deferred.succeed(failNow, undefined);
				yield* eventually(
					Effect.map(rows(sessionId), (found) => found.length === 0),
				);
				yield* takeUntil(
					feed,
					(told) => told._tag === "draft" && told.text === "hello\n\nand check",
				);

				// The composer's unsynced tail, an upload and a removal, as the RPCs reach the server.
				const returned = "hello\n\nand check the tests";
				yield* drafts.write(
					session,
					"and check the tests",
					"client",
					undefined,
				);
				expect(
					yield* drafts.addAttachment(
						session,
						"late-image",
						PNG,
						"late.png",
						undefined,
					),
				).toMatchObject({ attachment: { id: "late-image", name: "late.png" } });
				expect(
					yield* drafts.addAttachment(
						session,
						"overtaken-image",
						PNG,
						"overtaken.png",
						undefined,
					),
				).toEqual({ ended: "removed" });
				yield* drafts.removeAttachment(session, "typed-image", undefined);
				expect(
					yield* sql`SELECT text, launch_error IS NOT NULL AS failed FROM input_drafts WHERE draft_key = ${draftId}`,
				).toEqual([{ text: returned, failed: 1 }]);
				expect(
					yield* sql`SELECT attachment.id, blob.size > 0 AS stored FROM draft_attachments attachment
						JOIN attachment_blobs blob ON blob.hash = attachment.hash
						WHERE attachment.draft_key = ${draftId} AND attachment.state = 'live'`,
				).toEqual([{ id: "late-image", stored: 1 }]);
				// No origin: the client that typed it has not seen the merge either.
				const told = yield* takeUntil(
					feed,
					(told) => told._tag === "draft" && told.text === returned,
				);
				expect(told).not.toHaveProperty("from");
				expect(told).toMatchObject({ launchError: expect.any(String) });

				const edited = `${returned}!`;
				yield* drafts.write({ draft: draftId }, edited, "client", project);
				yield* drafts.write(session, "stale", "client", undefined);
				expect(
					yield* sql`SELECT text FROM input_drafts WHERE draft_key = ${draftId}`,
				).toEqual([{ text: edited }]);
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, heldAfterGit(settingUp, failing)),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"a failed launch whose first message is only attachments returns the composer's text as it was",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const settingUp = Deferred.makeUnsafe<void>();
			const failNow = Deferred.makeUnsafe<void>();
			const failing = Deferred.await(failNow).pipe(
				Effect.andThen(Effect.die("setup failed")),
			);
			return Effect.gen(function* () {
				const drafts = yield* InputDraftsTag;
				const sql = yield* SqlClient.SqlClient;
				const feed = yield* draftFeed;
				yield* drafts.write({ draft: draftId }, "", undefined, project);
				yield* drafts.addAttachment(
					{ draft: draftId },
					"image-1",
					PNG,
					"one.png",
					project,
				);
				const { sessionId } = yield* launch({
					...(yield* plan()),
					draft: { id: draftId, text: "" },
					firstMessage: {
						inputId: "first",
						text: "",
						attachmentIds: ["image-1"],
					},
				});
				const session = { session: sessionId };
				yield* Deferred.await(settingUp);
				yield* drafts.write(session, "and check", undefined, project);
				yield* Deferred.succeed(failNow, undefined);
				yield* eventually(
					Effect.map(rows(sessionId), (found) => found.length === 0),
				);
				const told = yield* takeUntil(
					feed,
					(told) => told._tag === "draft" && told.launchError !== undefined,
				);
				expect(told).toMatchObject({
					text: "and check",
					attachments: [{ id: "first:0", name: "one.png" }],
				});
				// What reaches the session after its ending follows the same text.
				yield* drafts.write(
					session,
					"and check the tests",
					"client",
					undefined,
				);
				expect(
					yield* sql`SELECT text FROM input_drafts WHERE draft_key = ${draftId}`,
				).toEqual([{ text: "and check the tests" }]);
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, heldAfterGit(settingUp, failing)),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"a Cancel that returns a message with only attachments to its session's composer leaves the composer's text as it was",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const settingUp = Deferred.makeUnsafe<void>();
			return Effect.gen(function* () {
				const inbox = yield* SessionInboxTag;
				const drafts = yield* InputDraftsTag;
				const sql = yield* SqlClient.SqlClient;
				yield* draftFeed;
				const { sessionId } = yield* launch(yield* plan());
				const session = { session: sessionId };
				yield* Deferred.await(settingUp);
				yield* drafts.addAttachment(
					session,
					"image-2",
					PNG,
					"two.png",
					project,
				);
				expect(
					yield* inbox.submit({
						clientId: "client",
						sessionId,
						inputId: "second",
						delivery: "queue",
						request: { text: "" },
						draft: { key: session, attachmentIds: ["image-2"] },
					}),
				).toEqual({ handedOff: false });
				yield* drafts.write(session, "and check", undefined, project);
				const feed = yield* Queue.unbounded<InputDraftEnvelope>();
				yield* Stream.runForEach(drafts.subscribe(session), (envelope) =>
					Queue.offer(feed, envelope),
				).pipe(Effect.forkScoped);
				yield* Queue.take(feed);

				expect(
					yield* inbox.cancel({
						clientId: "client",
						sessionId,
						inputId: "second",
						restoreTo: session,
						restoreText: true,
					}),
				).toBe("accepted");
				expect(
					yield* sql`SELECT text FROM input_drafts WHERE draft_key = ${sessionId}`,
				).toEqual([{ text: "and check" }]);
				const told = yield* takeUntil(
					feed,
					(told) => told._tag === "draft" && told.attachments.length > 0,
				);
				expect(told).toMatchObject({
					text: "and check",
					attachments: [{ name: "two.png" }],
				});
			}).pipe(
				Effect.provide(layer(recorded, undefined, heldAfterGit(settingUp)), {
					local: true,
				}),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"an upload bound for a failed launch's session lands in the draft it returned to after the draft is cleared",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const settingUp = Deferred.makeUnsafe<void>();
			const failNow = Deferred.makeUnsafe<void>();
			const failing = Deferred.await(failNow).pipe(
				Effect.andThen(Effect.die("setup failed")),
			);
			return Effect.gen(function* () {
				const drafts = yield* InputDraftsTag;
				const { sessionId } = yield* launch(yield* plan());
				yield* Deferred.await(settingUp);
				yield* Deferred.succeed(failNow, undefined);
				yield* eventually(
					Effect.map(rows(sessionId), (found) => found.length === 0),
				);
				yield* drafts.write({ draft: draftId }, "", "client", project);
				expect(
					yield* drafts.addAttachment(
						{ session: sessionId },
						"late-image",
						PNG,
						"late.png",
						undefined,
					),
				).toMatchObject({ attachment: { id: "late-image" } });
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, heldAfterGit(settingUp, failing)),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"with a bad base removes the session and returns the first message, its attachments and the error to the draft",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				const drafts = yield* InputDraftsTag;
				const sql = yield* SqlClient.SqlClient;
				const feed = yield* draftFeed;
				yield* drafts.addAttachment(
					{ draft: draftId },
					"image-1",
					PNG,
					"one.png",
					project,
				);
				yield* Queue.take(feed);
				const before = context.repositoryState();
				const { sessionId } = yield* launch(
					yield* plan({ base: "no-such-branch" }, ["image-1"]),
				);
				yield* eventually(
					Effect.map(rows(sessionId), (found) => found.length === 0),
				);
				expect(
					yield* sql`SELECT text, promoted_session_id, launch_error IS NOT NULL AS failed FROM input_drafts WHERE draft_key = ${draftId}`,
				).toEqual([{ text: "hello", promoted_session_id: null, failed: 1 }]);
				expect(
					yield* sql`SELECT id, state FROM draft_attachments WHERE draft_key = ${draftId} ORDER BY id`,
				).toEqual([
					{ id: "first:0", state: "live" },
					// The sent id comes back ended, so a late Add of it stays out.
					{ id: "image-1", state: "sent" },
				]);
				// The deletion names the draft it handed back, so every view on the session follows it there.
				expect(
					yield* sql`SELECT json_extract(data, '$.cause') AS cause, json_extract(data, '$.returnedTo') AS returnedTo FROM events WHERE type = 'session.deleted' AND session_id = ${sessionId}`,
				).toEqual([{ cause: "launch-failed", returnedTo: draftId }]);
				expect(yield* eventTypes(sessionId)).not.toContain(
					"session.workspace_reserved",
				);
				// Every client hears the hand-back once the delete has committed.
				expect(
					yield* takeUntil(feed, (told) => told._tag === "draft"),
				).toMatchObject({
					_tag: "draft",
					text: "hello",
					launchError: expect.stringContaining("no-such-branch"),
				});
				expect(context.repositoryState()).toEqual(before);
				expect(recorded.sends).toEqual([]);

				// The restored draft sends again.
				const { sessionId: again } = yield* launch({
					...(yield* plan()),
					firstMessage: { inputId: "retry", text: "hello" },
				});
				expect(again).not.toBe(sessionId);
				yield* eventually(
					Effect.map(rows(again), (found) => found[0]?.ready === 1),
				);
			}).pipe(Effect.provide(layer(recorded), { local: true }), Effect.scoped);
		},
		120_000,
	);

	it.live(
		"records the checkout an undo could not remove on the deletion, for the cleanup after it",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* draftFeed;
				const { sessionId } = yield* launch(yield* plan());
				yield* eventually(
					Effect.map(rows(sessionId), (found) => found.length === 0),
				);
				// Retention frees the session's own events; its deletion marker stays.
				const [deleted] = yield* sql<{
					cause: string;
					paths: string;
				}>`SELECT json_extract(data, '$.cause') AS cause, json_extract(data, '$.worktreeOwnership.discoveryPaths') AS paths FROM events WHERE type = 'session.deleted' AND session_id = ${sessionId}`;
				expect(deleted?.cause).toBe("launch-failed");
				const paths: string[] = JSON.parse(deleted?.paths ?? "[]");
				expect(paths).toHaveLength(1);
				expect(paths.every((path) => existsSync(path))).toBe(true);
			}).pipe(
				Effect.provide(layer(recorded, unremovableGit()), { local: true }),
				Effect.scoped,
			);
		},
		120_000,
	);

	/** The draft row, read back: its text, its promotion and whether it holds an error. */
	const draftRow = Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`SELECT text, promoted_session_id, launch_error IS NOT NULL AS failed FROM input_drafts WHERE draft_key = ${draftId}`,
	);

	const deletionCause = (sessionId: string) =>
		Effect.flatMap(
			SqlClient.SqlClient,
			(sql) =>
				sql`SELECT json_extract(data, '$.cause') AS cause FROM events WHERE type = 'session.deleted' AND session_id = ${sessionId}`,
		);

	it.live(
		"into an existing worktree shows its session at once and runs its first message there",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				const inbox = yield* SessionInboxTag;
				yield* inbox.start;
				yield* draftFeed;
				const directory = join(context.fixture, "picked");
				context.git("worktree", "add", "-q", "-b", "picked", directory);
				const { sessionId } = yield* launch({
					...(yield* plan()),
					kind: "existing",
					directory,
				});
				expect(yield* rows(sessionId)).toMatchObject([
					{ launch_kind: "existing", started: 1 },
				]);
				yield* eventually(Effect.sync(() => recorded.sends.length > 0));
				expect(recorded.sends[0]).toEqual({ text: "hello", root: directory });
				const types = yield* eventTypes(sessionId);
				expect(types.indexOf("session.workspace_reserved")).toBeGreaterThan(
					types.indexOf("input.admitted"),
				);
				expect(types[types.indexOf("session.launch_ready") - 1]).toBe(
					"session.workspace_changed",
				);
			}).pipe(Effect.provide(layer(recorded), { local: true }), Effect.scoped);
		},
		120_000,
	);

	it.live(
		"into a folder that is not the project's worktree removes the session and returns the draft with its error",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				yield* draftFeed;
				const directory = join(context.fixture, "elsewhere");
				mkdirSync(directory);
				const { sessionId } = yield* launch({
					...(yield* plan()),
					kind: "existing",
					directory,
				});
				yield* eventually(
					Effect.map(rows(sessionId), (found) => found.length === 0),
				);
				expect(yield* draftRow).toEqual([
					{ text: "hello", promoted_session_id: null, failed: 1 },
				]);
				expect(yield* deletionCause(sessionId)).toEqual([
					{ cause: "launch-failed" },
				]);
				expect(existsSync(directory)).toBe(true);
				expect(recorded.sends).toEqual([]);
			}).pipe(Effect.provide(layer(recorded), { local: true }), Effect.scoped);
		},
		120_000,
	);

	it.live(
		"into a scratch folder shows its session at once, makes the folder and runs its first message there",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				const inbox = yield* SessionInboxTag;
				yield* inbox.start;
				yield* draftFeed;
				const { sessionId } = yield* launch({
					...(yield* plan()),
					kind: "scratch",
				});
				expect(yield* rows(sessionId)).toMatchObject([
					{ launch_kind: "scratch", started: 1 },
				]);
				yield* eventually(Effect.sync(() => recorded.sends.length > 0));
				expect(recorded.sends[0]).toEqual({
					text: "hello",
					root: join(context.repository, sessionId),
				});
			}).pipe(Effect.provide(layer(recorded), { local: true }), Effect.scoped);
		},
		120_000,
	);

	it.live(
		"into a scratch folder already there keeps it and everything in it, and returns the draft with its error",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				yield* draftFeed;
				const sessionId = "ses_taken";
				const directory = join(context.repository, sessionId);
				mkdirSync(directory);
				writeFileSync(join(directory, "keep.txt"), "keep\n");
				yield* launch({ ...(yield* plan()), kind: "scratch", sessionId });
				yield* eventually(
					Effect.map(deletionCause(sessionId), (found) => found.length > 0),
				);
				expect(yield* rows(sessionId)).toEqual([]);
				expect(yield* draftRow).toEqual([
					{ text: "hello", promoted_session_id: null, failed: 1 },
				]);
				expect(readdirSync(directory)).toEqual(["keep.txt"]);
				expect(recorded.sends).toEqual([]);
			}).pipe(Effect.provide(layer(recorded), { local: true }), Effect.scoped);
		},
		120_000,
	);

	it.live(
		"a Workspace Intent refused at its ready commit records no workspace and undoes its checkout and branch",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				yield* draftFeed;
				const { sessionId } = yield* launch({
					...(yield* plan()),
					kind: "local",
				});
				const before = context.repositoryState();
				expect(
					yield* provision(
						sessionId,
						{ kind: "new-worktree", worktree: {} },
						() => Effect.succeed(false),
					),
				).toBe(false);
				expect(context.repositoryState()).toEqual(before);
				const types = yield* eventTypes(sessionId);
				expect(
					types.slice(types.indexOf("session.workspace_reserved")),
				).toEqual(["session.workspace_reserved", "session.workspace_undone"]);
			}).pipe(Effect.provide(layer(recorded), { local: true }), Effect.scoped);
		},
		120_000,
	);

	it.live.each([
		{
			stop: "its reservation",
			first: "workspace",
			stored: "session.workspace_reserved",
		},
		{
			stop: "its reservation",
			first: "launch",
			stored: "session.workspace_reserved",
		},
		{
			stop: "its checkout",
			first: "workspace",
			stored: "session.workspace_reserved",
		},
		{
			stop: "its checkout",
			first: "launch",
			stored: "session.workspace_reserved",
		},
		{
			stop: "its checkout",
			first: "workspace",
			stored: "session.launch_reserved",
		},
	] as const)(
		"a launch a crash stopped after $stop, its intent stored as $stored, is undone and ended by the next start with $first recovery first",
		(crash) => {
			const recorded: Recorded = { titles: [], sends: [] };
			const store = join(context.fixture, "events.db");
			const settingUp = Deferred.makeUnsafe<void>();
			// The first run stops for good, as a crash does: nothing it holds is let go.
			const crashed =
				crash.stop === "its checkout"
					? layer(
							recorded,
							undefined,
							Layer.succeed(SessionSetupTag, {
								start: () =>
									Deferred.succeed(settingUp, undefined).pipe(
										Effect.andThen(Effect.never),
									),
								wait: () => Effect.void,
								recover: () => Effect.void,
							}),
							{ store },
						)
					: layer(recorded, undefined, Layer.empty, {
							store,
							worktrees: (live) => ({
								...live,
								materialize: () => Effect.never,
							}),
						});
			return Effect.gen(function* () {
				const before = context.repositoryState();
				const sessionId = yield* Effect.gen(function* () {
					yield* draftFeed;
					const { sessionId } = yield* launch(yield* plan());
					if (crash.stop === "its checkout") {
						yield* Deferred.await(settingUp);
						expect(context.repositoryState()).not.toEqual(before);
					} else
						yield* eventually(
							Effect.map(eventTypes(sessionId), (types) =>
								types.includes("session.workspace_reserved"),
							),
						);
					return sessionId;
				}).pipe(Effect.provide(crashed, { local: true }), Effect.scoped);

				const recoverWorkspaces = Effect.scoped(
					Layer.build(SessionWorkspaceRecoveryLive),
				);
				const endPreparing = endLaunch(
					sessionId,
					"Conduit restarted while preparing this session",
				);
				yield* Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					if (crash.stored === "session.launch_reserved")
						yield* sql`UPDATE events SET type = 'session.launch_reserved' WHERE type = 'session.workspace_reserved'`;
					if (crash.first === "workspace") {
						yield* recoverWorkspaces;
						yield* endPreparing;
					} else {
						yield* endPreparing;
						// Retention follows every deletion; the intent outlasts it until it is undone.
						yield* (yield* EventRetentionTag).drain();
						yield* recoverWorkspaces;
					}
					expect(context.repositoryState()).toEqual(before);
					expect(yield* rows(sessionId)).toEqual([]);
					expect(yield* deletionCause(sessionId)).toEqual([
						{ cause: "launch-failed" },
					]);
				}).pipe(
					Effect.provide(layer(recorded, undefined, Layer.empty, { store }), {
						local: true,
					}),
					Effect.scoped,
				);
			});
		},
		120_000,
	);

	it.live(
		"undoing a Workspace Intent that reuses a branch removes its checkout and keeps the branch, even at its planned head behind a creation marker",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				const sessionId = "ses_reused";
				const head = context.git("rev-parse", "HEAD");
				const creationMarker = "conduit: created session worktree reused";
				context.git(
					"update-ref",
					"--create-reflog",
					"-m",
					creationMarker,
					"refs/heads/kept",
					head,
					"",
				);
				const directory = join(context.fixture, "kept");
				context.git("worktree", "add", "-q", directory, "kept");
				yield* (yield* makeCommitAndSignal)([
					canonicalEvent("session.workspace_reserved", sessionId, {
						sessionId,
						intent: {
							kind: "new-worktree",
							directory,
							worktree: {
								branchName: "kept",
								creationMarker,
								fromOrigin: false,
								worktrees: { [context.repository]: directory },
								checkouts: [
									{
										folder: context.repository,
										path: directory,
										base: "main",
										head,
										branch: { kind: "reuse", name: "kept" },
									},
								],
							},
						},
					}),
				]);
				yield* Effect.scoped(Layer.build(SessionWorkspaceRecoveryLive));
				expect(existsSync(directory)).toBe(false);
				expect(context.git("rev-parse", "refs/heads/kept")).toBe(head);
				expect(yield* eventTypes(sessionId)).toEqual([
					"session.workspace_reserved",
					"session.workspace_undone",
				]);
			}).pipe(Effect.provide(layer(recorded), { local: true }), Effect.scoped);
		},
		120_000,
	);

	it.live(
		"retention never leaves a finished Workspace Intent's reservation without its completion, so recovery keeps a deleted session's checkout",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				const sessionId = "ses_finished";
				const head = context.git("rev-parse", "HEAD");
				const creationMarker = "conduit: created session worktree finished";
				context.git(
					"update-ref",
					"--create-reflog",
					"-m",
					creationMarker,
					"refs/heads/finished",
					head,
					"",
				);
				const directory = join(context.fixture, "finished");
				context.git("worktree", "add", "-q", directory, "finished");
				const worktrees = { [context.repository]: directory };
				// One retention batch is 500 events: the newest 500 hold the completion, not the reservation.
				yield* (yield* makeCommitAndSignal)([
					canonicalEvent("session.workspace_reserved", sessionId, {
						sessionId,
						intent: {
							kind: "new-worktree",
							directory,
							worktree: {
								branchName: "finished",
								creationMarker,
								fromOrigin: false,
								worktrees,
								checkouts: [
									{
										folder: context.repository,
										path: directory,
										base: "main",
										head,
									},
								],
							},
						},
					}),
					canonicalEvent("session.workspace_changed", sessionId, {
						sessionId,
						path: directory,
						cause: "launch",
						worktrees,
						origin: "conduit",
					}),
					...Array.from({ length: 499 }, () =>
						canonicalEvent("provider.alive", sessionId, {}),
					),
					canonicalEvent("session.deleted", sessionId, { sessionId }),
				]);
				yield* (yield* EventRetentionTag).drain();
				expect(yield* eventTypes(sessionId)).toEqual(["session.deleted"]);
				yield* Effect.scoped(Layer.build(SessionWorkspaceRecoveryLive));
				expect(existsSync(directory)).toBe(true);
				expect(context.git("rev-parse", "refs/heads/finished")).toBe(head);
			}).pipe(Effect.provide(layer(recorded), { local: true }), Effect.scoped);
		},
		120_000,
	);

	/** Launches into a new worktree, then deletes its checkout so the session closes it. */
	const closedSession = (recorded: Recorded) =>
		Effect.gen(function* () {
			const workspace = yield* SessionWorkspaceTag;
			yield* (yield* SessionInboxTag).start;
			yield* draftFeed;
			const { sessionId } = yield* launch(yield* plan());
			yield* eventually(Effect.sync(() => recorded.sends.length > 0));
			const launched = (yield* workspace.folders(sessionId)).workspaceRoot;
			const branch = context.git("-C", launched, "branch", "--show-current");
			context.git("-C", launched, "commit", "--allow-empty", "-qm", "work");
			rmSync(launched, { recursive: true, force: true });
			expect((yield* workspace.folders(sessionId)).workspaceRoot).not.toBe(
				launched,
			);
			return { sessionId, branch };
		});

	const newWorktree = (sessionId: string) =>
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			sql<{
				new_worktree: string | null;
			}>`SELECT new_worktree FROM sessions WHERE id = ${sessionId}`.pipe(
				Effect.map(([row]) =>
					row?.new_worktree ? JSON.parse(row.new_worktree) : null,
				),
			),
		);

	it.live(
		"a New worktree asked for twice at once starts one attempt",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			return Effect.gen(function* () {
				const { sessionId } = yield* closedSession(recorded);
				expect(yield* newWorktree(sessionId)).toMatchObject({ state: "open" });
				yield* Effect.all(
					[requestNewWorktree(sessionId), requestNewWorktree(sessionId)],
					{ concurrency: 2 },
				);
				yield* eventually(
					Effect.map(newWorktree(sessionId), (state) => state === null),
				);
				const types = yield* eventTypes(sessionId);
				const count = (type: string) =>
					types.filter((candidate) => candidate === type).length;
				expect(count("session.new_worktree_requested")).toBe(1);
				// The launch's reservation and the one attempt's.
				expect(count("session.workspace_reserved")).toBe(2);
				expect(count("session.new_worktree_failed")).toBe(0);
				const moved = (yield* SessionWorkspaceTag.pipe(
					Effect.flatMap((workspace) => workspace.folders(sessionId)),
				)).workspaceRoot;
				expect(moved).not.toBe(context.repository);
				expect(existsSync(join(moved, "tracked.txt"))).toBe(true);
			}).pipe(Effect.provide(layer(recorded), { local: true }), Effect.scoped);
		},
		120_000,
	);

	it.live(
		"a New worktree that fails after checking out its reused branch ends failed and keeps the branch with its commits",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const checkouts: string[] = [];
			// The launch materializes for real; the New worktree checks out, then fails.
			const failingAfterCheckout = (
				live: WorktreeService,
			): WorktreeService => ({
				...live,
				materialize: (intent, report) => {
					checkouts.push(...Object.values(intent.worktrees));
					return checkouts.length === 1
						? live.materialize(intent, report)
						: live.materialize(intent, report).pipe(
								Effect.andThen(
									Effect.fail(
										new WorktreeCreationError({
											reason: "git-failed",
											path: "",
											message: "after checkout",
										}),
									),
								),
							);
				},
			});
			return Effect.gen(function* () {
				const { sessionId, branch } = yield* closedSession(recorded);
				const head = context.git("rev-parse", `refs/heads/${branch}`);
				yield* requestNewWorktree(sessionId);
				yield* eventually(
					Effect.map(
						newWorktree(sessionId),
						(state) => state?.state === "failed",
					),
				);
				expect(yield* newWorktree(sessionId)).toMatchObject({
					state: "failed",
					reason: { kind: "git-failed", message: "after checkout" },
				});
				expect(checkouts).toHaveLength(2);
				expect(existsSync(checkouts[1] ?? "")).toBe(false);
				expect(context.git("rev-parse", `refs/heads/${branch}`)).toBe(head);
				// Nothing follows the failure: no move, and no attempt until Try again.
				expect(
					yield* eventTypes(sessionId).pipe(
						Effect.map((types) => types.at(-1)),
					),
				).toBe("session.new_worktree_failed");
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, Layer.empty, {
						worktrees: failingAfterCheckout,
					}),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	/** Each intent the worktree service was asked to make, and the repository as the second began. */
	interface Attempts {
		readonly intents: WorktreeIntent[];
		before?: ReturnType<typeof context.repositoryState>;
	}

	type Made = ReturnType<WorktreeService["materialize"]>;

	/** The launch's checkout is made as is; the New worktree attempt's after it goes through `attempt`. */
	const attempted =
		(seen: Attempts, attempt: (made: Made) => Made) =>
		(live: WorktreeService): WorktreeService => ({
			...live,
			materialize: (intent, report) =>
				Effect.suspend(() => {
					seen.intents.push(intent);
					if (seen.intents.length === 1)
						return live.materialize(intent, report);
					seen.before = context.repositoryState();
					return attempt(live.materialize(intent, report));
				}),
		});

	/** A setup that lets the launch's run, and holds the attempt's for good once `holding` is given. */
	const attemptSetup = (holding?: Deferred.Deferred<void>) => {
		let starts = 0;
		return Layer.succeed(SessionSetupTag, {
			start: () =>
				Effect.suspend(() => {
					starts += 1;
					return starts === 1 || holding === undefined
						? Effect.void
						: Deferred.succeed(holding, undefined).pipe(
								Effect.andThen(Effect.never),
							);
				}),
			wait: () => Effect.void,
			recover: () => Effect.void,
		});
	};

	it.live.each(["its reservation", "its checkout", "its setup"] as const)(
		"a New worktree a crash stopped after %s is undone at the next start, fails as restarted, holds no message, and Try again makes it",
		(pause) => {
			const recorded: Recorded = { titles: [], sends: [] };
			const store = join(context.fixture, "events.db");
			const paused = Deferred.makeUnsafe<void>();
			const seen: Attempts = { intents: [] };
			const stop = (made: Effect.Effect<unknown, WorktreeCreationError>) =>
				made.pipe(
					Effect.andThen(Deferred.succeed(paused, undefined)),
					Effect.andThen(Effect.never),
				);
			// The attempt stops at its pause for good, as a crash does: its session's owner outlives the layer.
			const crashed = layer(
				recorded,
				undefined,
				Layer.mergeAll(
					sessionOwners,
					attemptSetup(pause === "its setup" ? paused : undefined),
				),
				{
					store,
					worktrees: attempted(seen, (made) =>
						pause === "its reservation"
							? stop(Effect.void)
							: pause === "its checkout"
								? stop(made)
								: made,
					),
				},
			);
			return Effect.gen(function* () {
				const sessionId = yield* Effect.gen(function* () {
					const { sessionId } = yield* closedSession(recorded);
					yield* requestNewWorktree(sessionId);
					yield* Deferred.await(paused);
					expect(yield* newWorktree(sessionId)).toMatchObject({
						state: "creating",
					});
					yield* (yield* SessionInboxTag).submit({
						clientId: "client",
						sessionId,
						inputId: "held",
						delivery: "queue",
						request: { text: "held" },
						draft: { key: { session: sessionId }, attachmentIds: [] },
					});
					return sessionId;
				}).pipe(Effect.provide(crashed, { local: true }), Effect.scoped);
				const checkouts = (seen.intents[1]?.checkouts ?? []).map(
					({ path }) => path,
				);
				expect(checkouts).toHaveLength(1);

				yield* Effect.gen(function* () {
					// Cleanup discovery finds the attempt's checkout before recovery undoes it.
					expect(
						(yield* readWorktreeCleanupPaths)
							.filter((row) => row.session_id === sessionId)
							.map(({ path }) => path),
					).toEqual(expect.arrayContaining(checkouts));
					yield* Effect.scoped(Layer.build(SessionWorkspaceRecoveryLive));
					expect(yield* newWorktree(sessionId)).toEqual({
						state: "failed",
						folders: [context.repository],
						reason: { kind: "restarted" },
					});
					expect(context.repositoryState()).toEqual(seen.before);
					expect(checkouts.filter((path) => existsSync(path))).toEqual([]);
					// The launch's turn ended in an error, which pauses the queue, so Send now shows
					// the New worktree no longer holds the message. It goes once, in the main folder.
					const inbox = yield* SessionInboxTag;
					yield* inbox.start;
					yield* inbox.sendNow({
						clientId: "client",
						sessionId,
						inputId: "held",
					});
					yield* eventually(
						Effect.sync(() =>
							recorded.sends.some(({ text }) => text === "held"),
						),
					);
					expect(recorded.sends.filter(({ text }) => text === "held")).toEqual([
						{ text: "held", root: context.repository },
					]);
					// Try again makes the worktree.
					yield* requestNewWorktree(sessionId);
					yield* eventually(
						Effect.map(newWorktree(sessionId), (state) => state === null),
					);
					const moved = (yield* (yield* SessionWorkspaceTag).folders(sessionId))
						.workspaceRoot;
					expect(moved).not.toBe(context.repository);
					expect(existsSync(join(moved, "tracked.txt"))).toBe(true);
				}).pipe(
					Effect.provide(layer(recorded, undefined, sessionOwners, { store }), {
						local: true,
					}),
					Effect.scoped,
				);
			});
		},
		120_000,
	);

	it.live.each(["is made", "fails"] as const)(
		"a folder that closes while a New worktree is creating joins it, and stays when the attempt %s",
		(ending) => {
			const recorded: Recorded = { titles: [], sends: [] };
			const second = context.secondGitFolder().path;
			const paused = Deferred.makeUnsafe<void>();
			const release = Deferred.makeUnsafe<void>();
			const seen: Attempts = { intents: [] };
			const heldAfterCheckout = attempted(seen, (made) =>
				made.pipe(
					Effect.tap(() => Deferred.succeed(paused, undefined)),
					Effect.tap(() => Deferred.await(release)),
					Effect.tap(() =>
						ending === "fails"
							? Effect.fail(
									new WorktreeCreationError({
										reason: "git-failed",
										path: "",
										message: "after checkout",
									}),
								)
							: Effect.void,
					),
				),
			);
			return Effect.gen(function* () {
				const workspace = yield* SessionWorkspaceTag;
				const { sessionId } = yield* closedSession(recorded);
				expect(yield* newWorktree(sessionId)).toEqual({
					state: "open",
					folders: [context.repository],
				});
				const secondCheckout = seen.intents[0]?.worktrees[second];
				expect(secondCheckout).toBeDefined();
				yield* requestNewWorktree(sessionId);
				yield* Deferred.await(paused);
				rmSync(secondCheckout ?? "", { recursive: true, force: true });
				yield* workspace.folders(sessionId);
				expect(yield* newWorktree(sessionId)).toEqual({
					state: "creating",
					folders: [context.repository, second],
				});
				yield* Deferred.succeed(release, undefined);
				const attempt = seen.intents[1]?.worktrees[context.repository] ?? "";
				yield* eventually(
					Effect.map(
						newWorktree(sessionId),
						(state) => state?.state !== "creating",
					),
				);
				if (ending === "is made") {
					expect(yield* newWorktree(sessionId)).toEqual({
						state: "open",
						folders: [second],
					});
					expect((yield* workspace.folders(sessionId)).workspaceRoot).toBe(
						attempt,
					);
				} else {
					expect(yield* newWorktree(sessionId)).toEqual({
						state: "failed",
						folders: [context.repository, second],
						reason: { kind: "git-failed", message: "after checkout" },
					});
					// The closure leaves the attempt's intent unfinished, so the failure undoes its checkout.
					expect(existsSync(attempt)).toBe(false);
				}
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, Layer.empty, {
						extraFolders: [second],
						worktrees: heldAfterCheckout,
					}),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"deleting a session mid-attempt stops its New worktree and undoes the checkout and the branch it created",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const settingUp = Deferred.makeUnsafe<void>();
			const seen: Attempts = { intents: [] };
			return Effect.gen(function* () {
				const { sessionId, branch } = yield* closedSession(recorded);
				// With its branch gone, the attempt creates the branch it checks out.
				context.git("worktree", "prune");
				context.git("branch", "-D", branch);
				yield* requestNewWorktree(sessionId);
				yield* Deferred.await(settingUp);
				expect(context.repositoryState()).not.toEqual(seen.before);
				yield* (yield* SessionManagerServiceTag)
					.forProject(project)
					.deleteSession(sessionId, { cause: "user" });
				expect(context.repositoryState()).toEqual(seen.before);
				expect(
					existsSync(seen.intents[1]?.worktrees[context.repository] ?? ""),
				).toBe(false);
			}).pipe(
				Effect.provide(
					layer(
						recorded,
						undefined,
						Layer.mergeAll(sessionOwners, attemptSetup(settingUp)),
						{ worktrees: attempted(seen, (made) => made) },
					),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"starts that race past the inbox's dedupe make one New worktree attempt and undo none of it",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const seen: Attempts = { intents: [] };
			return Effect.gen(function* () {
				const { sessionId } = yield* closedSession(recorded);
				yield* requestNewWorktree(sessionId);
				// The attempt's Git is slow, so the inbox's start and these two overlap it.
				yield* Effect.all(
					[startNewWorktree(sessionId), startNewWorktree(sessionId)],
					{ concurrency: 2 },
				);
				yield* eventually(
					Effect.map(newWorktree(sessionId), (state) => state === null),
				);
				// A start after the attempt finds nothing pending and does nothing.
				yield* startNewWorktree(sessionId);
				const types = yield* eventTypes(sessionId);
				const count = (type: string) =>
					types.filter((candidate) => candidate === type).length;
				// The launch's reservation and the one attempt's.
				expect(count("session.workspace_reserved")).toBe(2);
				expect(count("session.workspace_undone")).toBe(0);
				expect(count("session.new_worktree_failed")).toBe(0);
				expect(seen.intents).toHaveLength(2);
				const moved = (yield* (yield* SessionWorkspaceTag).folders(sessionId))
					.workspaceRoot;
				expect(moved).toBe(seen.intents[1]?.worktrees[context.repository]);
				expect(existsSync(join(moved, "tracked.txt"))).toBe(true);
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, Layer.empty, {
						worktrees: attempted(seen, (made) =>
							Effect.sleep("2 seconds").pipe(Effect.andThen(made)),
						),
					}),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);

	it.live(
		"a racing start stopped before its reservation leaves the other start's attempt to finish",
		() => {
			const recorded: Recorded = { titles: [], sends: [] };
			const seen: Attempts = { intents: [] };
			const firstPlans = Deferred.makeUnsafe<void>();
			const secondPlans = Deferred.makeUnsafe<void>();
			const creating = Deferred.makeUnsafe<void>();
			const release = Deferred.makeUnsafe<void>();
			let plans = 0;
			// The inbox's start plans once the second start is planning, which never ends.
			const raced = (live: WorktreeService): WorktreeService => ({
				...attempted(seen, (made) =>
					Deferred.succeed(creating, undefined).pipe(
						Effect.andThen(Deferred.await(release)),
						Effect.andThen(made),
					),
				)(live),
				plan: (...args) =>
					Effect.suspend(() => {
						plans += 1;
						if (plans === 2)
							return Deferred.succeed(firstPlans, undefined).pipe(
								Effect.andThen(Deferred.await(secondPlans)),
								Effect.andThen(live.plan(...args)),
							);
						if (plans === 3)
							return Deferred.succeed(secondPlans, undefined).pipe(
								Effect.andThen(Effect.never),
							);
						return live.plan(...args);
					}),
			});
			return Effect.gen(function* () {
				const { sessionId } = yield* closedSession(recorded);
				yield* requestNewWorktree(sessionId);
				yield* Deferred.await(firstPlans);
				const second = yield* Effect.forkChild(startNewWorktree(sessionId));
				yield* Deferred.await(creating);
				yield* Fiber.interrupt(second);
				yield* Deferred.succeed(release, undefined);
				yield* eventually(
					Effect.map(
						newWorktree(sessionId),
						(state) => state?.state !== "creating",
					),
				);
				expect(yield* newWorktree(sessionId)).toBeNull();
				const types = yield* eventTypes(sessionId);
				expect(types).not.toContain("session.new_worktree_failed");
				expect(types).not.toContain("session.workspace_undone");
				const moved = (yield* (yield* SessionWorkspaceTag).folders(sessionId))
					.workspaceRoot;
				expect(moved).toBe(seen.intents[1]?.worktrees[context.repository]);
			}).pipe(
				Effect.provide(
					layer(recorded, undefined, Layer.empty, { worktrees: raced }),
					{ local: true },
				),
				Effect.scoped,
			);
		},
		120_000,
	);
});
