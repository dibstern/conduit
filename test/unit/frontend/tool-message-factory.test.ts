// Tests the createToolMessage factory that centralizes ToolMessage construction.
// Used by history-logic.ts for projected transcript parts.

import { describe, expect, it } from "vitest";
import { Utf8Bytes } from "../../../src/lib/contracts/tool-wire.js";
import type { ToolMessage } from "../../../src/lib/frontend/types.js";
import {
	createToolMessage,
	type ToolMessageInit,
} from "../../../src/lib/frontend/utils/tool-message-factory.js";

describe("createToolMessage", () => {
	it("creates a minimal running ToolMessage with required fields only", () => {
		const init: ToolMessageInit = {
			uuid: "uuid-1",
			id: "call-1",
			name: "Bash",
			status: "running",
		};
		const result = createToolMessage(init);

		expect(result).toEqual({
			type: "tool",
			uuid: "uuid-1",
			id: "call-1",
			name: "Bash",
			status: "running",
		});
	});

	it("creates a full history ToolMessage with all optional fields", () => {
		const init: ToolMessageInit = {
			uuid: "uuid-2",
			id: "call-2",
			name: "Read",
			status: "completed",
			result: "file contents here",
			input: { filePath: "/foo.ts" },
			metadata: { sessionId: "ses_child001" },
			messageId: "msg-123",
		};
		const result = createToolMessage(init);

		expect(result).toEqual({
			type: "tool",
			uuid: "uuid-2",
			id: "call-2",
			name: "Read",
			status: "completed",
			result: "file contents here",
			input: { filePath: "/foo.ts" },
			metadata: { sessionId: "ses_child001" },
			messageId: "msg-123",
		});
	});

	it("creates an error ToolMessage", () => {
		const init: ToolMessageInit = {
			uuid: "uuid-3",
			id: "call-3",
			name: "Bash",
			status: "error",
			result: "Command failed with exit code 1",
		};
		const result = createToolMessage(init);

		expect(result).toMatchObject({
			type: "tool",
			status: "error",
			result: "Command failed with exit code 1",
		});
	});

	it("creates a ToolMessage carrying its preview", () => {
		const init: ToolMessageInit = {
			uuid: "uuid-4",
			id: "call-4",
			name: "Read",
			status: "completed",
			result: "truncated...",
			preview: { resultBytes: Utf8Bytes.make(50000) },
		};
		const result = createToolMessage(init);

		expect(result).toMatchObject({
			type: "tool",
			preview: { resultBytes: 50000 },
		});
	});

	it("does NOT set optional fields to undefined (clean object shape)", () => {
		const init: ToolMessageInit = {
			uuid: "uuid-5",
			id: "call-5",
			name: "Write",
			status: "running",
		};
		const result = createToolMessage(init);

		// Optional fields should not be present at all, not set to undefined
		expect(Object.keys(result)).toEqual([
			"type",
			"uuid",
			"id",
			"name",
			"status",
		]);
		expect(result).not.toHaveProperty("result");
		expect(result).not.toHaveProperty("input");
		expect(result).not.toHaveProperty("metadata");
		expect(result).not.toHaveProperty("messageId");
		expect(result).not.toHaveProperty("isTruncated");
		expect(result).not.toHaveProperty("fullContentLength");
	});

	it("copies every defined optional field in one fixed order, and nothing else", () => {
		const init = {
			endedAt: 2,
			createdAt: 1,
			preview: { resultBytes: Utf8Bytes.make(9) },
			messageId: "msg-8",
			metadata: { k: "v" },
			input: null,
			result: "",
			presentation: { exitCode: 1 },
			fileChanges: [],
			status: "error",
			name: "Bash",
			id: "call-8",
			uuid: "uuid-8",
			unknownField: "dropped",
		} satisfies ToolMessageInit & { unknownField: string };
		const result = createToolMessage(init);

		expect(Object.entries(result)).toEqual([
			["type", "tool"],
			["uuid", "uuid-8"],
			["id", "call-8"],
			["name", "Bash"],
			["status", "error"],
			["fileChanges", []],
			["presentation", { exitCode: 1 }],
			["result", ""],
			["input", null],
			["metadata", { k: "v" }],
			["messageId", "msg-8"],
			["preview", { resultBytes: 9 }],
			["createdAt", 1],
			["endedAt", 2],
		]);
	});

	it("returns a ToolMessage that satisfies the ToolMessage type", () => {
		const init: ToolMessageInit = {
			uuid: "uuid-7",
			id: "call-7",
			name: "Read",
			status: "completed",
			result: "content",
		};
		const result: ToolMessage = createToolMessage(init);

		expect(result.type).toBe("tool");
	});
});
