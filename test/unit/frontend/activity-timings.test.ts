// Regression: activity timings collapsed to 0s because per-part timestamps
// were dropped on the way from SQLite to the transcript.
import { describe, expect, it } from "vitest";
import { historyToChatMessages } from "../../../src/lib/frontend/utils/history-logic.js";
import {
	continuationTime,
	fmtDuration,
	segmentTurns,
	stepDurations,
	type Turn,
	type TurnLogEntry,
	turnLog,
	workingTime,
} from "../../../src/lib/frontend/utils/turns.js";
import type {
	MessagePartRow,
	MessageWithParts,
} from "../../../src/lib/persistence/read-model-types.js";
import { messageRowsToHistory } from "../../../src/lib/persistence/session-history-adapter.js";
import { partialFake } from "../../helpers/partial-fake.js";

const T0 = 1_789_475_347_363;

function part(
	o: Partial<MessagePartRow> & { id: string; created_at: number },
): MessagePartRow {
	return {
		message_id: "m1",
		type: "tool",
		text: "",
		tool_name: "Bash",
		call_id: o.id,
		input: null,
		result: "ok",
		metadata: null,
		status: "completed",
		sort_order: 0,
		updated_at: o.created_at,
		ended_at: o.created_at,
		...o,
	} as MessagePartRow;
}

function message(
	value: Pick<
		MessageWithParts,
		| "id"
		| "session_id"
		| "role"
		| "text"
		| "created_at"
		| "updated_at"
		| "parts"
	>,
): MessageWithParts {
	return partialFake<MessageWithParts>(value);
}

const EARLIER = "Postgres or SQLite?";
const laterWork = part({
	id: "p2",
	created_at: T0 + 41_000,
	ended_at: T0 + 61_000,
	sort_order: 3,
});

function text(id: string, body: string, at: number, order = 0): MessagePartRow {
	return part({
		id,
		message_id: id === "up" ? "u1" : "m1",
		type: "text",
		text: body,
		tool_name: null,
		call_id: null,
		status: null,
		result: null,
		created_at: at,
		sort_order: order,
	});
}

/** A prompt whose Turn reads, says something and asks a question the reader
 *  answers (or, with `outcome`, doesn't); `later` follows the answer. */
function askedTurn(
	later: MessagePartRow[],
	outcome: Partial<MessagePartRow> = {},
): Turn {
	const rows: MessageWithParts[] = [
		message({
			id: "u1",
			session_id: "s1",
			role: "user",
			text: "go",
			created_at: T0,
			updated_at: T0,
			parts: [text("up", "go", T0)],
		}),
		message({
			id: "m1",
			session_id: "s1",
			role: "assistant",
			text: "",
			created_at: T0 + 1_000,
			updated_at: T0 + 61_000,
			parts: [
				part({ id: "p1", created_at: T0 + 1_000, sort_order: 0 }),
				text("t1", EARLIER, T0 + 2_000, 1),
				part({
					id: "q1",
					tool_name: "AskUserQuestion",
					result: "Which database should I use?\nPostgreSQL",
					created_at: T0 + 5_000,
					ended_at: T0 + 35_000,
					sort_order: 2,
					...outcome,
				}),
				...later,
			],
		}),
	];
	const { messages } = messageRowsToHistory(rows, { pageSize: 50 });
	const [turn, ...rest] = segmentTurns(historyToChatMessages(messages), false);
	if (!turn || rest.length > 0) throw new Error("expected one Turn");
	return turn;
}

/** A log entry's part, named by its tool id or its text. */
const named = (entries: readonly TurnLogEntry[]) =>
	entries.map((entry) =>
		entry.kind !== "step"
			? entry.kind
			: entry.part.type === "tool"
				? entry.part.id
				: entry.part.type === "assistant"
					? entry.part.rawText
					: entry.part.type,
	);

