// segmentAppearance through its interface. Failure modes, written before the code:
//  1. Live thinking does not breathe, or settled thinking (or thinking in a
//     finished turn) does.
//  2. A failed tool reads as running, or as its kind of work, even while live.
//  3. A backgrounded task follows its step's status instead of whether the
//     task is still running; a task id without the backgrounded flag (or a
//     non-string id) does the reverse.
//  4. A running or pending step, or a live step with no result yet, does not
//     breathe; a settled one does.
//  5. A settled part loses its kind's colour.

import { describe, expect, it } from "vitest";
import { segmentAppearance } from "../../../src/lib/frontend/components/chat/activity-style.js";
import type { ToolMessage } from "../../../src/lib/frontend/types.js";

type ActivityPart = Parameters<typeof segmentAppearance>[0];

const LIVE = { tone: "live", running: true };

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

const background = (taskId: unknown, backgrounded: unknown = true) =>
	tool({
		status: "running",
		metadata: { providerTaskId: taskId, backgrounded },
	});

describe("segmentAppearance", () => {
	it("breathes for unfinished thinking only while the turn is live (1)", () => {
		expect(segmentAppearance(thinking(false), new Set(), true)).toEqual(LIVE);
		expect(segmentAppearance(thinking(false), new Set())).toEqual({
			tone: "thinking",
			running: false,
		});
		expect(segmentAppearance(thinking(true), new Set(), true)).toEqual({
			tone: "thinking",
			running: false,
		});
	});

	it("reads a failed tool as failed, even while live (2)", () => {
		expect(
			segmentAppearance(
				resultless({ outcome: "failed", status: "running" }),
				new Set(),
				true,
			),
		).toEqual({ tone: "fail", running: false });
	});

	it("follows a backgrounded task's own run, not its step (3)", () => {
		expect(
			segmentAppearance(background("task-1"), new Set(["task-1"])),
		).toEqual(LIVE);
		expect(segmentAppearance(background("task-1"), new Set())).toEqual({
			tone: "shell",
			running: false,
		});
	});

	it.each([
		{ name: "not backgrounded", part: background("task-1", false) },
		{ name: "a non-string task id", part: background(7) },
	])("follows the step's status for $name (3)", ({ part }) => {
		expect(segmentAppearance(part, new Set(["task-1"]))).toEqual(LIVE);
	});

	it.each([
		{ name: "running", part: tool({ status: "running" }), live: false },
		{ name: "pending", part: tool({ status: "pending" }), live: false },
		{ name: "live without a result", part: resultless(), live: true },
	])("breathes for a $name step (4)", ({ part, live }) => {
		expect(segmentAppearance(part, new Set(), live)).toEqual(LIVE);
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
	}[])("keeps $name in its kind's colour (5)", ({ part, tone }) => {
		expect(segmentAppearance(part, new Set())).toEqual({
			tone,
			running: false,
		});
	});
});
