import { Effect, Schema } from "effect";
import type { StoredEvent } from "../events.js";
import { StoredEventSchema } from "../events.js";

export interface StoredEventRow {
	readonly project_id: string;
	readonly sequence: number;
	readonly event_id: string;
	readonly session_id: string;
	readonly stream_version: number;
	readonly type: string;
	readonly data: string;
	readonly metadata: string;
	readonly provider: string;
	readonly created_at: number;
}

export const decodeStoredEventRow = <E>(
	row: StoredEventRow,
	mapCause: (cause: unknown) => E,
): Effect.Effect<StoredEvent, E> =>
	Effect.gen(function* () {
		const data = yield* Effect.try({
			try: () => JSON.parse(row.data),
			catch: (cause) => mapCause({ field: "data", cause }),
		});
		const metadata = yield* Effect.try({
			try: () => JSON.parse(row.metadata),
			catch: (cause) => mapCause({ field: "metadata", cause }),
		});

		const event = {
			projectId: row.project_id,
			sequence: row.sequence,
			eventId: row.event_id,
			sessionId: row.session_id,
			streamVersion: row.stream_version,
			type: row.type,
			data,
			metadata,
			provider: row.provider,
			createdAt: row.created_at,
		};

		const decoded = yield* Schema.decodeUnknownEffect(StoredEventSchema)(
			event,
		).pipe(Effect.mapError(mapCause));

		if (decoded.type !== "tool.completed") return event as StoredEvent;
		// Events stored before refs carry pageId or previewId; decoding read them into refs.
		const { pageId: _pageId, previewId: _previewId, ...rest } = data;
		const { outcome, refs } = decoded.data;
		return {
			...event,
			data: { ...rest, outcome, ...(refs ? { refs } : {}) },
		} as StoredEvent;
	});
