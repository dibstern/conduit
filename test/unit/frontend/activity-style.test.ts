// segmentAppearance through its interface. Failure modes, written before the code:
//  1. Live thinking does not breathe, or settled thinking (or thinking in a
//     finished turn) does.
//  2. A failed tool reads as running, or as its kind of work, even while live.
//  3. A step the server holds open does not breathe; one it ended does, even
//     in a live turn with no result yet.
//  4. A settled part loses its kind's colour.
//  5. A step that launched a Task Run follows its own status when the run says
//     something else.

import { describe, expect, it } from "vitest";
import { segmentAppearance } from "../../../src/lib/frontend/components/chat/activity-style.js";
import type { ToolMessage } from "../../../src/lib/frontend/types.js";
import type { LaunchState } from "../../../src/lib/root-tasks.js";

type ActivityPart = Parameters<typeof segmentAppearance>[0];

const LIVE = { tone: "live", running: true } as const;

const tool = (fields: Partial<ToolMessage> = {}): ToolMessage => ({
	type: "tool",
	uuid: "message/tool",
	id: "tool",
	name: "Bash",
	status: "completed",
	result: "ok",
	...fields,
});

const resultless = (fields: Partial<ToolMessage> = {}): ToolMessage => {
	const part = tool(fields);
	delete part.result;
	return part;
};

const thinking = (done: boolean): ActivityPart => ({
	type: "thinking",
	uuid: "thinking",
	text: "…",
	done,
});

describe("segmentAppearance", () => {
	it("breathes for unfinished thinking only while the turn is live (1)", () => {
		expect(segmentAppearance(thinking(false), true)).toEqual(LIVE);
		expect(segmentAppearance(thinking(false))).toEqual({
			tone: "thinking",
			running: false,
		});
		expect(segmentAppearance(thinking(true), true)).toEqual({
			tone: "thinking",
			running: false,
		});
	});

	it("reads a failed tool as failed, even while live (2)", () => {
		expect(segmentAppearance(resultless({ status: "error" }), true)).toEqual({
			tone: "fail",
			running: false,
		});
	});

	it("breathes exactly while the server holds the step open (3)", () => {
		expect(segmentAppearance(tool({ status: "running" }))).toEqual(LIVE);
		expect(segmentAppearance(resultless(), true)).toEqual({
			tone: "shell",
			running: false,
		});
	});

	it.each([
		{ state: { kind: "running" }, expected: LIVE },
		{ state: { kind: "running", stopping: true }, expected: LIVE },
		{ state: { kind: "paused" }, expected: { tone: "shell", running: false } },
		{
			state: { kind: "finished", outcome: "failed" },
			expected: { tone: "fail", running: false },
		},
		{
			state: { kind: "finished", outcome: "interrupted" },
			expected: { tone: "shell", running: false },
		},
	] satisfies {
		state: LaunchState;
		expected: ReturnType<typeof segmentAppearance>;
	}[])("shows its run's $state, whatever its own status (5)", ({
		state,
		expected,
	}) => {
		for (const status of ["running", "completed", "error"] as const)
			expect(segmentAppearance(tool({ status }), true, state)).toEqual(
				expected,
			);
	});

	it.each([
		{ name: "a settled tool", part: tool(), tone: "shell" },
		{
			name: "a result-less step outside a live turn",
			part: resultless(),
			tone: "shell",
		},
		{
			name: "text",
			part: {
				type: "assistant",
				uuid: "a",
				rawText: "hi",
				html: "<p>hi</p>",
				finalized: true,
			},
			tone: "text",
		},
		{
			name: "a compaction",
			part: {
				type: "system",
				uuid: "c",
				text: "Context compacted",
				compaction: "completed",
			},
			tone: "compaction",
		},
	] satisfies {
		name: string;
		part: ActivityPart;
		tone: string;
	}[])("keeps $name in its kind's colour (4)", ({ part, tone }) => {
		expect(segmentAppearance(part)).toEqual({
			tone,
			running: false,
		});
	});
});
