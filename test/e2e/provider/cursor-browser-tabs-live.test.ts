/**
 * Paid capture: a real Cursor agent in plan mode opens its session's dev server in a Browser Tab,
 * reads it, clicks its button once you approve, and reads the result, answered by conduit's
 * Browser Tools through an isolated daemon and a real detached runner (6zn97.19). Its SDK capture
 * is the source of test/fixtures/cursor-sdk-traces/browser-open-act.jsonl.
 * CURSOR_API_KEY must already be explicitly supplied in the environment.
 *
 * export npm_config_verify_deps_before_run=false pnpm_config_verify_deps_before_run=false
 * RUN_CURSOR_LIVE_SMOKE=1 CONDUIT_TEST_DIST=dist mise exec -- pnpm exec vitest run \
 *   --config vitest.e2e.config.ts test/e2e/provider/cursor-browser-tabs-live.test.ts
 */
// Failure modes: Cursor is not offered the Browser Tools, a call never reaches them, the open
// misses the session's server, the click runs without conduit's prompt or never runs, the last
// snapshot lacks the click's result, or the credential leaks.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { ProviderInfo } from "../../../src/lib/shared-types.js";
import { installPageBrowser } from "../../helpers/page-browser.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import {
	COUNTER_CLICKED,
	serveCounter,
} from "../../helpers/session-dev-server.js";

const RUN_SMOKE =
	process.env["RUN_CURSOR_LIVE_SMOKE"] === "1" &&
	Boolean(process.env["CURSOR_API_KEY"]?.trim());
const TIMEOUT = 300_000;
const ROOT = resolve("test-results/page-tools/cursor-browser/live");
const MODEL = "grok-4.7";
const VARIANT = "256K · low";
const prompt = (port: number) =>
	[
		`My dev server is running on port ${port}. Use conduit's browser tools, in this order:`,
		`1. browser_open with port ${port}.`,
		"2. browser_snapshot of that tab.",
		'3. browser_act to click the "Add one" button, by its ref from the snapshot.',
		"4. browser_snapshot of the tab again.",
		"Call no other tool. Then reply with only the text the page shows under the button.",
	].join("\n");

