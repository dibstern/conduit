// Approvals Subscription (ni8.9)
// The concrete SubscriptionSource for the pending permission requests and
// questions of every session in a project. It replaces the permission_request,
// permission_resolved, ask_user, ask_user_resolved and ask_user_error pushes:
// the card a browser shows is now a row in `pending_approvals`, and its
// resolution is that row leaving the pending set.
//
// Scope is the project, as for the shell. The browser shows approvals from
// sessions it is not viewing (the attention banner) and a subagent's approvals
// inline in its parent, so a per-session scope would drop cases the UI handles.
//
// The approval projector stamps each row with the read-model version it moved
// at, so a live window is `WHERE version in (after, through]`: an asked row is
// an upsert, a resolved one a removal. Resume is a REBASE, like the shell's:
// the pending set is a handful of rows, and a session delete cascades its
// approvals away without leaving a version to find. That one case comes off the
// advance (`removedSessionIds`), mapped back to approval ids through the
// approvals this subscription has announced. Those are tracked from the
// envelopes it is sent, so the read stays pure and every device shares one
// window read (y7eo.15).

import { Effect, Option, Schema, Stream } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import {
	advanceTouchesScope,
	type ReadModelAdvance,
} from "../../../contracts/read-model-advance.js";
import {
	type ReadQueryEffectError,
	ReadQueryEffectTag,
	type SessionScope,
} from "../../../persistence/effect/read-query-effect.js";
import type { PendingApprovalRow } from "../../../persistence/read-model-types.js";
import { type Approval, ApprovalSchema } from "../../../shared-types.js";
import { PersistenceProjectTag } from "../../persistence/Services/persistence-service.js";
import { type Envelope, stream } from "./read-model-subscription.js";
import { SessionEventBusTag } from "./session-event-bus.js";

export type ApprovalsSubscriptionError = ReadQueryEffectError | SqlError;