describe("activity timings", () => {
	it("keeps per-step wall-clock for a finished turn", () => {
		const rows: MessageWithParts[] = [
			message({
				id: "u1",
				session_id: "s1",
				role: "user",
				text: "go",
				created_at: T0,
				updated_at: T0,
				parts: [
					part({
						id: "up",
						message_id: "u1",
						type: "text",
						text: "go",
						tool_name: null,
						call_id: null,
						status: null,
						result: null,
						created_at: T0,
					}),
				],
			}),
			message({
				id: "m1",
				session_id: "s1",
				role: "assistant",
				text: "",
				created_at: T0 + 1_000,
				updated_at: T0 + 61_000,
				parts: [
					part({ id: "p1", created_at: T0 + 1_000, sort_order: 0 }),
					part({ id: "p2", created_at: T0 + 21_000, sort_order: 1 }),
					part({
						id: "p3",
						created_at: T0 + 41_000,
						ended_at: T0 + 61_000,
						sort_order: 2,
					}),
				],
			}),
		];

		const { messages } = messageRowsToHistory(rows, { pageSize: 50 });
		const chat = historyToChatMessages(messages);
		const turn = segmentTurns(chat, false)[0];
		if (!turn?.segments[0]) throw new Error("expected one segmented turn");
		const steps = stepDurations(turn.segments[0], turn, true, T0 + 61_000);

		expect(steps).toEqual([20_000, 20_000, 20_000]);
	});

	it("stamps projected tool steps so an in-flight turn has a clock", () => {
		const [tool] = historyToChatMessages([
			{
				id: "live",
				role: "assistant",
				time: { created: T0 },
				parts: [
					{
						id: "call-1",
						type: "tool",
						tool: "Bash",
						state: { status: "pending" },
						time: { start: T0 + 1 },
					},
				],
			},
		]);
		expect(tool?.createdAt).toBe(T0 + 1);
	});

	it("reports a tool's own runtime, not the gap to a parallel sibling", () => {
		// Two tools dispatched in one assistant block start milliseconds apart but
		// run concurrently. Measuring a step as "until the next step starts" hands
		// the whole span to the last sibling and reports 0.0s for the others.
		const rows: MessageWithParts[] = [
			message({
				id: "u1",
				session_id: "s1",
				role: "user",
				text: "go",
				created_at: T0,
				updated_at: T0,
				parts: [
					part({
						id: "up",
						message_id: "u1",
						type: "text",
						text: "go",
						tool_name: null,
						call_id: null,
						status: null,
						result: null,
						created_at: T0,
					}),
				],
			}),
			message({
				id: "m1",
				session_id: "s1",
				role: "assistant",
				text: "",
				created_at: T0,
				updated_at: T0 + 20_000,
				parts: [
					part({
						id: "a",
						created_at: T0,
						ended_at: T0 + 3_479,
						sort_order: 0,
					}),
					part({
						id: "b",
						created_at: T0 + 42,
						ended_at: T0 + 42 + 5_683,
						sort_order: 1,
					}),
					part({
						id: "c",
						created_at: T0 + 12_000,
						ended_at: T0 + 20_000,
						sort_order: 2,
					}),
				],
			}),
		];

		const { messages } = messageRowsToHistory(rows, { pageSize: 50 });
		const turn = segmentTurns(historyToChatMessages(messages), false)[0];
		if (!turn?.segments[0]) throw new Error("expected one segmented turn");
		const seg = turn.segments[0];

		expect(stepDurations(seg, turn, true, T0 + 20_000)).toEqual([
			3_479, 5_683, 8_000,
		]);
		// The header still reads the turn's wall clock, which overlapping steps
		// must not be summed into.
		expect(workingTime(turn, T0 + 20_000)).toBe(20_000);
	});

	it("keeps an answered question's Turn whole and continues it after the answer", () => {
		const turn = askedTurn([laterWork, text("t2", "Done", T0 + 62_000, 4)]);
		const log = turnLog(turn);

		// The Turn's own facts still cover every part, work after the answer included.
		expect(log.segment.activity.map((p) => p.uuid)).toHaveLength(4);
		expect(named(log.entries)).toEqual(["p1", EARLIER, "q1"]);
		expect(log.continuations.map((c) => c.key)).toEqual(["answer:q1"]);
		expect(named(log.continuations[0]?.entries ?? [])).toEqual(["p2"]);
		expect(log.segment.reply.map((p) => p.rawText)).toEqual(["Done"]);
		// Its Answer message stands in for the question in Q&A.
		expect(log.handBacks).toEqual([]);
	});

	it("times a Continuation from the answer, not from the question", () => {
		// The reader's think time is the gap before the answer; the Continuation
		// runs from the answer to its last work, or to now while it runs.
		const [continuation] = turnLog(askedTurn([laterWork])).continuations;
		if (!continuation) throw new Error("expected a Continuation");

		expect(continuationTime(continuation)).toBe(26_000);
		expect(continuationTime(continuation, T0 + 70_000)).toBe(35_000);
	});

	it("keeps the words before an answered question in the work before it", () => {
		const log = turnLog(askedTurn([]));
		expect(named(log.entries)).toEqual(["p1", EARLIER, "q1"]);
		expect(log.segment.reply).toEqual([]);
		expect(log.continuations[0]?.entries).toEqual([]);
	});

	it("gives a words-only Continuation no work, so the reply follows the answer", () => {
		const log = turnLog(askedTurn([text("t2", "Done", T0 + 41_000, 4)]));
		expect(log.continuations.map((c) => c.entries)).toEqual([[]]);
		expect(log.segment.reply.map((p) => p.rawText)).toEqual(["Done"]);
	});

	it.each([
		["declined", { status: "error", result: "User declined to answer" }],
		["unanswered", { result: '""' }],
	] as const)("leaves a %s question in one log with its Q&A", (_, outcome) => {
		const log = turnLog(askedTurn([laterWork], outcome));
		expect(log.continuations).toEqual([]);
		expect(named(log.entries)).toEqual(["p1", EARLIER, "q1", "p2"]);
		expect(log.handBacks.map((tool) => tool.id)).toEqual(["q1"]);
	});

	it("keeps sub-second steps legible instead of rounding them to 0.0s", () => {
		expect(fmtDuration(3)).toBe("3ms");
		expect(fmtDuration(480)).toBe("480ms");
		expect(fmtDuration(3_479)).toBe("3s");
	});
});