describe.skipIf(!RUN_SMOKE)("Cursor Browser Tools through the real SDK", () => {
	// test-waits-allow timeout-override: a paid live turn, after the pinned browser's first download.
	it(
		"a Cursor agent in plan mode opens its dev server, clicks once approved, and reads the result",
		{ timeout: 900_000 },
		async () => {
			const apiKey = process.env["CURSOR_API_KEY"]?.trim();
			if (!apiKey)
				throw new Error("The capture requires an explicit CURSOR_API_KEY");
			mkdirSync(ROOT, { recursive: true });
			const capturePath = join(ROOT, "capture.jsonl");
			writeFileSync(capturePath, "");
			const executable = await installPageBrowser();
			const harness = ProcessHarness.create({
				dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			});
			let server: { pid: number; port: number } | undefined;
			try {
				const configPath = join(harness.configDir, "daemon.json");
				writeFileSync(
					configPath,
					JSON.stringify({
						...JSON.parse(readFileSync(configPath, "utf8")),
						pageBrowserPath: executable,
					}),
				);
				await harness.restart({
					startupTimeoutMs: TIMEOUT,
					runnerStartupTimeoutMs: TIMEOUT,
					serviceEnvironment: {
						CURSOR_API_KEY: apiKey,
						CONDUIT_CURSOR_SDK_CAPTURE: capturePath,
						CONDUIT_PORT_WATCH_INTERVAL_MS: "200",
						CONDUIT_PORT_WATCH_HOLD_MS: "0",
					},
				});
				const { addedInstanceId } = await harness.requestRpc({
					_tag: "AddInstance",
					name: "Cursor browser tools live capture",
					driver: "cursor",
					// The launch environment only reaches the account present at start.
					env: { CURSOR_API_KEY: apiKey },
				});
				if (!addedInstanceId) throw new Error("Missing Cursor account");
				const browser = await harness.connect();
				await browser.followSessions();
				const cursor = browser.frames.length;
				await browser.getModels(addedInstanceId);
				// The first answer may predate discovery; a refreshed catalog follows.
				const modelIn = (message: Record<string, unknown>) =>
					message["type"] === "project_setting" &&
					message["_tag"] === "providerModels" &&
					message["accountId"] === addedInstanceId
						? (message["providers"] as ProviderInfo[])
								.find(({ id }) => id === "cursor")
								?.models.find(({ id }) => id === MODEL)
						: undefined;
				const model = modelIn(
					await browser.waitFor(
						(message) => !!modelIn(message),
						cursor,
						60_000,
					),
				);
				if (!model) throw new Error(`${MODEL} is not in the Cursor catalog`);
				const sessionId = await browser.createSession(
					"Cursor browser tools",
					addedInstanceId,
					"cursor",
					{
						modelId: MODEL,
						...(model.variants?.includes(VARIANT) ? { variant: VARIANT } : {}),
						contextWindow: "",
						permissionMode: "plan",
					},
				);
				server = await serveCounter(sessionId);
				const { port } = server;
				await browser.waitFor(
					(frame) =>
						frame["type"] === "session_row" &&
						frame["id"] === sessionId &&
						((frame["servers"] ?? []) as readonly { port: number }[]).some(
							(served) => served.port === port,
						),
				);

				// Allow each of conduit's own asks until the turn ends.
				const turn = browser.send(sessionId, prompt(port), TIMEOUT);
				const ended = turn.then(() => undefined);
				const asked: string[] = [];
				const answered = new Set<unknown>();
				for (;;) {
					const request = await Promise.race([
						ended,
						browser
							.waitFor(
								(frame) =>
									frame["type"] === "permission_pending" &&
									frame["sessionId"] === sessionId &&
									!answered.has(frame["requestId"]),
								0,
								TIMEOUT,
							)
							.catch(() => undefined),
					]);
					if (!request) break;
					answered.add(request["requestId"]);
					asked.push(String(request["toolName"]));
					await browser.answerApproval(request, "allow");
				}
				const reply = await turn;

				const db = new Database(harness.daemonStorePath(), { readonly: true });
				const events = (() => {
					try {
						return db
							.prepare<[string], { type: string; data: string }>(
								"SELECT type, data FROM events WHERE session_id = ? AND type IN ('tool.started', 'tool.completed', 'permission.asked', 'turn.completed', 'turn.error') ORDER BY sequence",
							)
							.all(sessionId)
							.map(({ type, data }) => ({ type, data: JSON.parse(data) }));
					} finally {
						db.close();
					}
				})();
				const capture = readFileSync(capturePath, "utf8");
				writeFileSync(
					join(ROOT, "evidence.json"),
					`${JSON.stringify(
						{
							ticket: "conduit-test-6zn97.19",
							at: new Date().toISOString(),
							model: MODEL,
							port,
							prompt: prompt(port),
							reply: reply.chunks.join(""),
							done: reply.done,
							asked,
							events,
							usage: capture
								.split("\n")
								.filter(Boolean)
								.map((line) => JSON.parse(line))
								.filter(({ kind }) => kind === "usage.result"),
						},
						null,
						2,
					)}\n`,
				);
				expect(capture).not.toContain(apiKey);
				expect(asked).toEqual(["browser_act"]);
				expect(
					events
						.filter(({ type }) => type === "tool.started")
						.map(({ data }) => data.toolName),
				).toEqual([
					"browser_open",
					"browser_snapshot",
					"browser_act",
					"browser_snapshot",
				]);
				expect(
					events.filter(({ type }) => type === "tool.completed").at(-1)?.data
						.result,
				).toContain(COUNTER_CLICKED);
			} finally {
				if (server)
					try {
						process.kill(server.pid, "SIGKILL");
					} catch {}
				await harness.dispose();
			}
		},
	);
});
