/**
 * Re-capture a real Claude turn that previews a page with html_preview, then publishes it
 * with html_render, answered by conduit's real Page Tool in the pinned browser (1h0n3.19).
 * Costs model usage.
 * pnpm build
 * RUN_EXPENSIVE_E2E=1 npx --no-install vitest run --config vitest.e2e.config.ts \
 *   test/e2e/provider/claude-html-pages-trace-capture.test.ts
 * Copies the captured session to html-preview-render-turn.jsonl only after a successful
 * SDK result with both calls answered. Review before committing.
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Effect, Layer, Option, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { decodeClaudeSDKMessage } from "../../../src/lib/contracts/providers/claude-agent-sdk.js";
import { makePageBrowserInstallLive } from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import {
	DaemonConfigRefLive,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowserInstall } from "../../../src/lib/domain/daemon/Services/page-browser-install.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const RUN_EXPENSIVE = process.env["RUN_EXPENSIVE_E2E"] === "1";
const RESULTS = "test-results/page-tools/claude";
const CACHE = join(
	process.cwd(),
	"node_modules",
	".cache",
	"conduit-page-browser",
);
const PROMPT =
	"Make a small HTML page titled Fruit prices: a heading and a three-row table of fruit and price. " +
	"Check it with mcp__conduit__html_preview, then publish the same HTML and title with mcp__conduit__html_render. " +
	"Then reply with one short sentence.";

const pageBrowser = () =>
	Effect.runPromise(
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
				makePageBrowserInstallLive(CACHE).pipe(
					Layer.provide(DaemonConfigRefLive(makeDaemonConfigFromOptions({}))),
				),
			),
		),
	).then((status) => {
		if (Option.isNone(status) || status.value.state !== "ready")
			throw new Error(
				`the page browser did not install: ${JSON.stringify(status)}`,
			);
		return status.value.executable;
	});

describe.skipIf(!RUN_EXPENSIVE)(
	"Claude page tools trace capture (real SDK)",
	() => {
		it(
			"captures html_preview then html_render answered by the real Page Tool",
			{ timeout: 900_000 },
			async () => {
				const fixturePath = join(
					import.meta.dirname,
					"../../fixtures/claude-sdk-traces/html-preview-render-turn.jsonl",
				);
				const captureDir = mkdtempSync(join(tmpdir(), "conduit-page-capture-"));
				const harness = ProcessHarness.create({
					dist: "dist",
					realSdk: true,
					claudeCaptureDir: captureDir,
				});
				const evidence: Record<string, unknown> = {
					ticket: "conduit-test-1h0n3.19",
					at: new Date().toISOString(),
					fixturePath,
					prompt: PROMPT,
					captured: false,
				};
				try {
					const configPath = join(harness.configDir, "daemon.json");
					writeFileSync(
						configPath,
						JSON.stringify({
							...JSON.parse(readFileSync(configPath, "utf8")),
							pageBrowserPath: await pageBrowser(),
						}),
					);
					await harness.restart();
					const browser = await harness.connect();
					const sessionId = await browser.createSession(
						"Page tools capture",
						undefined,
						"claude",
						{ modelId: "haiku", contextWindow: "" },
					);
					evidence["sessionId"] = sessionId;
					const response = await browser.send(sessionId, PROMPT, 300_000);
					evidence["text"] = response.chunks.join("");
					expect(response.done["status"]).toBe("idle");

					const captured = join(captureDir, `${sessionId}.jsonl`);
					expect(existsSync(captured)).toBe(true);
					const trace = readFileSync(captured, "utf8")
						.split("\n")
						.filter((line) => line.trim() !== "")
						.map((line) => decodeClaudeSDKMessage(JSON.parse(line)));
					const result = trace.find((message) => message.type === "result");
					evidence["result"] = result && {
						subtype: result.subtype,
						is_error: result.is_error,
						total_cost_usd: result.total_cost_usd,
						num_turns: result.num_turns,
						modelUsage: result.modelUsage,
					};
					expect(result).toMatchObject({ subtype: "success", is_error: false });
					const calls = trace.flatMap((message) =>
						message.type === "assistant"
							? message.message.content.flatMap((block) =>
									block.type === "tool_use"
										? [{ id: block.id, name: block.name }]
										: [],
								)
							: [],
					);
					evidence["toolCalls"] = calls;
					const preview = calls.find(
						(call) => call.name === "mcp__conduit__html_preview",
					);
					const render = calls.find(
						(call) => call.name === "mcp__conduit__html_render",
					);
					expect(preview).toBeDefined();
					expect(render).toBeDefined();
					// The tool results as the SDK delivered them, with each block's type.
					const results = trace.flatMap((message) =>
						message.type === "user" && Array.isArray(message.message.content)
							? message.message.content.flatMap((block) =>
									typeof block !== "string" &&
									block.type === "tool_result" &&
									(block.tool_use_id === preview?.id ||
										block.tool_use_id === render?.id)
										? [
												{
													id: block.tool_use_id,
													isError: block.is_error === true,
													blocks: Array.isArray(block.content)
														? block.content.map((part) =>
																part.type === "text"
																	? { type: "text", text: part.text }
																	: { type: part.type },
															)
														: block.content,
												},
											]
										: [],
								)
							: [],
					);
					evidence["toolResults"] = results;
					expect(results.find((r) => r.id === preview?.id)).toMatchObject({
						isError: false,
						blocks: expect.arrayContaining([{ type: "image" }]),
					});
					expect(results.find((r) => r.id === render?.id)?.isError).toBe(false);

					// What conduit stored for this turn, from the live daemon.
					const db = new Database(harness.daemonStorePath(), {
						readonly: true,
					});
					try {
						const stored = db
							.prepare(
								"SELECT type, data FROM events WHERE session_id = ? ORDER BY sequence",
							)
							.all(sessionId) as { type: string; data: string }[];
						evidence["stored"] = {
							events: stored.length,
							pageEvents: stored
								.filter((row) => row.type.startsWith("page."))
								.map((row) => row.type),
							pngBase64: stored.some((row) => row.data.includes("iVBORw0KGgo")),
							toolNames: stored
								.filter((row) => row.type === "tool.started")
								.map((row) => JSON.parse(row.data)["toolName"]),
						};
					} finally {
						db.close();
					}

					writeFileSync(
						fixturePath,
						readFileSync(captured, "utf8")
							.replaceAll(userInfo().homedir, "/home/test")
							.replaceAll(userInfo().username, "test"),
					);
					evidence["captured"] = true;
				} finally {
					try {
						await harness.dispose();
					} finally {
						rmSync(captureDir, { recursive: true, force: true });
						evidence["remainingRunnerPids"] = harness.remainingRunnerPids();
						mkdirSync(RESULTS, { recursive: true });
						writeFileSync(
							join(RESULTS, "capture.json"),
							JSON.stringify(evidence, null, 2),
						);
						expect(harness.remainingRunnerPids()).toEqual([]);
					}
				}
			},
		);
	},
);
