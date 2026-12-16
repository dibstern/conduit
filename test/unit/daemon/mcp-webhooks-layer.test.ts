// Failure modes (md2y epic 13-15, written before the notifier):
// 13. A webhook fires for a session the token did not launch: another token's,
//     a session-launched one, a browser one, or one an earlier token of the same
//     name launched; or for a token with no webhook, or a launch with
//     notify: false.
// 14. One transition produces two event ids, or one id twice: a later commit
//     re-reads the same state and POSTs again; a retry gets a new id or body; a
//     new Run's idle reuses the last one's id, so the receiver drops it. Retries
//     never stop, or continue after the token is revoked. A child's question
//     never reaches the launched parent as needs_answer.
// 15. The signature is not HMAC-SHA256 of the exact body bytes with the webhook
//     secret, or the secret appears in the body.

import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import {
	makeMcpWebhooksLive,
	WEBHOOK_ATTEMPTS,
	type WebhookPost,
} from "../../../src/lib/domain/daemon/Layers/mcp-webhooks-layer.js";
import {
	McpAccess,
	makeMcpAccess,
} from "../../../src/lib/domain/daemon/Services/mcp-access.js";
import { SessionEventBusLive } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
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
import { activeRunEvents } from "../../helpers/ledger-tasks.js";

type Posted = Parameters<WebhookPost>[0];

/** A fake receiver answering each POST with the next scripted status, then 200. */
const receiver = (statuses: number[] = []) => {
	const posted: Posted[] = [];
	const post: WebhookPost = (request) =>
		Effect.sync(() => {
			posted.push(request);
			return statuses.shift() ?? 200;
		});
	return { posted, post };
};

