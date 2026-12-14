// Regression: activity timings collapsed to 0s because per-part timestamps
// were dropped on the way from SQLite to the transcript.
import { describe, expect, it } from "vitest";
import { historyToChatMessages } from "../../../src/lib/frontend/utils/history-logic.js";
import {
	fmtDuration,
	segmentTurns,
	stepDurations,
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
		duration: null,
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

	it("keeps sub-second steps legible instead of rounding them to 0.0s", () => {
		expect(fmtDuration(3)).toBe("3ms");
		expect(fmtDuration(480)).toBe("480ms");
		expect(fmtDuration(3_479)).toBe("3s");
	});
});
