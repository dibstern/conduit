// All database operations are Effect programs using @effect/sql template literal queries.

import { Context, Data, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { PersistenceProjectTag } from "../../domain/persistence/Services/persistence-service.js";
import type { CanonicalEvent, StoredEvent } from "../events.js";
import { CanonicalEventSchema } from "../events.js";
import { bindEventStoreEffect } from "./bind-event-store-effect.js";
import {
	decodeStoredEventRow,
	type StoredEventRow,
} from "./stored-event-row.js";

export class EventStoreError extends Data.TaggedError("EventStoreError")<{
	readonly operation: string;
	readonly cause: unknown;
	readonly sessionId?: string;
	readonly projectId?: string;
	readonly ownerProjectId?: string;
}> {}

const DEFAULT_READ_LIMIT = 1000;
// 9 bound values a row stays far below SQLite's 32766-variable limit.
const APPEND_CHUNK_ROWS = 500;

/** OpenCode asks are deduplicated by request id rather than event id. */
const openCodeRequestId = (event: CanonicalEvent): string | undefined =>
	event.provider === "opencode" &&
	event.metadata.source !== "conduit.control-reconciliation" &&
	(event.type === "permission.asked" || event.type === "question.asked")
		? event.data.id
		: undefined;

const isOpenCodeSeed = (event: CanonicalEvent): boolean =>
	event.type === "session.created" &&
	event.provider === "opencode" &&
	event.eventId === `evt_opencode_session_created_${event.sessionId}`;

// Re-projecting a child seed would reset a renamed title. OpenCode
// seeds still return their stored row for projection recovery.
const skipIfStored = (event: CanonicalEvent): boolean =>
	event.type === "message.snapshot" ||
	(event.type === "session.created" &&
		event.provider === "claude" &&
		event.data.parentId !== undefined) ||
	(event.type === "session.compaction" &&
		event.provider === "opencode" &&
		event.data.state === "completed");

/** Plain events need no identity check, so they are inserted in chunks. */
const isPlainAppend = (event: CanonicalEvent): boolean =>
	!skipIfStored(event) &&
	openCodeRequestId(event) === undefined &&
	!isOpenCodeSeed(event);

const explicitClaimError = (
	sessionId: string,
	ownerProjectId: string | null | undefined,
	projectId: string,
): EventStoreError | undefined => {
	if (!projectId.trim())
		return new EventStoreError({
			operation: "appendOwnership",
			sessionId,
			projectId,
			cause: "An explicit project id must be non-empty",
		});
	// An unstamped row (NULL or '') can only be claimed explicitly.
	if (ownerProjectId && ownerProjectId !== projectId)
		return new EventStoreError({
			operation: "appendOwnership",
			sessionId,
			projectId,
			ownerProjectId,
			cause: `Project ${projectId} cannot append to session ${sessionId} owned by project ${ownerProjectId}`,
		});
	return undefined;
};

type OwnedEvent = {
	readonly event: CanonicalEvent;
	readonly projectId: string;
};

export interface UnboundEventStoreEffect {
	readonly append: (
		event: CanonicalEvent,
		projectId?: string,
	) => Effect.Effect<StoredEvent, EventStoreError | SqlError>;

	readonly appendBatch: (
		events: readonly CanonicalEvent[],
		projectId?: string,
	) => Effect.Effect<readonly StoredEvent[], EventStoreError | SqlError>;

	readonly readFromSequence: (
		afterSequence: number,
		limit?: number,
	) => Effect.Effect<readonly StoredEvent[], EventStoreError | SqlError>;

	readonly readBySession: (
		sessionId: string,
		fromSequence?: number,
		limit?: number,
	) => Effect.Effect<readonly StoredEvent[], EventStoreError | SqlError>;

	readonly readAllBySession: (
		sessionId: string,
		fromSequence?: number,
	) => Effect.Effect<readonly StoredEvent[], EventStoreError | SqlError>;

	readonly getNextStreamVersion: (
		sessionId: string,
	) => Effect.Effect<number, EventStoreError | SqlError>;
}

export interface EventStoreEffect extends UnboundEventStoreEffect {
	readonly projectId: string;
}

export class UnboundEventStoreEffectTag extends Context.Service<
	UnboundEventStoreEffectTag,
	UnboundEventStoreEffect
>()("UnboundEventStoreEffect") {}

export class EventStoreEffectTag extends Context.Service<
	EventStoreEffectTag,
	EventStoreEffect
>()("EventStoreEffect") {}

const decodeEventStoreRow = (
	row: StoredEventRow,
): Effect.Effect<StoredEvent, EventStoreError> =>
	decodeStoredEventRow(
		row,
		(cause) =>
			new EventStoreError({ operation: "decodeStoredEventRow", cause }),
	);

export const validateCanonicalEvent = (
	event: CanonicalEvent,
): Effect.Effect<void, EventStoreError> =>
	Schema.decodeUnknownEffect(CanonicalEventSchema)(event).pipe(
		Effect.asVoid,
		Effect.mapError(
			(cause) =>
				new EventStoreError({ operation: "validateCanonicalEvent", cause }),
		),
	);

export const makeUnboundEventStoreEffect = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const resolveSessionProject = (sessionId: string, projectId?: string) =>
		Effect.gen(function* () {
			const [session] = yield* sql<{ project_id: string | null }>`
				SELECT project_id FROM sessions WHERE id = ${sessionId}`;
			const owner = session?.project_id;
			const refused =
				projectId === undefined
					? undefined
					: explicitClaimError(sessionId, owner, projectId);
			if (refused) return yield* refused;
			const resolved = owner || projectId;
			if (!resolved)
				return yield* new EventStoreError({
					operation: "appendOwnership",
					sessionId,
					cause: `Session ${sessionId} has no project; creation requires an explicit project id`,
				});
			return resolved;
		});

	const getNextStreamVersion = (
		sessionId: string,
	): Effect.Effect<number, EventStoreError | SqlError> =>
		Effect.gen(function* () {
			const rows = yield* sql<{
				next_version: number | null;
			}>`SELECT MAX(stream_version) + 1 as next_version FROM events WHERE session_id = ${sessionId}`;
			return rows[0]?.next_version ?? 0;
		}).pipe(
			Effect.mapError((e) =>
				e instanceof EventStoreError
					? e
					: new EventStoreError({
							operation: "getNextStreamVersion",
							cause: e,
						}),
			),
		);

	// The stored row an insert skipped: the original ask, even when it predates
	// request deduplication, or the durable seed so a failed projection can retry.
	const existingRow = (
		event: CanonicalEvent,
		requestId: string | undefined,
	): Effect.Effect<readonly StoredEventRow[], SqlError> => {
		if (requestId !== undefined)
			return sql<StoredEventRow>`
				SELECT project_id, sequence, event_id, session_id, stream_version,
					type, data, metadata, provider, created_at
				FROM events
				WHERE session_id = ${event.sessionId}
					AND provider = ${event.provider} AND type = ${event.type}
					AND json_extract(data, '$.id') = ${requestId}
				ORDER BY sequence LIMIT 1`;
		if (isOpenCodeSeed(event))
			return sql<StoredEventRow>`
				SELECT project_id, sequence, event_id, session_id, stream_version,
					type, data, metadata, provider, created_at
				FROM events
				WHERE event_id = ${event.eventId}`;
		return Effect.succeed([]);
	};

	const appendInCurrentTransaction = (
		event: CanonicalEvent,
		projectId: string,
	): Effect.Effect<
		{ readonly stored: StoredEvent; readonly duplicateAsk: boolean },
		EventStoreError | SqlError
	> =>
		Effect.gen(function* () {
			yield* validateCanonicalEvent(event);

			const requestId = openCodeRequestId(event);
			const requestKey = requestId ?? null;

			// Check request identity in the first write statement so independent
			// SQLite connections cannot race a read snapshot into a write upgrade.
			// MAX stays in its own subquery: as an aggregate under HAVING it loses
			// SQLite's index lookup and scans the whole session on every append.
			const rows = yield* sql<StoredEventRow>`
				${sql.literal(isOpenCodeSeed(event) ? "INSERT OR IGNORE" : "INSERT")} INTO events (
					project_id, event_id, session_id, stream_version, type, data, metadata, provider, created_at
				)
				SELECT
					${projectId},
					${event.eventId},
					${event.sessionId},
					(SELECT COALESCE(MAX(stream_version) + 1, 0) FROM events WHERE session_id = ${event.sessionId}),
					${event.type},
					${JSON.stringify(event.data)},
					${JSON.stringify(event.metadata)},
					${event.provider},
					${event.createdAt}
				WHERE ${requestKey} IS NULL OR NOT EXISTS (
					SELECT 1 FROM events
					WHERE session_id = ${event.sessionId}
						AND provider = ${event.provider} AND type = ${event.type}
						AND json_extract(data, '$.id') = ${requestKey}
				)
				RETURNING
					project_id, sequence, event_id, session_id, stream_version,
					type, data, metadata, provider, created_at`;

			const duplicateAsk = rows.length === 0 && requestId !== undefined;
			const [row] =
				rows.length > 0 ? rows : yield* existingRow(event, requestId);
			if (!row) {
				return yield* new EventStoreError({
					operation: "append",
					cause: "INSERT RETURNING produced no rows",
				});
			}

			const stored = yield* decodeEventStoreRow(row);
			return { stored, duplicateAsk };
		}).pipe(
			Effect.mapError((e) =>
				e instanceof EventStoreError
					? e
					: new EventStoreError({ operation: "append", cause: e }),
			),
		);

	const append = (
		event: CanonicalEvent,
		explicitProjectId?: string,
	): Effect.Effect<StoredEvent, EventStoreError | SqlError> =>
		sql.withTransaction(
			Effect.gen(function* () {
				// Take the writer slot before reading ownership to avoid upgrading
				// a stale read snapshot after another connection commits.
				yield* sql`UPDATE sessions SET project_id = project_id WHERE 0`;
				const projectId = yield* resolveSessionProject(
					event.sessionId,
					explicitProjectId,
				);
				return (yield* appendInCurrentTransaction(event, projectId)).stored;
			}),
		);

	const resolveProjects = (
		events: readonly CanonicalEvent[],
		explicitProjectId: string | undefined,
	) =>
		Effect.gen(function* () {
			const projects = new Map<string, string>();
			const owned: OwnedEvent[] = [];
			for (const event of events) {
				const projectId =
					projects.get(event.sessionId) ??
					(yield* resolveSessionProject(event.sessionId, explicitProjectId));
				projects.set(event.sessionId, projectId);
				owned.push({ event, projectId });
			}
			return owned;
		});

	// The writer slot is held, so these versions cannot race another connection.
	const insertRows = (
		chunk: readonly OwnedEvent[],
		nextVersions: Map<string, number>,
	) =>
		Effect.gen(function* () {
			if (chunk.length === 0) return [];
			const rows = [];
			for (const { event, projectId } of chunk) {
				const version =
					nextVersions.get(event.sessionId) ??
					(yield* getNextStreamVersion(event.sessionId));
				nextVersions.set(event.sessionId, version + 1);
				rows.push({
					project_id: projectId,
					event_id: event.eventId,
					session_id: event.sessionId,
					stream_version: version,
					type: event.type,
					data: JSON.stringify(event.data),
					metadata: JSON.stringify(event.metadata),
					provider: event.provider,
					created_at: event.createdAt,
				});
			}
			const inserted = yield* sql<StoredEventRow>`
				INSERT INTO events ${sql.insert(rows)}
				RETURNING
					project_id, sequence, event_id, session_id, stream_version,
					type, data, metadata, provider, created_at`.pipe(
				Effect.mapError(
					(cause) => new EventStoreError({ operation: "append", cause }),
				),
			);
			// RETURNING order is unspecified; sequence follows VALUES order.
			const stored: StoredEvent[] = [];
			for (const row of [...inserted].sort((a, b) => a.sequence - b.sequence))
				stored.push(yield* decodeEventStoreRow(row));
			return stored;
		});

	const appendOne = (
		{ event, projectId }: OwnedEvent,
		nextVersions: Map<string, number>,
	) =>
		Effect.gen(function* () {
			if (skipIfStored(event)) {
				const existing = yield* sql<{ sequence: number }>`
					SELECT sequence FROM events WHERE event_id = ${event.eventId}`;
				if (existing.length > 0) return [];
			}
			const { stored, duplicateAsk } = yield* appendInCurrentTransaction(
				event,
				projectId,
			);
			nextVersions.delete(event.sessionId);
			// Recovery must not project an already stored ask again.
			return duplicateAsk ? [] : [stored];
		});

	const appendBatch = (
		events: readonly CanonicalEvent[],
		explicitProjectId?: string,
	): Effect.Effect<readonly StoredEvent[], EventStoreError | SqlError> => {
		if (events.length === 0) return Effect.succeed([]);

		return sql.withTransaction(
			Effect.gen(function* () {
				yield* sql`UPDATE sessions SET project_id = project_id WHERE 0`;
				const owned = yield* resolveProjects(events, explicitProjectId);
				const results: StoredEvent[] = [];
				// Plain events are inserted many rows per statement: inside a caller's
				// transaction each statement runs in a savepoint, where a one-row
				// insert costs several times the row itself.
				const nextVersions = new Map<string, number>();
				let pending: OwnedEvent[] = [];
				const flush = Effect.gen(function* () {
					results.push(...(yield* insertRows(pending, nextVersions)));
					pending = [];
				});
				for (const entry of owned) {
					if (isPlainAppend(entry.event)) {
						yield* validateCanonicalEvent(entry.event);
						pending.push(entry);
						if (pending.length === APPEND_CHUNK_ROWS) yield* flush;
						continue;
					}
					yield* flush;
					results.push(...(yield* appendOne(entry, nextVersions)));
				}
				yield* flush;
				return results;
			}),
		);
	};

	const readFromSequence = (
		afterSequence: number,
		limit?: number,
	): Effect.Effect<readonly StoredEvent[], EventStoreError | SqlError> =>
		Effect.gen(function* () {
			const effectiveLimit = limit ?? DEFAULT_READ_LIMIT;
			const rows = yield* sql<StoredEventRow>`
					SELECT project_id, sequence, event_id, session_id, stream_version,
						type, data, metadata, provider, created_at
					FROM events
					WHERE sequence > ${afterSequence}
					ORDER BY sequence ASC
					LIMIT ${effectiveLimit}`;
			return yield* Effect.forEach(rows, decodeEventStoreRow);
		}).pipe(
			Effect.mapError((e) =>
				e instanceof EventStoreError
					? e
					: new EventStoreError({ operation: "readFromSequence", cause: e }),
			),
		);

	const readBySession = (
		sessionId: string,
		fromSequence?: number,
		limit?: number,
	): Effect.Effect<readonly StoredEvent[], EventStoreError | SqlError> =>
		Effect.gen(function* () {
			const afterSeq = fromSequence ?? 0;
			if (limit != null) {
				const rows = yield* sql<StoredEventRow>`
						SELECT project_id, sequence, event_id, session_id, stream_version,
							type, data, metadata, provider, created_at
						FROM events
						WHERE session_id = ${sessionId} AND sequence > ${afterSeq}
						ORDER BY sequence ASC
						LIMIT ${limit}`;
				return yield* Effect.forEach(rows, decodeEventStoreRow);
			}
			const rows = yield* sql<StoredEventRow>`
					SELECT project_id, sequence, event_id, session_id, stream_version,
						type, data, metadata, provider, created_at
					FROM events
					WHERE session_id = ${sessionId} AND sequence > ${afterSeq}
					ORDER BY sequence ASC`;
			return yield* Effect.forEach(rows, decodeEventStoreRow);
		}).pipe(
			Effect.mapError((e) =>
				e instanceof EventStoreError
					? e
					: new EventStoreError({ operation: "readBySession", cause: e }),
			),
		);

	const readAllBySession = (
		sessionId: string,
		fromSequence?: number,
	): Effect.Effect<readonly StoredEvent[], EventStoreError | SqlError> =>
		readBySession(sessionId, fromSequence, undefined);

	return {
		append,
		appendBatch,
		readFromSequence,
		readBySession,
		readAllBySession,
		getNextStreamVersion,
	} satisfies UnboundEventStoreEffect;
});

export const makeEventStoreEffect = Effect.gen(function* () {
	const { projectId } = yield* PersistenceProjectTag;
	return bindEventStoreEffect(yield* makeUnboundEventStoreEffect, projectId);
});
