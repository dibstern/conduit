// MCP webhooks (md2y.6): one daemon owner tells a token's webhook when a session
// the token launched becomes idle, needs_answer or needs_approval. It re-reads
// the session's state on the commits that can change it, as wait does, and POSTs
// each transition once per process, signed with the token's webhook secret.
// Delivery is best-effort and held in memory: a daemon restart drops pending
// retries, and the bus may drop a signal under load, so a webhook is a hint and
// conduit_session_wait the authority.

import {
	Data,
	Duration,
	Effect,
	Layer,
	Option,
	Schedule,
	Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import type { McpToken } from "../../../contracts/mcp-access.js";
import * as Failure from "../../../effect/failure-classification.js";
import { PersistenceStore } from "../../../persistence/effect/live.js";
import {
	readSessionTransition,
	stateReachOf,
} from "../../../session/session-state.js";
import {
	type CommittedSessionEvent,
	SessionEventBusTag,
} from "../../project-services/Services/session-event-bus.js";
import { McpAccess, type McpAccessService } from "../Services/mcp-access.js";
import { sha256, uuidOf } from "../Services/session-orchestration.js";

/** POSTs per event: the first and its retries. */
export const WEBHOOK_ATTEMPTS = 5;
/** The first retry's delay, doubling after each: 1, 2, 4 and 8 seconds. */
export const WEBHOOK_BACKOFF = Duration.seconds(1);
/** How long one POST may take before it counts as failed. */
export const WEBHOOK_TIMEOUT = Duration.seconds(10);

export class WebhookFailed extends Data.TaggedError("WebhookFailed")<{
	readonly reason: string;
}> {}

/** One signed POST: the receiver's HTTP status, or WebhookFailed when none came back. */
export type WebhookPost = (request: {
	readonly url: string;
	readonly body: string;
	readonly signature: string;
}) => Effect.Effect<number, WebhookFailed>;

export const postWebhook: WebhookPost = ({ url, body, signature }) =>
	Effect.tryPromise({
		try: async (interrupted) => {
			const response = await fetch(url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-conduit-signature": signature,
				},
				body,
				signal: AbortSignal.any([
					interrupted,
					AbortSignal.timeout(Duration.toMillis(WEBHOOK_TIMEOUT)),
				]),
			});
			await response.body?.cancel();
			return response.status;
		},
		catch: (error) => new WebhookFailed({ reason: String(error) }),
	});

type Launched = {
	readonly id: string;
	readonly project_id: string;
	readonly title: string;
	readonly launched_by: string;
	readonly created_at: number;
};

type Announcement = { readonly eventId: string; readonly body: string };

/** Sessions a chunk of commits can move: by their own events, or as an ancestor of a prompted session. */
const reachOf = (events: readonly CommittedSessionEvent[]) => {
	const own = new Set<string>();
	const lineage = new Set<string>();
	for (const { sessionId, type } of events) {
		const reach = stateReachOf(type);
		if (reach === "session") own.add(sessionId);
		if (reach === "lineage") lineage.add(sessionId);
	}
	return { own: [...own], lineage: [...lineage] };
};

/** Sessions a webhook token launched, without notify: false, among those a chunk of commits can change. */
const readLaunched = (
	names: readonly string[],
	own: readonly string[],
	lineage: readonly string[],
) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql<Launched>`
			WITH RECURSIVE line(id) AS (
				SELECT value FROM json_each(${JSON.stringify(lineage)})
				UNION SELECT s.parent_id FROM sessions s JOIN line l ON s.id = l.id
				WHERE s.parent_id IS NOT NULL
			)
			SELECT s.id, s.project_id, s.title, s.launched_by, s.created_at FROM sessions s
			WHERE s.launched_by IN (SELECT value FROM json_each(${JSON.stringify(names)}))
				AND (s.id IN (SELECT value FROM json_each(${JSON.stringify(own)}))
					OR s.id IN (SELECT id FROM line))
				AND NOT EXISTS (
					SELECT 1 FROM events e
					WHERE e.session_id = s.id AND e.type = 'session.created'
						AND json_valid(e.data) AND json_extract(e.data, '$.notify') = 0
				)`,
	);

