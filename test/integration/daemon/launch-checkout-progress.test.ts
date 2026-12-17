// conduit-test-cjak5.23: a new worktree's checkout percent rides its preparing session's row to
// every client. How that could cost or mislead, written before the code:
// - each percent Git prints re-sends the row to every client, about 100 times a launch;
// - fewer re-sends stop the percent moving, or run it backwards;
// - fewer re-sends lose the end: checkout never shows done, or the session never shows ready.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import type { LaunchStep } from "../../../src/lib/contracts/session-workspace.js";
import type { SessionInfo } from "../../../src/lib/shared-types.js";
import {
	type ProcessBrowser,
	ProcessHarness,
} from "../../helpers/process-harness.js";

const ARTIFACT = "test-results/conduit-test-cjak5.23-checkout-progress.json";
// Enough files that Git prints every percent from 0 to 100.
const FILES = 3000;
const MAX_CHECKOUT_RESENDS = 21;

function commitManyFiles(folder: string) {
	const env = { ...process.env };
	for (const name of Object.keys(env))
		if (name.startsWith("GIT_")) delete env[name];
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", folder, ...args], { env, encoding: "utf8" });
	mkdirSync(folder, { recursive: true });
	git("init", "-b", "main");
	for (let at = 0; at < FILES; at++) {
		const directory = join(folder, `d${Math.floor(at / 500)}`);
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, `f${at}.txt`), `${"x".repeat(2000)}${at}\n`);
	}
	git("add", ".");
	git(
		"-c",
		"user.name=Launch test",
		"-c",
		"user.email=launch@example.test",
		"-c",
		"core.hooksPath=/dev/null",
		"commit",
		"-q",
		"-m",
		"Many files",
	);
}

type Row = Pick<SessionInfo, "launch"> & {
	readonly launchSteps?: readonly LaunchStep[];
};

const rowsOf = (browser: ProcessBrowser, sessionId: string) =>
	browser.frames.flatMap(({ message }) =>
		message["type"] === "session_row" && message["id"] === sessionId
			? [message as Row]
			: [],
	);

const checkoutOf = (row: Row) =>
	row.launchSteps?.find((step) => step.id === "checkout");

describe("A new worktree's checkout progress", () => {
	let harness: ProcessHarness | undefined;
	afterEach(async () => {
		await harness?.dispose();
		harness = undefined;
	});

	it("reaches every client in a bounded number of row re-sends, moving forward to done and ready", async () => {
		harness = ProcessHarness.create({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
		});
		commitManyFiles(harness.projectDir);
		await harness.restart();
		const clients = [await harness.connect(), await harness.connect()];
		for (const client of clients) await client.followSessions();
		const [sender] = clients;
		if (sender === undefined) throw new Error("No client connected");
		const draftId = "checkout-progress-draft";
		await Effect.runPromise(
			sender.rpc.SyncInputDraft({
				key: { draft: draftId },
				text: "Check out many files",
				projectSlug: "process-test",
				originId: sender.originId,
			}),
		);
		const { sessionId } = await Effect.runPromise(
			sender.rpc.CreateSession({
				draftId,
				draftText: "Check out many files",
				title: "Checkout progress",
				newWorktree: true,
				permissionMode: "ask",
				projectSlug: "process-test",
				originId: sender.originId,
				providerId: "claude",
				model: { providerId: "claude", modelId: "sonnet" },
			}),
		);
		for (const client of clients)
			await client.waitFor(
				(message) =>
					message["type"] === "session_row" &&
					message["id"] === sessionId &&
					(message as Row).launch?.phase === "ready",
				0,
			);

		const seen = clients.map((client) => {
			const rows = rowsOf(client, sessionId);
			const percents = rows.flatMap((row) => {
				const checkout = checkoutOf(row);
				return checkout?.status === "running" && checkout.percent !== undefined
					? [checkout.percent]
					: [];
			});
			const done = rows.findIndex((row) => checkoutOf(row)?.status === "done");
			const ready = rows.findIndex((row) => row.launch?.phase === "ready");
			return { rowFrames: rows.length, percents, done, ready };
		});
		mkdirSync("test-results", { recursive: true });
		writeFileSync(
			ARTIFACT,
			`${JSON.stringify({ bead: "conduit-test-cjak5.23", files: FILES, maxCheckoutResends: MAX_CHECKOUT_RESENDS, clients: seen }, null, 2)}\n`,
		);

		for (const { percents, done, ready } of seen) {
			expect(percents.length).toBeLessThanOrEqual(MAX_CHECKOUT_RESENDS);
			expect(new Set(percents).size).toBeGreaterThan(1);
			expect(
				percents.every((percent, at) => percent >= (percents[at - 1] ?? 0)),
			).toBe(true);
			expect(done).toBeGreaterThanOrEqual(0);
			expect(ready).toBeGreaterThan(done);
		}
	});
});
