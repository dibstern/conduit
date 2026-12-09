/**
 * Integration test: stopping an in-process daemon cleans up a project's services.
 *
 * Uses the in-process daemon harness (MockOpenCodeServer + a real daemon)
 * to verify that stopping it properly tears down the HTTP server and clients.
 */

import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setProbeOverrideForTesting } from "../../../src/lib/provider/claude/claude-capabilities-probe.js";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";

/** Make an HTTP request and return the status code, or "ECONNREFUSED" on failure. */
async function httpStatus(url: string): Promise<number | "ECONNREFUSED"> {
	return new Promise((resolve) => {
		// agent: false forces a fresh connection; a pooled keep-alive socket
		// from an earlier request would not test whether new ones are refused.
		const req = http.get(url, { agent: false }, (res) => {
			res.resume();
			resolve(res.statusCode ?? 0);
		});
		req.on("error", (err) => {
			if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") {
				resolve("ECONNREFUSED");
			} else {
				resolve(0);
			}
		});
		req.setTimeout(1000, () => {
			req.destroy();
			resolve(0);
		});
	});
}

describe("In-process daemon project lifecycle (real timers)", () => {
	let harness: DaemonProject;

	beforeEach(() => {
		// Use the built-in fallback catalogue without launching a real Claude query.
		__setProbeOverrideForTesting(async () => ({
			models: [],
			commands: [],
			agents: [],
		}));
	});

	afterEach(async () => {
		try {
			await harness?.stop().catch(() => {});
		} finally {
			__setProbeOverrideForTesting(undefined);
		}
	});

	it("stop() shuts down the HTTP server — no more connections accepted", async () => {
		harness = await createDaemonProject("chat-simple");
		const baseUrl = harness.baseUrl;

		// Daemon is alive
		const statusBefore = await httpStatus(`${baseUrl}/health`);
		expect(statusBefore).toBe(200);

		// Stop the daemon
		await harness.stop();

		// Server is gone
		const statusAfter = await httpStatus(`${baseUrl}/health`);
		expect(statusAfter).toBe("ECONNREFUSED");
	});

	it("stop() after WS client connected closes the client", async () => {
		harness = await createDaemonProject("chat-simple");
		const client = await harness.connectWsClient();

		await client.waitForInitialState();

		// Stop the daemon — should close WS connections and shut down cleanly
		// If services leak, this would hang or leave timers running
		await harness.stop();

		// Client should be disconnected — close() should resolve immediately
		// (already closed by server)
		await client.close();
	});
});
