// turnLog folds Browser Tool steps into one entry per Page Visit. Failure modes,
// written before the code:
//  1. Steps on one visit become separate rows instead of one.
//  2. Two visits on the same tab merge into one row.
//  3. The visit is read from result text, so a misleading result regroups a step.
//  4. A browser tool with no refs yet (still running) vanishes or opens an empty visit.
//  5. A step with non-browser refs is mistaken for a visit.
//  6. Returning to a visit after other work opens a second row, or loses the
//     step's own index (durations and jumps key on it).
//  7. A visit resumed after an answered question folds into the row before
//     the answer, so the Continuation loses the step.

import { describe, expect, it } from "vitest";
import type { ToolMessage } from "../../../src/lib/frontend/types.js";
import {
	type ActivityPart,
	type Turn,
	turnLog,
} from "../../../src/lib/frontend/utils/turns.js";

let seq = 0;
const tool = (
	name: string,
	metadata: Record<string, unknown> = {},
	result = "",
): ToolMessage => {
	const n = ++seq;
	return {
		type: "tool",
		uuid: `part${n}`,
		id: `call${n}`,
		name,
		input: {},
		status: "completed",
		result,
		metadata,
	};
};
const browse = (visitId: string, result = "") =>
	tool(
		"browser_snapshot",
		{ refs: { _tag: "browserTab", tabId: "tab-1", visitId } },
		result,
	);
const turnOf = (activity: ActivityPart[]): Turn => ({
	id: "turn",
	preface: [],
	segments: [{ activity, reply: [] }],
	notices: [],
	live: false,
});
const rows = (activity: ActivityPart[]) =>
	turnLog(turnOf(activity)).entries.map((entry) =>
		entry.kind === "visit"
			? `${entry.visitId}@${entry.index}:${entry.steps.map((step) => `${step.tool.uuid}#${step.index}`).join(",")}`
			: `${entry.kind}:${entry.uuid}`,
	);

describe("turnLog Page Visit rows", () => {
	it("reads six browser calls across two visits as two rows, by refs alone", () => {
		seq = 0;
		const activity = [
			tool("Bash"),
			browse("docs", "Page Visit checkout"),
			browse("docs"),
			browse("checkout", "Page Visit docs"),
			browse("checkout"),
			browse("checkout"),
			browse("checkout"),
		];
		expect(rows(activity)).toEqual([
			"step:part1",
			"docs@1:part2#1,part3#2",
			"checkout@3:part4#3,part5#4,part6#5,part7#6",
		]);
	});

	it("keeps unreferenced and non-browser steps as plain rows, and a returning visit as one row", () => {
		seq = 0;
		const activity = [
			browse("docs"),
			tool("browser_click"),
			tool("html_render", { refs: { _tag: "page", pageId: "p1" } }),
			browse("docs"),
		];
		expect(rows(activity)).toEqual([
			"docs@0:part1#0,part4#3",
			"step:part2",
			"step:part3",
		]);
	});

	it("opens a visit's row again in the Continuation after an answered question", () => {
		seq = 0;
		const question: ToolMessage = {
			...tool("AskUserQuestion"),
			input: { questions: [{ question: "Which page?", options: [] }] },
			result: JSON.stringify({ answers: { "Which page?": "Docs" } }),
		};
		const before = browse("docs");
		const after = browse("docs");
		const log = turnLog({
			...turnOf([]),
			segments: [
				{ activity: [before], reply: [], handBack: question, end: question },
				{ activity: [after], reply: [] },
			],
		});
		const steps = (entries: typeof log.entries) =>
			entries.flatMap((entry) =>
				entry.kind === "visit"
					? entry.steps.map((step) => `${step.tool.uuid}#${step.index}`)
					: [],
			);
		expect(steps(log.entries)).toEqual(["part2#0"]);
		expect(steps(log.continuations[0]?.entries ?? [])).toEqual(["part3#2"]);
	});
});