const decodeApproval = Schema.decodeUnknownOption(ApprovalSchema);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const parseJson = (text: string | null): unknown => {
	if (text === null) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

// Claude records questions in the browser's shape; OpenCode records its own,
// which says `multiple` and leaves `custom` to default on (see
// mapQuestionFields in bridges/question-bridge.ts).
export const normalizeQuestions = (raw: unknown): unknown =>
	Array.isArray(raw)
		? raw.map((question: unknown) =>
				isRecord(question)
					? {
							question: question["question"] ?? "",
							header: question["header"] ?? "",
							options: Array.isArray(question["options"])
								? question["options"]
								: [],
							multiSelect:
								question["multiSelect"] ?? question["multiple"] ?? false,
							custom: question["custom"] ?? true,
							...(question["isOther"] != null && {
								isOther: question["isOther"],
							}),
							...(question["isSecret"] != null && {
								isSecret: question["isSecret"],
							}),
						}
					: question,
			)
		: raw;

/** A row as the browser's card needs it, or nothing if the row cannot make one. */
const toApproval = (row: PendingApprovalRow): Approval | undefined => {
	const input = parseJson(row.input);
	const details = parseJson(row.details);
	const base =
		row.type === "permission"
			? {
					_tag: "permission",
					sessionId: row.session_id,
					requestId: row.id,
					toolName: row.tool_name ?? "",
					toolInput: isRecord(input) ? input : {},
				}
			: {
					_tag: "question",
					sessionId: row.session_id,
					toolId: row.id,
					questions: normalizeQuestions(input),
				};
	// A card without its extras beats no card at all.
	return decodeApproval({
		...(isRecord(details) ? details : {}),
		...base,
	}).pipe(
		Option.orElse(() => decodeApproval(base)),
		Option.getOrUndefined,
	);
};

/** The id a `remove` names an approval by: its pending_approvals row id. */
export const approvalId = (approval: Approval): string =>
	approval._tag === "permission" ? approval.requestId : approval.toolId;

/**
 * Subscribe to the project's pending approvals: the pending set, a
 * `synchronized` boundary, then upserts as approvals are raised and removes as
 * they are resolved or their session is deleted. Removal ids are the item's
 * requestId (permission) or toolId (question).
 */
export const subscribeApprovals = (
	options: { readonly resumeFromSequence?: number } = {},
): Stream.Stream<
	Envelope<Approval>,
	ApprovalsSubscriptionError,
	ReadQueryEffectTag | SessionEventBusTag | PersistenceProjectTag
> =>
	Stream.unwrap(
		Effect.map(PersistenceProjectTag, ({ projectId }) => {
			const scope: SessionScope = { projectIds: [projectId] };
			return followApprovals({
				projectIds: Effect.succeed(scope.projectIds),
				touches: (advance) => advanceTouchesScope(advance, scope),
				shareKey: `approvals/${projectId}`,
				resumeFromSequence: options.resumeFromSequence,
			});
		}),
	);

/**
 * The same feed over every project the daemon holds, read afresh for each
 * window so a project added later is covered (82tn.12: ask alerts).
 */
export const subscribeEveryProjectApprovals = (
	projectIds: Effect.Effect<readonly string[]>,
): Stream.Stream<
	Envelope<Approval>,
	ApprovalsSubscriptionError,
	ReadQueryEffectTag | SessionEventBusTag
> =>
	followApprovals({
		projectIds,
		touches: () => true,
		shareKey: "approvals/*",
		resumeFromSequence: undefined,
	});

const followApprovals = (options: {
	readonly projectIds: Effect.Effect<readonly string[]>;
	readonly touches: (advance: ReadModelAdvance) => boolean;
	readonly shareKey: string;
	readonly resumeFromSequence: number | undefined;
}): Stream.Stream<
	Envelope<Approval>,
	ApprovalsSubscriptionError,
	ReadQueryEffectTag | SessionEventBusTag
> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const readQuery = yield* ReadQueryEffectTag;
			const bus = yield* SessionEventBusTag;
			// The pending approvals this subscriber holds, by owning session: the
			// only way to name what a cascaded session delete took with it.
			const announced = new Map<string, string>();
			return stream<Approval, ApprovalsSubscriptionError>({
				bus,
				source: {
					name: "approvals",
					collections: ["approvals"],
					shareReads: true,
					shareKey: options.shareKey,
					read: (range) =>
						Effect.flatMap(options.projectIds, ([first, ...rest]) =>
							first === undefined
								? Effect.succeed({
										rows: [],
										removed: [],
										version: range?.through ?? range?.after ?? 0,
									})
								: Effect.map(
										readQuery.readPendingApprovals(
											{ projectIds: [first, ...rest] },
											range,
										),
										(answer) => {
											const rows = [];
											const removed = [];
											for (const row of answer.rows) {
												const item =
													row.status === "pending"
														? toApproval(row)
														: undefined;
												if (item !== undefined)
													rows.push({ item, version: row.version });
												else if (range !== undefined)
													removed.push({ id: row.id, version: row.version });
											}
											return { rows, removed, version: answer.version };
										},
									),
						),
					route: (advance) => {
						if (!options.touches(advance)) return { moved: false, removed: [] };
						const gone = new Set(advance.removedSessionIds);
						const removed = [...announced]
							.filter(([, sessionId]) => gone.has(sessionId))
							.map(([id]) => id);
						for (const id of removed) announced.delete(id);
						return { moved: true, removed };
					},
					resume: "rebase",
				},
				...(options.resumeFromSequence === undefined
					? {}
					: { resumeFromSequence: options.resumeFromSequence }),
			}).pipe(
				// Pulled in order, so `route` sees every envelope sent before it.
				Stream.tap((envelope) =>
					Effect.sync(() => {
						if (envelope._tag === "snapshot") {
							announced.clear();
							for (const item of envelope.rows)
								announced.set(approvalId(item), item.sessionId);
						} else if (envelope._tag === "upsert")
							announced.set(approvalId(envelope.item), envelope.item.sessionId);
						else if (envelope._tag === "remove") announced.delete(envelope.id);
					}),
				),
			);
		}),
	);
