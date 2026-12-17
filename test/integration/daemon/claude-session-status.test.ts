// A session row's busy/idle is the Run Ledger's active Run, read when the row is (5dwwx.35;
// CONTRACT.md 8.1 2734), over the isolated process harness and the fake Claude process SDK. How it
// could fail:
// 1. the sidebar (shell feed) and the session row (family feed) disagree while a Run is open;
// 2. a row reads idle while the ledger holds the Run, or busy once the Run ended;
// 3. a daemon restart reads the surviving runner's open Run as idle until an event touches the
//    session (the reader's in-memory hand-over is empty after a restart);
// 4. a runner killed mid-run leaves the row busy (a stored status no one settles);
// 5. a fresh connection (a reload) reads a different status than the live page;
// 6. Conduit still appends its own idle status to settle a row (5dwwx.37): busy is derived, so
//    nothing may need one.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ProcessBrowser,
	ProcessHarness,
} from "../../helpers/process-harness.js";

const PROOF = "test-results/5dwwx-35-session-status.json";
const HELD = "local-work-turn";

/** Session statuses Conduit appended itself rather than a provider reporting them. */
const conduitStatuses = (fixture: ProcessHarness) => {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		return db
			.prepare(
				"SELECT session_id, data FROM events WHERE type = 'session.status' AND provider = 'conduit'",
			)
			.all();
	} finally {
		db.close();
	}
};

/** The status of the latest session_row each feed sent for the session. */
const statuses = (browser: ProcessBrowser, sessionId: string) => {
	let feed = "";
	const last: Record<string, unknown> = { shell: null, family: null };
	for (const { message } of browser.frames) {
		if (message["type"] === "shell" || message["type"] === "family")
			feed = String(message["type"]);
		if (message["type"] === "session_row" && message["id"] === sessionId)
			last[feed] = message["status"];
	}
	return last;
};

describe("Session status over the Run Ledger", () => {
	let harness: ProcessHarness | undefined;
	const proof: Record<string, unknown> = {};

	afterEach(async ({ task }) => {
		try {
			await harness?.dispose();
			harness?.assertNoRunners();
		} finally {
			proof[task.name] = {
				...(proof[task.name] as object),
				outcome: task.result?.state === "pass" ? "passed" : "failed",
			};
			mkdirSync("test-results", { recursive: true });
			writeFileSync(PROOF, `${JSON.stringify(proof, null, 2)}\n`);
			harness = undefined;
		}
	});

	const start = async () => {
		const fixture = ProcessHarness.create({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			restartProof: true,
		});
		harness = fixture;
		await fixture.restart();
		return fixture;
	};
	/** A browser following the sidebar and the session's family. */
	const watch = async (fixture: ProcessHarness, sessionId?: string) => {
		const browser = await fixture.connect();
		await browser.followSessions();
		if (sessionId) await browser.followFamily(sessionId);
		return browser;
	};
	/** Waits until both feeds read `status`, recording what they read. */
	const reads = async (
		browser: ProcessBrowser,
		sessionId: string,
		status: "busy" | "idle",
		steps: unknown[],
		label: string,
	) => {
		// test-waits-allow polling: rows are coalesced up to a second after the change.
		await vi
			.waitFor(
				() =>
					expect(statuses(browser, sessionId)).toEqual({
						shell: status,
						family: status,
					}),
				{ timeout: 10_000 },
			)
			.finally(() =>
				steps.push({
					label,
					expected: status,
					...statuses(browser, sessionId),
				}),
			);
	};
	/** Sends the held local-work turn and waits until the SDK holds it. */
	const holdTurn = async (fixture: ProcessHarness, browser: ProcessBrowser) => {
		const sessionId = await browser.createSession("Session status");
		await browser.followFamily(sessionId);
		const sent = browser.send(sessionId, HELD).catch((error: unknown) => error);
		await fixture.waitForMark(
			(mark) => mark.kind === "pre-assistant-held" && mark["prompt"] === HELD,
		);
		return { sessionId, sent };
	};

	it("reads busy while the Run is open, through a daemon restart, and idle after", async () => {
		const name =
			"reads busy while the Run is open, through a daemon restart, and idle after";
		const fixture = await start();
		const browser = await watch(fixture);
		const { sessionId } = await holdTurn(fixture, browser);
		const steps: unknown[] = [];
		proof[name] = { sessionId, steps };
		await reads(browser, sessionId, "busy", steps, "the held turn");
		const reload = await watch(fixture, sessionId);
		await reads(reload, sessionId, "busy", steps, "a reload");
		await reload.close();
		await fixture.kill();
		await fixture.restart();
		const after = await watch(fixture, sessionId);
		await reads(after, sessionId, "busy", steps, "after a daemon restart");
		writeFileSync(join(fixture.root, "release-local-work"), "");
		await reads(after, sessionId, "idle", steps, "after the turn's result");
		const fresh = await watch(fixture, sessionId);
		await reads(fresh, sessionId, "idle", steps, "a reload after the turn");
		await fresh.close();
		expect(conduitStatuses(fixture)).toEqual([]);
	});

	it("reads idle once its runner dies mid-run", async () => {
		const name = "reads idle once its runner dies mid-run";
		const fixture = await start();
		const browser = await watch(fixture);
		const { sessionId, sent } = await holdTurn(fixture, browser);
		const steps: unknown[] = [];
		proof[name] = { sessionId, steps };
		await reads(browser, sessionId, "busy", steps, "the held turn");
		const [dead] = fixture.runnerPids();
		expect(dead && fixture.signalOwnedRunner(dead, "SIGKILL")).toBe(true);
		await reads(browser, sessionId, "idle", steps, "after the runner's loss");
		await sent;
		const reload = await watch(fixture, sessionId);
		await reads(reload, sessionId, "idle", steps, "a reload after the loss");
		await reload.close();
		expect(conduitStatuses(fixture)).toEqual([]);
	});
});