const webhooks = (post: WebhookPost) => {
	const dir = mkdtempSync(join(tmpdir(), "conduit-mcp-webhooks-"));
	const base = Layer.mergeAll(
		makePersistenceEffectLayer(
			":memory:",
			"project-a",
			undefined,
			SessionEventBusLive,
		),
		SessionEventBusLive,
		Layer.effect(McpAccess, makeMcpAccess(dir)),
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
	return makeMcpWebhooksLive(post).pipe(
		Layer.provide(store),
		Layer.provideMerge(base),
	);
};

const commit = (events: readonly CanonicalEvent[]) =>
	Effect.flatMap(makeCommitAndSignal, (commitAndSignal) =>
		commitAndSignal(events),
	);

const mint = (name: string, webhookUrl?: string) =>
	Effect.flatMap(McpAccess, (access) =>
		access.create({
			name,
			access: "drive",
			ceiling: "auto",
			...(webhookUrl === undefined ? {} : { webhookUrl }),
		}),
	);

const created = (
	sessionId: string,
	launch: { launchedBy?: string; notify?: boolean; parentId?: string } = {},
	createdAt?: number,
) =>
	canonicalEvent(
		"session.created",
		sessionId,
		{
			sessionId,
			title: `Title of ${sessionId}`,
			provider: "claude",
			...launch,
		},
		{ provider: "claude", ...(createdAt === undefined ? {} : { createdAt }) },
	);
/** One input's Run, from admission to its end. */
const ran = (sessionId: string, inputId: string) => [
	...activeRunEvents(sessionId, inputId),
	canonicalEvent(
		"turn.completed",
		sessionId,
		{ messageId: "" },
		{ provider: "claude", metadata: { runId: `${inputId}-run` } },
	),
];
const asked = (sessionId: string, id: string) =>
	canonicalEvent("question.asked", sessionId, {
		id,
		sessionId,
		questions: [
			{
				question: "Continue?",
				header: "Runner",
				options: [{ label: "Continue", description: "Continue the turn" }],
				multiSelect: false,
			},
		],
	});
const approval = (sessionId: string, id: string) =>
	canonicalEvent("permission.asked", sessionId, {
		id,
		sessionId,
		toolName: "Bash",
		input: {},
	});

/** One step: real time for commits to reach the notifier, and a test-clock second for backoffs. */
const step = Effect.andThen(
	TestClock.withLive(Effect.sleep("10 millis")),
	TestClock.adjust("1 second"),
);
/** Steps until `done`, giving up after 500. */
const until = (done: () => boolean) =>
	Effect.gen(function* () {
		for (let count = 0; count < 500 && !done(); count++) yield* step;
	});
/** Steps through 40 test-clock seconds, past every retry's backoff. */
const elapse = Effect.repeat(step, { times: 39 });

const bodyOf = ({ body }: Posted) =>
	JSON.parse(body) as Record<string, unknown>;

describe("MCP webhooks layer", () => {
	it.effect(
		"posts only for sessions a webhook token launched with notify, to that token's webhook (13)",
		() => {
			const { posted, post } = receiver();
			return Effect.gen(function* () {
				yield* mint("bot", "http://hooks.test/bot");
				yield* mint("other", "http://hooks.test/other");
				yield* mint("plain");
				yield* mint("old", "http://hooks.test/old");
				const access = yield* McpAccess;
				yield* access.revoke("old");
				yield* TestClock.adjust("1 second");
				// The new "old" was minted after s_old; the revoked one launched it.
				yield* mint("old", "http://hooks.test/old");
				yield* commit([
					created("s_plain", { launchedBy: "plain" }),
					...ran("s_plain", "u1"),
					created("s_child_of_bot", { launchedBy: "s_bot" }),
					...ran("s_child_of_bot", "u1"),
					created("s_browser"),
					...ran("s_browser", "u1"),
					created("s_quiet", { launchedBy: "bot", notify: false }),
					...ran("s_quiet", "u1"),
					created("s_old", { launchedBy: "old" }, 1),
					...ran("s_old", "u1"),
				]);
				yield* commit([
					created("s_other", { launchedBy: "other" }),
					...ran("s_other", "u1"),
					created("s_bot", { launchedBy: "bot" }),
					...ran("s_bot", "u1"),
				]);
				yield* until(() => posted.length >= 2);
				yield* elapse;
				expect(
					posted
						.map((request) => ({
							url: request.url,
							...bodyOf(request),
						}))
						.sort((a, b) => a.url.localeCompare(b.url)),
				).toMatchObject([
					{
						url: "http://hooks.test/bot",
						kind: "idle",
						sessionId: "s_bot",
						token: "bot",
					},
					{
						url: "http://hooks.test/other",
						kind: "idle",
						sessionId: "s_other",
						token: "other",
					},
				]);
			}).pipe(Effect.provide(webhooks(post)));
		},
	);

	it.effect(
		"posts each transition once under one id, and a new Run or prompt under a new one (14)",
		() => {
			const { posted, post } = receiver();
			return Effect.gen(function* () {
				yield* mint("bot", "http://hooks.test/bot");
				yield* commit([
					created("s1", { launchedBy: "bot" }),
					...ran("s1", "u1"),
				]);
				yield* until(() => posted.length >= 1);
				// More commits re-read the same idle state.
				yield* commit([
					canonicalEvent("session.renamed", "s1", {
						sessionId: "s1",
						title: "Renamed",
					}),
				]);
				yield* commit([
					canonicalEvent("message.created", "s1", {
						messageId: "msg_1",
						role: "assistant",
						sessionId: "s1",
					}),
				]);
				yield* elapse;
				expect(posted).toHaveLength(1);

				yield* commit(ran("s1", "u2"));
				yield* until(() => posted.length >= 2);
				yield* commit([approval("s1", "per_1")]);
				yield* until(() => posted.length >= 3);
				// Back to u2's idle: its id was sent already.
				yield* commit([
					canonicalEvent("permission.resolved", "s1", {
						id: "per_1",
						decision: "once",
					}),
				]);
				yield* commit([
					created("s1_child", { parentId: "s1" }),
					asked("s1_child", "que_1"),
				]);
				yield* until(() => posted.length >= 4);
				yield* elapse;

				const bodies = posted.map(bodyOf);
				expect(bodies).toMatchObject([
					{ kind: "idle", sessionId: "s1", runOutcome: "completed" },
					{ kind: "idle", sessionId: "s1", runOutcome: "completed" },
					{ kind: "needs_approval", sessionId: "s1" },
					{ kind: "needs_answer", sessionId: "s1" },
				]);
				expect(bodies[2]).not.toHaveProperty("runOutcome");
				expect(new Set(bodies.map(({ eventId }) => eventId)).size).toBe(4);
				for (const { eventId } of bodies)
					expect(eventId).toMatch(
						/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
					);
			}).pipe(Effect.provide(webhooks(post)));
		},
	);

	it.effect(
		"retries a failed POST with the same id, body and signature",
		() => {
			const { posted, post } = receiver([500, 503]);
			return Effect.gen(function* () {
				yield* mint("bot", "http://hooks.test/bot");
				yield* commit([
					created("s1", { launchedBy: "bot" }),
					...ran("s1", "u1"),
				]);
				yield* until(() => posted.length >= 3);
				yield* elapse;
				expect(posted).toHaveLength(3);
				expect(
					new Set(posted.map((request) => JSON.stringify(request))).size,
				).toBe(1);
			}).pipe(Effect.provide(webhooks(post)));
		},
	);

	it.effect("gives up after WEBHOOK_ATTEMPTS POSTs", () => {
		const { posted, post } = receiver(Array.from({ length: 20 }, () => 502));
		return Effect.gen(function* () {
			yield* mint("bot", "http://hooks.test/bot");
			yield* commit([created("s1", { launchedBy: "bot" }), ...ran("s1", "u1")]);
			yield* until(() => posted.length >= WEBHOOK_ATTEMPTS);
			yield* elapse;
			expect(posted).toHaveLength(WEBHOOK_ATTEMPTS);
		}).pipe(Effect.provide(webhooks(post)));
	});

	it.effect("stops retrying once the token is revoked", () => {
		const { posted, post } = receiver(Array.from({ length: 20 }, () => 500));
		return Effect.gen(function* () {
			yield* mint("bot", "http://hooks.test/bot");
			yield* commit([created("s1", { launchedBy: "bot" }), ...ran("s1", "u1")]);
			yield* TestClock.withLive(
				Effect.gen(function* () {
					while (posted.length === 0) yield* Effect.sleep("10 millis");
				}),
			);
			yield* (yield* McpAccess).revoke("bot");
			yield* elapse;
			expect(posted).toHaveLength(1);
		}).pipe(Effect.provide(webhooks(post)));
	});

	it.effect(
		"signs the exact body with the webhook secret and never puts a secret in it (15)",
		() => {
			const { posted, post } = receiver();
			return Effect.gen(function* () {
				const { token, webhookSecret } = yield* mint(
					"bot",
					"http://hooks.test/bot",
				);
				if (webhookSecret === undefined) throw new Error("no webhook secret");
				yield* commit([
					created("s1", { launchedBy: "bot" }),
					...ran("s1", "u1"),
				]);
				yield* until(() => posted.length >= 1);
				const [request] = posted;
				if (!request) throw new Error("no POST");
				expect(request.signature).toBe(
					`sha256=${createHmac("sha256", webhookSecret).update(request.body).digest("hex")}`,
				);
				expect(request.body).not.toContain(webhookSecret);
				expect(request.body).not.toContain(token);
				expect(bodyOf(request)).toEqual({
					eventId: expect.any(String),
					kind: "idle",
					sessionId: "s1",
					projectSlug: "project-a",
					token: "bot",
					runOutcome: "completed",
					title: "Title of s1",
				});
			}).pipe(Effect.provide(webhooks(post)));
		},
	);
});
