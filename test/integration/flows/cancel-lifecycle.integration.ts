// Tests the cancel/abort flow against a mock OpenCode server.
// Verifies: send → processing → cancel → turn ends → can send again

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";
import type { TestWsClient } from "../helpers/test-ws-client.js";

describe("Integration: Cancel / Abort Lifecycle", () => {
	let harness: DaemonProject;

	async function drainReplay(client: TestWsClient) {
		await vi.waitFor(() => {
			const events = harness.mock.diagnostics.map(({ event }) => event);
			expect(events.filter((event) => event === "emit_done")).toHaveLength(
				events.filter((event) => event === "emit_start").length,
			);
		});
		// The marker travels after the replay on the same SSE stream. Its shell
		// update proves late terminal events have reached the project's services too.
		const title = `Replay drained ${crypto.randomUUID()}`;
		harness.mock.injectSSEEvents([
			{
				type: "session.updated",
				properties: { info: { id: client.getActiveSessionId(), title } },
			},
		]);
		await client.waitFor("shell", {
			predicate: (message) =>
				message["_tag"] === "upsert" &&
				(message["item"] as { title?: string }).title === title,
		});
	}

	beforeAll(async () => {
		harness = await createDaemonProject();
	}, 30_000);

	afterAll(async () => {
		if (harness) await harness.stop();
	});

	beforeEach(() => {
		harness.mock.resetQueues();
	});

	it("cancel during processing ends the turn", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		await client.subscribeShell();
		client.clearReceived();

		// Send a prompt that will take a moment to process
		await client.sendMessage("Write a short paragraph about the weather.");

		// Wait for processing to start
		await client.waitForTurnStart();

		// Send cancel while processing
		await client.cancelSession();

		const done = await client.waitForTurnEnd(undefined, 15_000);
		expect(done.id).toBe(client.getActiveSessionId());
		expect(done.status).toBe("idle");
		await drainReplay(client);

		await client.close();
	}, 30_000);

	it("can send a new message after cancel", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		await client.subscribeShell();
		client.clearReceived();

		// First: send + cancel
		await client.sendMessage("Write a long essay about oceans.");

		await client.waitForTurnStart();

		await client.cancelSession();
		const cancelled = await client.waitForTurnEnd(undefined, 15_000);

		await drainReplay(client);

		// Clear messages between turns
		client.clearReceived();

		// Second: send a new message — should work (not stuck)
		await client.sendMessage("Reply with just 'ok'.");

		// Should enter processing again
		await client.waitForTurnStart();

		const done = await client.waitForTurnEnd();
		expect(done.status).toBe("idle");
		expect(done.attention).not.toBe("error");
		expect(done.lastTurnEndVersion).toBeGreaterThan(
			cancelled.lastTurnEndVersion ?? 0,
		);

		await client.close();
	}, 120_000);

	it("cancel when idle is harmless (no crash)", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		await client.subscribeShell();
		client.clearReceived();

		// Send cancel without having sent a message
		await client.cancelSession();

		// Cancel RPC has completed; fence the provider pipeline before checking errors.
		await drainReplay(client);

		// Nothing was running, so the cancel must not fail a turn.
		const failedTurns = client
			.getReceivedOfType("shell")
			.filter(
				(message) =>
					message["_tag"] === "upsert" &&
					(message["item"] as { id?: string; status?: string }).id ===
						client.getActiveSessionId() &&
					((message["item"] as { status?: string }).status === "error" ||
						(message["item"] as { attention?: string }).attention === "error"),
			);
		expect(failedTurns).toHaveLength(0);

		// Should still be able to send a message (project services not crashed)
		await client.sendMessage("Reply with just 'ok'.");

		await client.waitForTurnStart();

		const done = await client.waitForTurnEnd();
		expect(done.status).toBe("idle");
		expect(done.attention).not.toBe("error");
		await client.close();
	}, 30_000);
});
