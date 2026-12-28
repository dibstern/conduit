// Replays the wire test/integration/daemon/opencode-browser-tools.test.ts recorded from a real
// OpenCode in plan mode calling browser_open, browser_evaluate and browser_snapshot (6zn97.20),
// so only the translation runs: no Browser Tab answers here. Failure cases: a tool row loses its
// canonical name; a completed row misses the tab id or Page Visit id its output reports, or the
// stored snapshot of the part does.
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

it("a recorded OpenCode browser_open, browser_evaluate and browser_snapshot keep canonical names, tab ids and Page Visit ids", async () => {
	const recorded = loadOpenCodeRecording("opencode-browser-tools");
	const outputs = recorded.interactions.flatMap((interaction) => {
		const part =
			interaction.kind === "sse" && interaction.type === "message.part.updated"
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
			? [
					{
						tool: part.tool,
						...(JSON.parse(part.state.output ?? "") as {
							tabId: string;
							visitId: string;
						}),
					},
				]
			: [];
	});
	expect(outputs.map(({ tool }) => tool)).toEqual([
		"browser_open",
		"browser_evaluate",
		"browser_snapshot",
	]);
	const refs = outputs.map(({ tabId, visitId }) => ({
		_tag: "browserTab",
		tabId,
		visitId,
	}));
	expect(refs).toEqual(
		outputs.map(() => ({
			_tag: "browserTab",
			tabId: expect.stringMatching(/^tab-/),
			visitId: expect.stringMatching(/^visit-/),
		})),
	);

	harness = await createDaemonProject(recorded);
	const client = await harness.connectWsClient();
	await client.waitForInitialState();
	const sessionId = String(
		(
			await client.createSession("Browser tools fixture", {
				providerId: "opencode",
			})
		)["id"],
	);
	await client.sendMessage("Open my dev server and read its title.", {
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
		const stored = db.prepare<[], { rest_payload: string }>(
			'SELECT rest_payload FROM message_parts WHERE rest_payload LIKE \'%"type":"tool"%\'',
		);
		// test-waits-allow polling: the history repair stores these after the turn ends and tells no browser.
		await vi.waitFor(() => expect(stored.all()).toHaveLength(outputs.length));
		const snapshots = stored.all().map(
			({ rest_payload }) =>
				JSON.parse(rest_payload) as {
					tool: string;
					state: { metadata?: { refs?: unknown } };
				},
		);
		const dir = process.env["CONDUIT_TEST_ARTIFACT_DIR"] ?? "test-results";
		mkdirSync(join(dir, "page-tools"), { recursive: true });
		writeFileSync(
			join(dir, "page-tools", "opencode-browser-replay.json"),
			`${JSON.stringify({ opencodeVersion: recorded.opencodeVersion, events, snapshots }, null, 2)}\n`,
		);

		expect(
			events
				.filter((event) => event.type === "tool.started")
				.map((event) => event.data["toolName"]),
		).toEqual(["browser_open", "browser_evaluate", "browser_snapshot"]);
		expect(
			events
				.filter((event) => event.type === "tool.completed")
				.map((event) => event.data["refs"]),
		).toEqual(refs);
		expect(
			snapshots.map(({ tool, state }) => [tool, state.metadata?.refs]),
		).toEqual(outputs.map(({ tool }, index) => [tool, refs[index]]));
	} finally {
		db.close();
	}
});
