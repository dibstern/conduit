// Failure modes (ADR-0017 3): a terminal still running at its turn's settle is
// not marked background, so its Run's end ends it; one with no process id is
// marked, so nothing (not even the Run Ledger) ever ends it; a finished
// terminal or another open tool is marked; a collab agent starts without the mark.
import { describe, expect, it } from "vitest";
import { decodeNotification } from "../../../../src/lib/provider/codex/app-server/protocol.js";
import {
	type CodexItemState,
	mapCodexItem,
	settleCodexItems,
} from "../../../../src/lib/provider/codex/codex-item-mapper.js";

const initial: CodexItemState = {
	sessionId: "session",
	turnId: "turn",
	messageId: "message",
	providerId: "codex",
	threadId: "thread",
	now: 1,
	sequence: 0,
	parts: [],
	tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function apply(state: CodexItemState, method: string, item: unknown) {
	const decoded = decodeNotification({
		method,
		params: { threadId: "thread", turnId: "turn", item },
	});
	if (decoded._tag !== "known") throw new Error(`Invalid ${method} fixture`);
	return mapCodexItem(state, decoded);
}

const terminal = (id: string, status: string, processId?: string) => ({
	type: "commandExecution",
	id,
	command: "sleep 40",
	cwd: "/repo",
	status,
	...(processId && { processId }),
});

describe("Codex background tools", () => {
	it("marks only a terminal still running with a process id at settle", () => {
		const items = [
			["item/started", terminal("live", "inProgress", "proc-1")],
			["item/started", terminal("noProcess", "inProgress")],
			["item/completed", terminal("done", "completed", "proc-2")],
			[
				"item/started",
				{ type: "fileChange", id: "files", changes: [], status: "inProgress" },
			],
		] as const;
		const state = items.reduce(
			(next, [method, item]) => apply(next, method, item)[0],
			initial,
		);
		expect(
			settleCodexItems(state)[1]
				.filter((event) => event.type === "tool.running")
				.map((event) => event.data),
		).toEqual([
			{ messageId: "message", partId: "message:tool:live", background: true },
		]);
	});

	it("starts a collab agent as background", () => {
		const [, events] = apply(initial, "item/started", {
			type: "collabAgentToolCall",
			id: "agent",
			tool: "spawnAgent",
			status: "inProgress",
			senderThreadId: "thread",
			receiverThreadIds: [],
			prompt: "go",
			agentsStates: {},
		});
		expect(
			events.find((event) => event.type === "tool.started")?.data,
		).toMatchObject({ partId: "message:tool:agent", background: true });
	});
});
