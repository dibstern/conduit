import { describe, it } from "@effect/vitest";
import { Effect, Layer, Option, Queue, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import {
	DraftAlreadySent,
	type InputDraftEnvelope,
	WsRpcGroup,
} from "../../../src/lib/contracts/ws-rpc.js";
import {
	SessionDirectory,
	SessionDirectoryReadError,
} from "../../../src/lib/domain/daemon/Services/session-directory.js";
import { InputDraftsTag } from "../../../src/lib/domain/project-services/Services/input-drafts.js";
import { WsRpcServerLayer } from "../../../src/lib/server/ws-rpc.js";
import { makeTestHandlerLayer } from "../../helpers/mock-factories.js";

// ni8.15: a composer draft typed in one tab reaches every other tab open on
// that session, and only that session, over a typed subscription.

const makeLayer = () =>
	WsRpcServerLayer.pipe(Layer.provideMerge(makeTestHandlerLayer()));

const open = Effect.gen(function* () {
	const client = yield* RpcTest.makeClient(WsRpcGroup);
	const subscribe = (sessionId: string, text?: string) =>
		Effect.gen(function* () {
			const q = yield* Queue.unbounded<InputDraftEnvelope>();
			yield* Stream.runForEach(
				client.SubscribeInputDraft({ key: { session: sessionId } }),
				(envelope) => Queue.offer(q, envelope),
			).pipe(Effect.forkScoped);
			expect(yield* Queue.take(q)).toEqual({
				_tag: "synchronized",
				attachments: [],
				...(text === undefined ? {} : { text }),
			});
			return q;
		});
	return { client, subscribe };
});

describe("SubscribeInputDraft", () => {
	it.effect(
		"promoting a draft already sent is refused and writes nothing",
		() =>
			Effect.gen(function* () {
				const drafts = yield* InputDraftsTag;
				const key = { draft: "sent" };
				yield* drafts.write(key, "keep", undefined, "test-project");
				yield* Effect.flatten(drafts.promote(key, "first-session", "keep"));
				const queue = yield* Queue.unbounded<InputDraftEnvelope>();
				yield* Stream.runForEach(
					drafts.subscribe({ session: "first-session" }),
					(envelope) => Queue.offer(queue, envelope),
				).pipe(Effect.forkScoped);
				yield* Queue.take(queue);
				expect(
					yield* drafts
						.promote(key, "second-session", "keep")
						.pipe(Effect.flip),
				).toEqual(new DraftAlreadySent({ draftId: "sent" }));
				expect(yield* drafts.read({ session: "first-session" })).toBe("keep");
				expect(
					yield* drafts.read({ session: "second-session" }),
				).toBeUndefined();
				expect(Option.isNone(yield* Queue.poll(queue))).toBe(true);
			}).pipe(Effect.provide(makeLayer(), { local: true })),
	);

	it.effect(
		"a failed launch's error reaches every follower of the draft until the next send",
		() =>
			Effect.gen(function* () {
				const drafts = yield* InputDraftsTag;
				const key = { draft: "failed-launch" };
				const follow = Effect.gen(function* () {
					const queue = yield* Queue.unbounded<InputDraftEnvelope>();
					yield* Stream.runForEach(drafts.subscribe(key), (envelope) =>
						Queue.offer(queue, envelope),
					).pipe(Effect.forkScoped);
					return queue;
				});
				yield* drafts.write(key, "fix the bug", undefined, "test-project");
				const sender = yield* follow;
				yield* Queue.take(sender);
				expect(
					yield* drafts.failLaunch(key.draft, "branch already exists"),
				).toBe(true);
				const draft = {
					_tag: "draft",
					text: "fix the bug",
					attachments: [],
					projectId: "test-project",
				};
				expect(yield* Queue.take(sender)).toEqual({
					...draft,
					launchError: "branch already exists",
				});
				expect(yield* Queue.take(yield* follow)).toMatchObject({
					_tag: "synchronized",
					text: "fix the bug",
					launchError: "branch already exists",
				});
				expect(
					Option.getOrThrow(yield* drafts.listDrafts().pipe(Stream.runHead)),
				).toMatchObject([
					{ draftId: key.draft, launchError: "branch already exists" },
				]);
				expect(yield* drafts.failLaunch(key.draft)).toBe(true);
				expect(yield* Queue.take(sender)).toEqual(draft);
			}).pipe(Effect.provide(makeLayer(), { local: true })),
	);

	it.effect("EA22 ownership lookup errors reach the RPC client", () =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(WsRpcGroup);
			const result = yield* client
				.SubscribeInputDraft({ key: { session: "unreadable" } })
				.pipe(Stream.runHead, Effect.result);
			expect(result).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "WsRpcError", code: "ownership-lookup-failed" },
			});
		}).pipe(
			Effect.provideService(SessionDirectory, {
				projectOf: (sessionId) =>
					Effect.fail(
						new SessionDirectoryReadError({ sessionId, cause: "unavailable" }),
					),
			}),
			Effect.provide(makeLayer(), { local: true }),
		),
	);
	it.effect("a draft typed in one tab reaches every tab on that session", () =>
		Effect.gen(function* () {
			const { client, subscribe } = yield* open;
			const sql = yield* SqlClient.SqlClient;
			yield* sql`INSERT INTO sessions
				(id, project_id, provider, title, status, created_at, updated_at)
				VALUES ('s1', 'test-project', 'opencode', 'Session 1', 'idle', 1, 1),
				       ('s2', 'test-project', 'opencode', 'Session 2', 'idle', 1, 1)`;
			const tabA = yield* subscribe("s1");
			const tabB = yield* subscribe("s1");
			const elsewhere = yield* subscribe("s2");

			yield* client.SyncInputDraft({
				key: { session: "s1" },
				text: "half a thought",
				originId: "tab-a",
			});

			for (const q of [tabA, tabB])
				expect(yield* Queue.take(q)).toEqual({
					_tag: "draft",
					attachments: [],
					text: "half a thought",
					from: "tab-a",
				});
			expect(Option.isNone(yield* Queue.poll(elsewhere))).toBe(true);
		}).pipe(Effect.provide(makeLayer(), { local: true })),
	);

	it.effect("a cleared draft reaches open tabs as empty text", () =>
		Effect.gen(function* () {
			const { client, subscribe } = yield* open;
			const sql = yield* SqlClient.SqlClient;
			yield* sql`INSERT INTO sessions
				(id, project_id, provider, title, status, created_at, updated_at)
				VALUES ('s1', 'test-project', 'opencode', 'Session', 'idle', 1, 1)`;
			const q = yield* subscribe("s1");

			yield* client.SyncInputDraft({
				key: { session: "s1" },
				text: "",
			});

			expect(yield* Queue.take(q)).toEqual({
				_tag: "draft",
				attachments: [],
				text: "",
			});
		}).pipe(Effect.provide(makeLayer(), { local: true })),
	);

	it.effect("opens with the stored draft before following live changes", () =>
		Effect.gen(function* () {
			const { client, subscribe } = yield* open;
			const sql = yield* SqlClient.SqlClient;
			yield* sql`INSERT INTO sessions
				(id, project_id, provider, title, status, created_at, updated_at)
				VALUES ('s1', 'test-project', 'opencode', 'Session', 'idle', 1, 1)`;
			yield* client.SyncInputDraft({
				key: { session: "s1" },
				text: "typed before the tab subscribed",
			});

			const q = yield* subscribe("s1", "typed before the tab subscribed");

			expect(Option.isNone(yield* Queue.poll(q))).toBe(true);
		}).pipe(Effect.provide(makeLayer(), { local: true })),
	);
});
