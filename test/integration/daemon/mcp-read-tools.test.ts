/* The MCP read tools end to end, on a built daemon, with a read token:
 * - conduit_capabilities lists the Claude account's models in the Project,
 *   with their effort choices, every permission mode and the token's ceiling.
 * - conduit_session_list lists the Project's session with its state and
 *   filters by state. The browser launched it, so launchedBy is null and
 *   launchedByMe finds nothing.
 * - conduit_session_read pages the session's history in conduit_thread_read's
 *   format, following nextCursor to the end.
 * - An unknown Project or session is a tool error naming UnknownProject or
 *   UnknownSession, and the server keeps answering.
 * Every call and reply is written to test-results/mcp-read-tools/report.json.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { responseChunks } from "../../helpers/fake-claude-process-sdk.js";
import { connectMcp, type McpExchange } from "../../helpers/mcp-client.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const DIST = resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist");

describe("MCP read tools", () => {
	let harness: ProcessHarness | undefined;
	const exchanges: McpExchange[] = [];

	afterEach(async () => {
		const logs = harness?.logTail;
		try {
			await harness?.dispose();
		} finally {
			mkdirSync("test-results/mcp-read-tools", { recursive: true });
			writeFileSync(
				"test-results/mcp-read-tools/report.json",
				JSON.stringify({ exchanges, proof: harness?.proof(), logs }, null, 2),
			);
			harness = undefined;
		}
	});

	it("reads capabilities, sessions and history with a read token", async () => {
		const fixture = await ProcessHarness.start({
			dist: DIST,
			foregroundCli: true,
			capabilityModels: [
				{
					id: "sonnet",
					name: "Sonnet",
					providerId: "claude",
					variants: { low: {}, high: {} },
					contextWindowOptions: [{ value: "200k", label: "200K" }],
				},
			],
		});
		harness = fixture;
		const browser = await fixture.connect();
		const sessionId = await browser.createSession("MCP read");
		const prompts = ["first question", "second question"];
		for (const prompt of prompts) await browser.send(sessionId, prompt);

		const args = [
			"mcp",
			"token",
			"create",
			"--name",
			"reader",
			"--access",
			"read",
			"--ceiling",
			"ask",
		];
		const created = await fixture.runCli(args);
		exchanges.push({ call: "cli", request: args, reply: created });
		const token = created.output.match(/^([A-Za-z0-9_-]{43})$/m)?.[1];
		if (!token) throw new Error(`no token in: ${created.output}`);

		const mcp = await connectMcp(fixture.baseUrl, token, exchanges);
		try {
			const capabilities = await mcp.callTool("conduit_capabilities", {
				projectSlug: "process-test",
			});
			expect(capabilities.isError).not.toBe(true);
			expect(capabilities.structuredContent).toEqual({
				providers: expect.arrayContaining([
					expect.objectContaining({
						driver: "claude",
						vendors: [
							expect.objectContaining({
								models: [
									expect.objectContaining({
										id: "sonnet",
										variants: expect.arrayContaining(["low", "high"]),
									}),
								],
							}),
						],
					}),
				]),
				permissionModes: ["ask", "acceptEdits", "auto", "full"],
				ceiling: "ask",
			});

			const session = {
				id: sessionId,
				title: "MCP read",
				state: "idle",
				provider: expect.any(String),
				model: expect.anything(),
				launchedBy: null,
			};
			const list = (input: Record<string, unknown>) =>
				mcp.callTool("conduit_session_list", {
					projectSlug: "process-test",
					...input,
				});
			expect((await list({})).structuredContent).toEqual({
				sessions: [session],
			});
			expect((await list({ state: "idle" })).structuredContent).toEqual({
				sessions: [session],
			});
			for (const input of [{ state: "running" }, { launchedByMe: true }])
				expect((await list(input)).structuredContent).toEqual({
					sessions: [],
				});

			const items: unknown[] = [];
			let cursor: string | undefined;
			do {
				const page = await mcp.callTool("conduit_session_read", {
					sessionId,
					limit: 1,
					...(cursor ? { cursor } : {}),
				});
				expect(page.isError).not.toBe(true);
				const content = page.structuredContent as {
					items: unknown[];
					nextCursor?: string;
				};
				expect(content.items).toHaveLength(1);
				items.push(...content.items);
				cursor = content.nextCursor;
			} while (cursor);
			expect(items).toEqual(
				prompts.flatMap((prompt) => [
					expect.objectContaining({ role: "user", text: prompt }),
					expect.objectContaining({
						role: "assistant",
						text: responseChunks(prompt).join(""),
						interrupted: false,
					}),
				]),
			);

			for (const [tool, input, code] of [
				["conduit_capabilities", { projectSlug: "nope" }, "UnknownProject"],
				["conduit_session_list", { projectSlug: "nope" }, "UnknownProject"],
				["conduit_session_read", { sessionId: "ses_nope" }, "UnknownSession"],
			] as const) {
				const refused = await mcp.callTool(tool, input);
				expect(refused.isError).toBe(true);
				expect(JSON.stringify(refused.content)).toContain(code);
			}
			expect((await list({})).structuredContent).toEqual({
				sessions: [session],
			});
		} finally {
			await mcp.close();
		}
	});
});
