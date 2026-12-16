/* conduit_session_launch end to end, on a built daemon with the fake Claude SDK:
 * - A drive token launches a session in a New worktree of the Project's Git
 *   checkout. The brief is sent and its turn runs in the worktree. The tool
 *   returns the sessionId and inputId.
 * - Two racing launches and a later retry with the same clientRequestId return
 *   the same ids. The store has one session.created and one admitted input, and
 *   Claude gets the brief once.
 * - The session shows in the browser's sidebar feed and in ListDaemonSessions
 *   as a top-level session.
 * - session.created records launchedBy "lead", the token's name.
 *   conduit_session_list with launchedByMe finds the session.
 * - A mode above the token's ceiling is refused with AboveCeiling. A read
 *   token is refused with Forbidden. Neither creates a session.
 * Every call and reply, and the store's evidence, is written to
 * test-results/mcp-launch/report.json.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import { responseChunks } from "../../helpers/fake-claude-process-sdk.js";
import { connectMcp, type McpExchange } from "../../helpers/mcp-client.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const DIST = resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist");
const gitOverrides = [
	"GIT_DIR",
	"GIT_INDEX_FILE",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
];
const gitEnv = { ...process.env };
for (const key of gitOverrides) delete gitEnv[key];
const git = (directory: string, ...args: string[]) =>
	execFileSync("git", ["-C", directory, ...args], {
		env: gitEnv,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

describe("MCP launch", () => {
	let harness: ProcessHarness | undefined;
	const exchanges: McpExchange[] = [];
	const evidence: Record<string, unknown> = {};

	afterEach(async () => {
		const logs = harness?.logTail;
		try {
			await harness?.dispose();
		} finally {
			mkdirSync("test-results/mcp-launch", { recursive: true });
			writeFileSync(
				"test-results/mcp-launch/report.json",
				JSON.stringify(
					{ evidence, exchanges, proof: harness?.proof(), logs },
					null,
					2,
				),
			);
			harness = undefined;
		}
	});

	it("launches one session in a new worktree per request id, within the token's ceiling", async () => {
		for (const key of gitOverrides) vi.stubEnv(key, undefined);
		const fixture = ProcessHarness.create({
			dist: DIST,
			foregroundCli: true,
			capabilityModels: [
				{
					id: "sonnet",
					name: "Sonnet",
					providerId: "claude",
					variants: { low: {}, high: {} },
				},
			],
		});
		harness = fixture;
		const remote = join(fixture.root, "origin.git");
		const seed = join(fixture.root, "seed");
		git(fixture.root, "init", "--bare", remote);
		git(fixture.root, "init", "-b", "main", seed);
		git(
			seed,
			"-c",
			"user.name=Launch test",
			"-c",
			"user.email=launch@example.test",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"--allow-empty",
			"-m",
			"Initial commit",
		);
		git(seed, "push", remote, "main");
		git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
		git(fixture.root, "clone", remote, fixture.projectDir);
		await fixture.restart();
		const browser = await fixture.connect();

		const token = async (name: string, access: string, ceiling: string) => {
			const args = [
				"mcp",
				"token",
				"create",
				"--name",
				name,
				"--access",
				access,
				"--ceiling",
				ceiling,
			];
			const created = await fixture.runCli(args);
			exchanges.push({ call: "cli", request: args, reply: created });
			const secret = created.output.match(/^([A-Za-z0-9_-]{43})$/m)?.[1];
			if (!secret) throw new Error(`no token in: ${created.output}`);
			return secret;
		};
		const lead = await token("lead", "drive", "acceptEdits");
		const watcher = await token("watcher", "read", "ask");
		const clients = await Promise.all([
			connectMcp(fixture.baseUrl, lead, exchanges),
			connectMcp(fixture.baseUrl, lead, exchanges),
			connectMcp(fixture.baseUrl, watcher, exchanges),
		]);
		const [first, second, reader] = clients;
		const storeRows = <Row>(sql: string, ...params: string[]) => {
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			try {
				return db.prepare(sql).all(...params) as Row[];
			} finally {
				db.close();
			}
		};
		const createdCount = () =>
			storeRows<{ count: number }>(
				"SELECT COUNT(*) AS count FROM events WHERE type = 'session.created'",
			)[0]?.count;

		try {
			const capabilities = await first.callTool("conduit_capabilities", {
				projectSlug: "process-test",
			});
			const provider = (
				capabilities.structuredContent as {
					providers: { id: string; driver: string }[];
				}
			).providers.find(({ driver }) => driver === "claude")?.id;
			if (!provider) throw new Error("no Claude account in capabilities");

			const brief = "Summarise this repository";
			const launch = {
				projectSlug: "process-test",
				brief,
				provider,
				model: "sonnet",
				title: "MCP launch",
				clientRequestId: "task-1",
			};
			const raced = await Promise.all(
				[first, second].map((client) =>
					client.callTool("conduit_session_launch", launch),
				),
			);
			for (const reply of raced) expect(reply.isError).not.toBe(true);
			const ids = raced[0]?.structuredContent as {
				sessionId: string;
				inputId: string;
			};
			expect(ids).toEqual({
				sessionId: expect.stringMatching(/^ses_/),
				inputId: expect.any(String),
			});
			expect(raced[1]?.structuredContent).toEqual(ids);

			const row = await browser.waitFor(
				(message) =>
					message["type"] === "session_row" && message["id"] === ids.sessionId,
			);
			expect(row).toMatchObject({
				projectSlug: "process-test",
				title: "MCP launch",
			});
			await browser.waitForTurnEnd(ids.sessionId, 0, undefined, ids.inputId);
			const retry = await first.callTool("conduit_session_launch", launch);
			expect(retry.structuredContent).toEqual(ids);

			const events = storeRows<{ type: string; data: string }>(
				"SELECT type, data FROM events WHERE session_id = ? AND type IN ('session.created', 'input.admitted') ORDER BY sequence",
				ids.sessionId,
			).map(({ type, data }) => ({
				type,
				data: JSON.parse(data) as Record<string, unknown>,
			}));
			evidence["events"] = events.map(({ type, data }) => ({
				type,
				launchedBy: data["launchedBy"],
				sameInput: type === "input.admitted" && data["inputId"] === ids.inputId,
			}));
			expect(evidence["events"]).toEqual([
				{ type: "session.created", launchedBy: "lead", sameInput: false },
				{ type: "input.admitted", launchedBy: undefined, sameInput: true },
			]);
			const prompts = fixture
				.claudeOptions()
				.filter(({ prompt }) => prompt === brief);
			evidence["briefPrompts"] = prompts.length;
			expect(prompts).toHaveLength(1);

			const transcript = await reader.callTool("conduit_session_read", {
				sessionId: ids.sessionId,
			});
			expect(transcript.structuredContent).toMatchObject({
				items: [
					expect.objectContaining({ role: "user", text: brief }),
					expect.objectContaining({
						role: "assistant",
						text: responseChunks(brief).join(""),
					}),
				],
			});

			const listed = (
				await sendRpcRequest(join(fixture.configDir, "relay.sock"), {
					_tag: "ListDaemonSessions",
					projectSlug: "process-test",
					scope: "process-test",
				})
			).sessions.find(({ id }) => id === ids.sessionId);
			expect(listed).toMatchObject({ title: "MCP launch", launchedBy: "lead" });
			expect(listed?.parentID).toBeUndefined();
			const worktree = listed?.workspace?.worktrees[fixture.projectDir];
			if (!worktree) throw new Error("the launch has no worktree");
			expect(worktree).not.toBe(fixture.projectDir);
			const branch = git(worktree, "branch", "--show-current");
			evidence["worktree"] = {
				newBranch: branch !== "" && branch !== "main",
				turnRanThere: prompts[0]?.options["cwd"] === worktree,
			};
			expect(evidence["worktree"]).toEqual({
				newBranch: true,
				turnRanThere: true,
			});

			const mine = await first.callTool("conduit_session_list", {
				projectSlug: "process-test",
				launchedByMe: true,
			});
			expect(mine.structuredContent).toEqual({
				sessions: [
					expect.objectContaining({ id: ids.sessionId, launchedBy: "lead" }),
				],
			});

			const before = createdCount();
			const refusals = [
				[
					first,
					{ ...launch, clientRequestId: "task-2", permissionMode: "full" },
					"AboveCeiling",
				],
				[reader, { ...launch, clientRequestId: "task-3" }, "Forbidden"],
			] as const;
			for (const [client, input, code] of refusals) {
				const refused = await client.callTool("conduit_session_launch", input);
				expect(refused.isError).toBe(true);
				expect(JSON.stringify(refused.content)).toContain(code);
			}
			evidence["sessionsCreatedByRefusals"] =
				(createdCount() ?? 0) - (before ?? 0);
			expect(evidence["sessionsCreatedByRefusals"]).toBe(0);
		} finally {
			await Promise.all(clients.map((client) => client.close()));
		}
	});
});
