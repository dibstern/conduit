/**
 * Paid capture: a real Cursor agent previews a page with html_preview, then
 * publishes it with html_render, answered by conduit's Page Tool through an
 * isolated daemon and a real detached runner (1h0n3.20). Its SDK capture is
 * the source of test/fixtures/cursor-sdk-traces/html-preview-render.jsonl.
 * CURSOR_API_KEY must already be explicitly supplied in the environment.
 *
 * export npm_config_verify_deps_before_run=false pnpm_config_verify_deps_before_run=false
 * RUN_CURSOR_LIVE_SMOKE=1 CONDUIT_TEST_DIST=dist mise exec -- pnpm exec vitest run \
 *   --config vitest.e2e.config.ts test/e2e/provider/cursor-html-pages-live.test.ts
 */
// Failure modes: Cursor is not offered the page tools, a call never reaches the
// Page Tool, the model is not sent the screenshots, nothing is previewed or
// published, image bytes reach the event store, or the credential leaks.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Effect, Layer, Option, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { makePageBrowserInstallLive } from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import {
	DaemonConfigRefLive,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowserInstall } from "../../../src/lib/domain/daemon/Services/page-browser-install.js";
import type { ProviderInfo } from "../../../src/lib/shared-types.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const RUN_SMOKE =
	process.env["RUN_CURSOR_LIVE_SMOKE"] === "1" &&
	Boolean(process.env["CURSOR_API_KEY"]?.trim());
const TIMEOUT = 300_000;
const ROOT = resolve("test-results/page-tools/cursor/live");
const MODEL = "grok-4.7";
const VARIANT = "256K · low";
const HTML =
	'<section style="font-family: var(--font-sans); color: var(--color-text)"><h2>Release checklist</h2><ul><li>Schema drift clean</li><li>Replay green</li></ul></section>';
const PROMPT = [
	"Call html_preview once with exactly the html below, then call html_render once with the same html and the title Release checklist.",
	"Call no other tool. After publishing, reply with only DONE.",
	"",
	HTML,
].join("\n");

const pinnedBrowser = async () => {
	const status = await Effect.runPromise(
		Effect.gen(function* () {
			const install = yield* PageBrowserInstall;
			yield* install.followSettings;
			return yield* install.changes.pipe(
				Stream.filter(
					(status) => status.state === "ready" || status.state === "failed",
				),
				Stream.runHead,
			);
		}).pipe(
			Effect.provide(
				makePageBrowserInstallLive(
					join(process.cwd(), "node_modules", ".cache", "conduit-page-browser"),
				).pipe(
					Layer.provide(DaemonConfigRefLive(makeDaemonConfigFromOptions({}))),
				),
			),
		),
	);
	if (Option.isNone(status) || status.value.state !== "ready")
		throw new Error(`the pinned page browser did not install: ${status}`);
	return status.value.executable;
};

describe.skipIf(!RUN_SMOKE)("Cursor page tools through the real SDK", () => {
	// test-waits-allow timeout-override: a paid live turn, after the pinned browser's first download.
	it(
		"a Cursor agent previews a page and publishes it through conduit's Page Tool",
		{ timeout: 900_000 },
		async () => {
			const apiKey = process.env["CURSOR_API_KEY"]?.trim();
			if (!apiKey)
				throw new Error("The capture requires an explicit CURSOR_API_KEY");
			mkdirSync(ROOT, { recursive: true });
			const capturePath = join(ROOT, "capture.jsonl");
			writeFileSync(capturePath, "");
			const executable = await pinnedBrowser();
			const harness = ProcessHarness.create({
				dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			});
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
					},
				});
				const { addedInstanceId } = await harness.requestRpc({
					_tag: "AddInstance",
					name: "Cursor page tools live capture",
					driver: "cursor",
					// The launch environment only reaches the account present at start.
					env: { CURSOR_API_KEY: apiKey },
				});
				if (!addedInstanceId) throw new Error("Missing Cursor account");
				const browser = await harness.connect();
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
					"Cursor page tools",
					addedInstanceId,
					"cursor",
					{
						modelId: MODEL,
						...(model.variants?.includes(VARIANT) ? { variant: VARIANT } : {}),
						contextWindow: "",
						permissionMode: "ask",
					},
				);
				const reply = await browser.send(sessionId, PROMPT, TIMEOUT);
				const db = new Database(harness.daemonStorePath(), { readonly: true });
				const events = (() => {
					try {
						return db
							.prepare<[string], { type: string; data: string }>(
								"SELECT type, data FROM events WHERE session_id = ? AND type IN ('tool.started', 'tool.completed', 'page.previewed', 'page.published', 'turn.completed', 'turn.error') ORDER BY sequence",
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
							ticket: "conduit-test-1h0n3.20",
							at: new Date().toISOString(),
							model: MODEL,
							prompt: PROMPT,
							reply: reply.chunks.join(""),
							done: reply.done,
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
				expect(events.map(({ type }) => type)).toEqual(
					expect.arrayContaining(["page.previewed", "page.published"]),
				);
			} finally {
				await harness.dispose();
			}
		},
	);
});
