/* conduit_session_wait end to end, on a built daemon with the fake Claude SDK.
 * A drive token launches three sessions; a read token waits on each launch's
 * input:
 * - A plain brief: idle once its Run has ended, with runOutcome completed and
 *   a cursor that conduit_session_read starts at the brief.
 * - An AskUserQuestion: needs_answer, with the open question's tool id (the
 *   store's prompt id) and its questions.
 * - A Bash permission prompt: needs_approval, never needs_answer.
 * Every call and reply, and the store's open prompts, is written to
 * test-results/mcp-wait/report.json.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { connectMcp, type McpExchange } from "../../helpers/mcp-client.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const DIST = resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist");

describe("MCP wait", () => {
	let harness: ProcessHarness | undefined;
	const exchanges: McpExchange[] = [];
	const evidence: Record<string, unknown> = {};

	afterEach(async () => {
		const logs = harness?.logTail;
		try {
			await harness?.dispose();
		} finally {
			mkdirSync("test-results/mcp-wait", { recursive: true });
			writeFileSync(
				"test-results/mcp-wait/report.json",
				JSON.stringify(
					{ evidence, exchanges, proof: harness?.proof(), logs },
					null,
					2,
				),
			);
			harness = undefined;
		}
	});

	it("waits for a launched input's Run to end, or for its question or approval", async () => {
		const fixture = ProcessHarness.create({
			dist: DIST,
			foregroundCli: true,
			capabilityModels: [
				{ id: "sonnet", name: "Sonnet", providerId: "claude", variants: {} },
			],
		});
		harness = fixture;
		await fixture.restart({ skipBrowserProbe: true });
		const token = async (name: string, access: string) => {
			const args = ["mcp", "token", "create", "--name", name];
			args.push("--access", access, "--ceiling", "ask");
			const created = await fixture.runCli(args);
			exchanges.push({ call: "cli", request: args, reply: created });
			const secret = created.output.match(/^([A-Za-z0-9_-]{43})$/m)?.[1];
			if (!secret) throw new Error(`no token in: ${created.output}`);
			return secret;
		};
		const clients = await Promise.all([
			connectMcp(fixture.baseUrl, await token("lead", "drive"), exchanges),
			connectMcp(fixture.baseUrl, await token("watcher", "read"), exchanges),
		]);
		const [lead, watcher] = clients;
		const openPrompts = (sessionId: string) => {
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			try {
				return db
					.prepare(
						"SELECT id, type, tool_name AS toolName FROM pending_approvals WHERE session_id = ? AND status = 'pending'",
					)
					.all(sessionId) as { id: string; type: string; toolName: string }[];
			} finally {
				db.close();
			}
		};

		try {
			const capabilities = await lead.callTool("conduit_capabilities", {
				projectSlug: "process-test",
			});
			const provider = (
				capabilities.structuredContent as {
					providers: { id: string; driver: string }[];
				}
			).providers.find(({ driver }) => driver === "claude")?.id;
			if (!provider) throw new Error("no Claude account in capabilities");
			/** Launches a brief, then waits on its input with the read token. */
			const launchAndWait = async (brief: string) => {
				const launched = await lead.callTool("conduit_session_launch", {
					projectSlug: "process-test",
					brief,
					provider,
					model: "sonnet",
					workspace: "local",
					clientRequestId: brief,
				});
				expect(launched.isError).not.toBe(true);
				const ids = launched.structuredContent as {
					sessionId: string;
					inputId: string;
				};
				const waited = await watcher.callTool("conduit_session_wait", {
					sessionId: ids.sessionId,
					afterInputId: ids.inputId,
					timeoutSeconds: 20,
				});
				expect(waited.isError).not.toBe(true);
				return { ...ids, waited: waited.structuredContent };
			};

			const brief = "Summarise this repository";
			const done = await launchAndWait(brief);
			const cursor = (done.waited as { cursor?: string }).cursor;
			expect(done.waited).toEqual({
				state: "idle",
				runOutcome: "completed",
				cursor: expect.any(String),
			});
			const transcript = await watcher.callTool("conduit_session_read", {
				sessionId: done.sessionId,
				cursor,
			});
			expect(transcript.structuredContent).toMatchObject({
				items: [
					expect.objectContaining({ role: "user", text: brief }),
					expect.objectContaining({ role: "assistant" }),
				],
			});

			const asked = await launchAndWait("question-wait");
			const [question] = openPrompts(asked.sessionId);
			evidence["questionPrompt"] = question;
			expect(question).toMatchObject({ type: "question" });
			expect(asked.waited).toEqual({
				state: "needs_answer",
				openQuestions: {
					toolId: question?.id,
					// The fake's question, as the store records it for the browser.
					questions: [
						{
							question: "Continue?",
							header: "Runner",
							options: [
								{ label: "Continue", description: "Continue the turn" },
							],
							multiSelect: false,
							custom: true,
						},
					],
				},
				cursor: expect.any(String),
			});

			const approval = await launchAndWait("approval-wait");
			evidence["approvalPrompts"] = openPrompts(approval.sessionId);
			expect(evidence["approvalPrompts"]).toEqual([
				expect.objectContaining({ type: "permission", toolName: "Bash" }),
			]);
			expect(approval.waited).toEqual({
				state: "needs_approval",
				cursor: expect.any(String),
			});
			evidence["waits"] = [done, asked, approval];
		} finally {
			await Promise.all(clients.map((client) => client.close()));
		}
	});
});
