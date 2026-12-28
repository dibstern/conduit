// Replays the wire test/integration/daemon/opencode-html-preview.test.ts recorded from a real
// OpenCode calling html_preview then html_render (1h0n3.21), so only the translation runs: no
// Page Tool answers here. Failure cases: a tool row loses its canonical name; a completed row
// misses the typed id its card or row reads, or takes the other tool's; the screenshots'
// data URLs on the tool part reach an event or a stored REST payload.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { loadOpenCodeRecording } from "../../e2e/helpers/recorded-loader.js";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";

let harness: DaemonProject | undefined;
afterEach(async () => {
	await harness?.stop();
	harness = undefined;
});

it("a recorded OpenCode html_preview and html_render keep canonical names and typed ids, and no screenshot bytes", async () => {
	const recorded = loadOpenCodeRecording("opencode-html-pages");
	const outputs = new Map(
		recorded.interactions.flatMap((interaction) => {
			const part =
				interaction.kind === "sse" &&
				interaction.type === "message.part.updated"
					? (
							interaction.properties as {
								part: {
									tool?: string;
									state?: { status: string; output?: string };
								};
							}
						).part
					: undefined;
			return part?.tool && part.state?.status === "completed"
				? [[part.tool, JSON.parse(part.state.output ?? "") as unknown]]
				: [];
		}),
	);
	// The fixture still carries the data URLs the store must drop, on the live part and the snapshot.
	const wire = JSON.stringify(recorded.interactions);
	expect(wire.match(/data:image\/png;base64,/g)?.length).toBeGreaterThan(2);
	const { previewId } = outputs.get("html_preview") as { previewId: string };
	const { pageId } = outputs.get("html_render") as { pageId: string };

	harness = await createDaemonProject(recorded);
	const client = await harness.connectWsClient();
	await client.waitForInitialState();
	const sessionId = String(
		(
			await client.createSession("Release checklist", {
				providerId: "opencode",
			})
		)["id"],
	);
	await client.sendMessage("Preview the release checklist, then show it.", {
		sessionId,
	});
	await client.waitForTurnEnd(sessionId, 15_000);

	const db = new Database(harness.eventsDbPath, { readonly: true });
	try {
		const events = db
			.prepare<[string], { type: string; data: string }>(
				"SELECT type, data FROM events WHERE session_id = ? AND type IN ('tool.started', 'tool.completed') ORDER BY sequence",
			)
			.all(sessionId)
			.map((event) => ({
				type: event.type,
				data: JSON.parse(event.data) as Record<string, unknown>,
			}));
		const inline = (table: string, column: string) =>
			db
				.prepare<[], { id: number }>(
					`SELECT rowid AS id FROM ${table} WHERE ${column} LIKE '%data:image%' OR ${column} LIKE '%iVBORw0KGgo%'`,
				)
				.all();
		const stored = db.prepare<[], { rest_payload: string }>(
			'SELECT rest_payload FROM message_parts WHERE rest_payload LIKE \'%"type":"tool"%\'',
		);
		// test-waits-allow polling: the history repair stores these after the turn ends and tells no browser.
		await vi.waitFor(() => expect(stored.all()).toHaveLength(outputs.size));
		const snapshots = stored.all().map(
			({ rest_payload }) =>
				JSON.parse(rest_payload) as {
					tool: string;
					state: { metadata?: Record<string, unknown> };
				},
		);
		const dir = process.env["CONDUIT_TEST_ARTIFACT_DIR"] ?? "test-results";
		mkdirSync(join(dir, "page-tools"), { recursive: true });
		writeFileSync(
			join(dir, "page-tools", "opencode-replay.json"),
			`${JSON.stringify({ opencodeVersion: recorded.opencodeVersion, events, snapshots }, null, 2)}\n`,
		);

		expect(
			events
				.filter((event) => event.type === "tool.started")
				.map((event) => event.data["toolName"]),
		).toEqual(["html_preview", "html_render"]);
		const [preview, render] = events.filter(
			(event) => event.type === "tool.completed",
		);
		expect(preview?.data["refs"]).toEqual({ _tag: "preview", previewId });
		expect(render?.data["refs"]).toEqual({ _tag: "page", pageId });
		// The snapshot of the same parts carries the ids too, and neither keeps an attachment.
		expect(
			snapshots.map(({ tool, state }) => [tool, state.metadata, state]),
		).toEqual([
			[
				"html_preview",
				expect.objectContaining({ refs: { _tag: "preview", previewId } }),
				expect.not.objectContaining({ attachments: expect.anything() }),
			],
			[
				"html_render",
				expect.objectContaining({ refs: { _tag: "page", pageId } }),
				expect.not.objectContaining({ attachments: expect.anything() }),
			],
		]);
		expect({
			events: inline("events", "data"),
			eventMetadata: inline("events", "metadata"),
			messages: inline("messages", "rest_payload"),
			parts: inline("message_parts", "rest_payload"),
		}).toEqual({ events: [], eventMetadata: [], messages: [], parts: [] });
	} finally {
		db.close();
	}
});