/** The POST for the state the session entered, or undefined outside idle, needs_answer and needs_approval. */
const announcementOf = (session: Launched, token: string) =>
	Effect.map(
		readSessionTransition(session.id),
		(transition): Announcement | undefined => {
			if (transition?.entered === undefined) return undefined;
			const { state: kind, runOutcome } = transition.read;
			// The same transition always gets the same id, across retries and restarts.
			const eventId = uuidOf(
				sha256(`${session.id}\0${kind}\0${transition.entered}`),
			);
			const body = JSON.stringify({
				eventId,
				kind,
				sessionId: session.id,
				projectSlug: session.project_id,
				token,
				...(kind === "idle" && { runOutcome }),
				title: session.title,
			});
			return { eventId, body };
		},
	);

/** The POSTs a chunk of commits calls for, each with the webhook token it goes to. */
const announcementsFor = (
	access: McpAccessService,
	events: readonly CommittedSessionEvent[],
) =>
	Effect.gen(function* () {
		const { own, lineage } = reachOf(events);
		const due: { token: McpToken; announcement: Announcement }[] = [];
		if (own.length + lineage.length === 0) return due;
		const tokens = (yield* access.list).filter(
			({ webhookUrl }) => webhookUrl !== undefined,
		);
		if (tokens.length === 0) return due;
		const names = tokens.map(({ name }) => name);
		for (const session of yield* readLaunched(names, own, lineage)) {
			// A same-named token minted after the session did not launch it.
			const token = tokens.find(
				({ name, createdAt }) =>
					name === session.launched_by && createdAt <= session.created_at,
			);
			if (!token) continue;
			const announcement = yield* announcementOf(session, token.name);
			if (announcement) due.push({ token, announcement });
		}
		return due;
	});

/** Same id, same body on every attempt; a revoked token or removed webhook ends them. */
const deliver = (
	access: McpAccessService,
	post: WebhookPost,
	token: McpToken,
	{ eventId, body }: Announcement,
) =>
	Effect.gen(function* () {
		const signed = yield* access.signWebhook(token, body);
		if (Option.isNone(signed)) return;
		const status = yield* post({ ...signed.value, body });
		if (status < 200 || status >= 300)
			return yield* new WebhookFailed({ reason: `HTTP ${status}` });
	}).pipe(
		Effect.retry({
			times: WEBHOOK_ATTEMPTS - 1,
			schedule: Schedule.exponential(WEBHOOK_BACKOFF),
		}),
		Effect.catch(({ reason }) =>
			Effect.logWarning("MCP webhook not delivered", {
				token: token.name,
				eventId,
				reason,
			}),
		),
	);

/** The webhook owner, with its HTTP sender as the seam. */
export const makeMcpWebhooksLive = (post: WebhookPost = postWebhook) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const bus = yield* SessionEventBusTag;
			const access = yield* McpAccess;
			const store = yield* PersistenceStore;
			const scope = yield* Effect.scope;
			const sent = new Set<string>();

			// Deliveries run in the layer's scope, so ingestion never waits on them
			// and daemon shutdown interrupts them, aborting any POST in flight.
			const notice = (events: readonly CommittedSessionEvent[]) =>
				Effect.gen(function* () {
					for (const due of yield* announcementsFor(access, events)) {
						if (sent.has(due.announcement.eventId)) continue;
						sent.add(due.announcement.eventId);
						yield* Effect.forkIn(
							deliver(access, post, due.token, due.announcement),
							scope,
						);
					}
				}).pipe(
					Effect.provide(store),
					Effect.catchCause((cause) =>
						Failure.isInterruptedOnly(cause)
							? Effect.failCause(cause)
							: Effect.logWarning(
									"MCP webhook read failed",
									Failure.renderCause(cause),
								),
					),
				);

			yield* (yield* bus.subscribe()).pipe(
				Stream.chunks,
				Stream.runForEach(notice),
				Effect.forkIn(scope),
			);
		}),
	);

export const McpWebhooksLive = makeMcpWebhooksLive();
