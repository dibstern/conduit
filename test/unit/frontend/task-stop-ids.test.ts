import { describe, expect, it } from "vitest";
import { taskStopIds } from "../../../src/lib/frontend/utils/task-tree.js";
import type { BackgroundTask } from "../../../src/lib/shared-types.js";

describe("Stop's ids", () => {
	const sh = (id: string, parentTaskId?: string): BackgroundTask => ({
		id,
		type: "local_bash",
		description: id,
		firstSeenAt: 1,
		...(parentTaskId ? { parentTaskId } : {}),
	});
	const live = [
		sh("other"),
		sh("nested", "agent"),
		sh("agent"),
		sh("deep", "nested"),
	];

	it("stops one shell, and an agent's descendants before the agent", () => {
		expect(taskStopIds(live, "other")).toEqual(["other"]);
		expect(taskStopIds(live, "agent")).toEqual(["deep", "nested", "agent"]);
		expect(taskStopIds(live, "finished")).toEqual([]);
	});

	it("stops each id once, with missing ancestors or cycles", () => {
		expect(taskStopIds([], "x")).toEqual([]);
		expect(taskStopIds([sh("a", "b"), sh("b", "a")], "a")).toEqual(["b", "a"]);
		expect(
			taskStopIds(
				[
					sh("agent"),
					{ ...sh("child", "gone"), ancestorTaskIds: ["gone", "agent"] },
				],
				"agent",
			),
		).toEqual(["child", "agent"]);
	});
});
