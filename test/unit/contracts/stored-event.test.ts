import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { decodeStoredEventRow } from "../../../src/lib/persistence/effect/stored-event-row.js";
import fixture from "../../fixtures/stored-event-compatibility.json" with {
	type: "json",
};

describe("tool completion outcome", () => {
	it("rejects malformed typed file changes while preserving old events", () => {
		const decode = (fileChanges?: unknown) =>
			Effect.runSync(
				decodeStoredEventRow(
					{
						project_id: "project",
						sequence: 1,
						event_id: "event",
						session_id: "session",
						stream_version: 0,
						type: "tool.completed",
						data: JSON.stringify({
							messageId: "message",
							partId: "part",
							duration: 1,
							...(fileChanges === undefined ? {} : { fileChanges }),
						}),
						metadata: "{}",
						provider: "claude",
						created_at: 1,
					},
					(cause) => cause,
				),
			);
		expect(decode().data).not.toHaveProperty("fileChanges");
		expect(() => decode([{ path: "a", kind: "invalid" }])).toThrow();
		expect(
			decode([{ path: "a", kind: "delete", before: "" }]).data,
		).toMatchObject({
			fileChanges: [{ path: "a", kind: "delete", before: "" }],
		});
	});
	// The projector judges an event that carries no outcome (ADR-0017), so a read adds none.
	it.each([
		{ metadata: { isError: true }, outcome: undefined, expected: undefined },
		{ metadata: {}, outcome: undefined, expected: undefined },
		{
			metadata: { isError: true },
			outcome: "succeeded",
			expected: "succeeded",
		},
		{ metadata: {}, outcome: "stopped", expected: "stopped" },
	])("decodes $outcome with legacy $metadata as $expected", ({
		metadata,
		outcome,
		expected,
	}) => {
		const event = Effect.runSync(
			decodeStoredEventRow(
				{
					project_id: "project",
					sequence: 1,
					event_id: "event",
					session_id: "session",
					stream_version: 0,
					type: "tool.completed",
					data: JSON.stringify({
						messageId: "message",
						partId: "part",
						duration: 1,
						metadata,
						outcome,
					}),
					metadata: "{}",
					provider: "codex",
					created_at: 1,
				},
				(cause) => cause,
			),
		);
		expect(Reflect.get(event.data, "outcome")).toBe(expected);
	});
});

// Verdicts captured before the canonical declaration refactor. Includes the
// real claude-resumed-turn rows, historical payloads, and malformed stored JSON.
describe("stored event compatibility", () => {
	it.each(fixture)("$label (accepted=$accepted)", ({ row, accepted }) => {
		const result = Effect.runSync(
			Effect.result(decodeStoredEventRow(row, (cause) => cause)),
		);
		expect(result._tag === "Success").toBe(accepted);
		if (result._tag === "Success") {
			// Reads preserve unknown fields.
			expect(result.success).toEqual({
				projectId: row.project_id,
				sequence: row.sequence,
				eventId: row.event_id,
				sessionId: row.session_id,
				streamVersion: row.stream_version,
				type: row.type,
				data: JSON.parse(row.data),
				metadata: JSON.parse(row.metadata),
				provider: row.provider,
				createdAt: row.created_at,
			});
		}
	});
});
