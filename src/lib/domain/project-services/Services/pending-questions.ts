import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { QuestionApprovalSchema } from "../../../shared-types.js";
import { normalizeQuestions } from "./approvals-subscription.js";
import { PendingInteractionServiceTag } from "./pending-interaction-service.js";

/** A pending question as its `pending_approvals` row records it. */
export interface PendingQuestion {
	readonly requestId: string;
	readonly delivery?: "async";
	readonly providerProcessId?: string;
	readonly providerRequestId?: string;
	readonly sessionId: string;
	readonly questions: typeof QuestionApprovalSchema.fields.questions.Type;
	readonly toolCallId?: string;
	readonly providerId?: string;
	readonly messageId?: string;
	readonly partId?: string;
	/** A Claude question no process waits on: answered as a follow-up message. */
	readonly recovered?: true;
	readonly timestamp: number;
}

const parseJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Unknown),
);
const decodeQuestions = Schema.decodeUnknownOption(
	QuestionApprovalSchema.fields.questions,
);
const optionalString = Schema.optionalKey(Schema.String);
const decodeFields = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			requestId: Schema.String,
			sessionId: Schema.String,
			timestamp: Schema.Number,
			delivery: Schema.optionalKey(Schema.Literal("async")),
			providerProcessId: optionalString,
			providerRequestId: optionalString,
			toolCallId: optionalString,
			providerId: optionalString,
			messageId: optionalString,
			partId: optionalString,
		}),
	),
);

const toPendingQuestion = (
	row: { input: string; fields: string; owner: string | null },
	live: ReadonlySet<string>,
): PendingQuestion[] => {
	const questions = parseJson(row.input).pipe(
		Option.map(normalizeQuestions),
		Option.flatMap(decodeQuestions),
	);
	const fields = decodeFields(row.fields);
	if (Option.isNone(questions) || Option.isNone(fields)) return [];
	const recovered =
		fields.value.delivery !== "async" &&
		row.owner === "claude" &&
		!live.has(fields.value.requestId);
	return [
		{
			...fields.value,
			questions: questions.value,
			...(recovered ? { recovered: true as const } : {}),
		},
	];
};

/**
 * The pending questions of a session, or the one with an id. `recovered` is
 * derived here: a Claude question whose waiter is gone (a restart, or a turn
 * that ended keeping it) is still answerable, as a follow-up message.
 */
export const readPendingQuestions = (filter: {
	readonly sessionId?: string;
	readonly id?: string;
}) =>
	Effect.gen(function* () {
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		if (Option.isNone(sql)) return [];
		const { sessionId = null, id = null } = filter;
		// json_patch drops the null members, so an absent detail stays absent.
		const rows = yield* sql.value<{
			input: string;
			fields: string;
			owner: string | null;
		}>`SELECT COALESCE(pa.input, '[]') AS input,
				json_patch('{}', json_object(
					'requestId', pa.id, 'sessionId', pa.session_id, 'timestamp', pa.created_at,
					'delivery', json_extract(pa.details, '$.delivery'),
					'providerProcessId', pa.provider_process_id,
					'providerRequestId', pa.provider_request_id,
					'toolCallId', json_extract(pa.details, '$.toolUseId'),
					'providerId', json_extract(pa.details, '$.providerId'),
					'messageId', json_extract(pa.details, '$.messageId'),
					'partId', json_extract(pa.details, '$.partId'))) AS fields,
				COALESCE(json_extract(pa.details, '$.providerId'), s.provider) AS owner
			FROM pending_approvals pa LEFT JOIN sessions s ON s.id = pa.session_id
			WHERE pa.type = 'question' AND pa.status = 'pending'
				AND (${sessionId} IS NULL OR pa.session_id = ${sessionId})
				AND (${id} IS NULL OR pa.id = ${id})
			ORDER BY pa.created_at, pa.rowid`;
		const pending = yield* Effect.serviceOption(PendingInteractionServiceTag);
		const live = Option.isSome(pending)
			? yield* pending.value.liveRequestIds()
			: new Set<string>();
		return rows.flatMap((row) => toPendingQuestion(row, live));
	});
