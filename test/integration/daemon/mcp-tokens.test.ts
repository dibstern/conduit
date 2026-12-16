/* The MCP tracer end to end, on a built daemon and CLI:
 * - The CLI mints a token, lists it with its last use, and revokes it.
 * - An MCP SDK client lists Projects through /mcp with that token, while a PIN
 *   guards the browser UI.
 * - /mcp refuses a missing, unknown or revoked token (401) and any request
 *   carrying an Origin, same-origin included (403).
 * - The token file holds no raw token and is owner-only.
 * Every call and reply is written to test-results/mcp-tokens/report.json.
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	connectMcp,
	type McpExchange,
	postMcp,
} from "../../helpers/mcp-client.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const DIST = resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist");

describe("MCP tokens and /mcp", () => {
	let harness: ProcessHarness | undefined;
	const exchanges: McpExchange[] = [];

	afterEach(async () => {
		const logs = harness?.logTail;
		try {
			await harness?.dispose();
		} finally {
			mkdirSync("test-results/mcp-tokens", { recursive: true });
			writeFileSync(
				"test-results/mcp-tokens/report.json",
				JSON.stringify({ exchanges, proof: harness?.proof(), logs }, null, 2),
			);
			harness = undefined;
		}
	});

	it("serves conduit_project_list to a CLI-minted token until it is revoked", async () => {
		const fixture = ProcessHarness.create({ dist: DIST, foregroundCli: true });
		harness = fixture;
		await fixture.restart({ skipBrowserProbe: true });
		await fixture.requestRpc({ _tag: "SetPin", pin: "1234" });
		const cli = async (args: string[]) => {
			const result = await fixture.runCli(["mcp", "token", ...args]);
			exchanges.push({ call: "cli", request: args, reply: result });
			return result;
		};

		const created = await cli([
			"create",
			"--name",
			"e2e",
			"--access",
			"read",
			"--ceiling",
			"ask",
		]);
		expect(created.code).toBe(0);
		const token = created.output.match(/^([A-Za-z0-9_-]{43})$/m)?.[1];
		expect(token).toBeDefined();
		if (!token) return;
		expect(
			(
				await cli([
					"create",
					"--name",
					"e2e",
					"--access",
					"read",
					"--ceiling",
					"ask",
				])
			).code,
		).not.toBe(0);
		expect((await cli(["list"])).output).toMatch(/e2e\s+read\s+ask\s+never/);

		const mcp = await connectMcp(fixture.baseUrl, token, exchanges);
		try {
			const { tools } = await mcp.listTools();
			expect(tools.map((tool) => tool.name)).toEqual([
				"conduit_project_list",
				"conduit_capabilities",
				"conduit_session_list",
				"conduit_session_read",
				"conduit_session_launch",
				"conduit_session_wait",
				"conduit_session_send",
				"conduit_session_answer",
				"conduit_session_interrupt",
			]);
			const listed = await mcp.callTool("conduit_project_list");
			expect(listed.isError).not.toBe(true);
			expect(listed.structuredContent).toEqual({
				projects: [
					{
						slug: "process-test",
						name: expect.any(String),
						folders: [fixture.projectDir],
					},
				],
			});
		} finally {
			await mcp.close();
		}
		expect((await cli(["list"])).output).not.toMatch(
			/e2e\s+read\s+ask\s+never/,
		);

		const tokenFile = join(fixture.configDir, "credentials", "mcp-tokens.json");
		expect(readFileSync(tokenFile, "utf8")).not.toContain(token);
		expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

		const bearer = { authorization: `Bearer ${token}` };
		expect((await postMcp(fixture.baseUrl, {}, exchanges)).status).toBe(401);
		expect(
			(
				await postMcp(
					fixture.baseUrl,
					{ authorization: `Bearer ${"x".repeat(43)}` },
					exchanges,
				)
			).status,
		).toBe(401);
		for (const origin of [fixture.baseUrl, "https://example.com"])
			expect(
				(await postMcp(fixture.baseUrl, { ...bearer, origin }, exchanges))
					.status,
			).toBe(403);
		expect((await postMcp(fixture.baseUrl, bearer, exchanges)).status).toBe(
			200,
		);

		expect((await cli(["revoke", "e2e"])).code).toBe(0);
		expect((await cli(["revoke", "e2e"])).code).not.toBe(0);
		expect((await postMcp(fixture.baseUrl, bearer, exchanges)).status).toBe(
			401,
		);
		expect((await cli(["list"])).output).not.toContain("e2e");
	});
});
