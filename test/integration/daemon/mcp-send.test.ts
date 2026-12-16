/* conduit_session_send, conduit_session_answer and conduit_session_interrupt end
 * to end, on a built daemon with the fake Claude SDK. A drive token with an
 * acceptEdits ceiling ("lead") drives four sessions, and a drive token with an
 * ask ceiling ("junior") is refused one:
 * - An AskUserQuestion: send is refused with NeedsAnswer naming the question.
 *   answer resumes the turn and its retry is a no-op; a send after it returns
 *   an inputId that wait reaches idle on, and its retry returns the same id.
 * - A Bash permission prompt: answer refuses it with NotAQuestion.
 * - A turn that runs until Stop: a steer is admitted as a steer, interrupt stops
 *   the Run, wait on the brief reports idle with runOutcome interrupted, and a
 *   retried interrupt is a no-op.
 * - junior's send to lead's acceptEdits session: AboveCeiling.
 * Every call and reply, and the store's prompts and inputs, is written to
 * test-results/mcp-send/report.json.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { connectMcp, type McpExchange } from "../../helpers/mcp-client.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const DIST = resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist");

type Reply = Awaited<
	ReturnType<Awaited<ReturnType<typeof connectMcp>>["callTool"]>
>;

/** A refused call's typed error, as mcp-route's errorReply carries it. */
const refusal = (reply: Reply) => {
	expect(reply.isError).toBe(true);
	const [content] = reply.content as { type: string; text: string }[];
	return JSON.parse(content?.text ?? "{}") as { code: string; message: string };
};

describe("MCP send, answer and interrupt", () => {
	let harness: ProcessHarness | undefined;
	const exchanges: McpExchange[] = [];
	const evidence: Record<string, unknown> = {};

	afterEach(async () => {
		const logs = harness?.logTail;
		try {
			await harness?.dispose();
		} finally {
			mkdirSync("test-results/mcp-send", { recursive: true });
			writeFileSync(
				"test-results/mcp-send/report.json",
				JSON.stringify(
					{ evidence, exchanges, proof: harness?.proof(), logs },
					null,
					2,
				),
			);
			harness = undefined;
		}
	});

	it("answers a question, refuses an approval, steers and stops a Run, and holds the ceiling", async () => {
		const fixture = ProcessHarness.create({
			dist: DIST,
			foregroundCli: true,
			capabilityModels: [
				{ id: "sonnet", name: "Sonnet", providerId: "claude", variants: {} },
			],
		});
		harness = fixture;
		await fixture.restart({ skipBrowserProbe: true });
		const token = async (name: string, ceiling: string) => {
			const args = ["mcp", "token", "create", "--name", name];
			args.push("--access", "drive", "--ceiling", ceiling);
			const created = await fixture.runCli(args);
			exchanges.push({ call: "cli", request: args, reply: created });
			const secret = created.output.match(/^([A-Za-z0-9_-]{43})$/m)?.[1];
			if (!secret) throw new Error(`no token in: ${created.output}`);
			return secret;
		};
		const clients = await Promise.all([
			connectMcp(
				fixture.baseUrl,
				await token("lead", "acceptEdits"),
				exchanges,
			),
			connectMcp(fixture.baseUrl, await token("junior", "ask"), exchanges),
		]);
		const [lead, junior] = clients;
		const query = <Row>(sql: string, sessionId: string) => {
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			try {
				return db.prepare(sql).all(sessionId) as Row[];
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
			const launch = async (brief: string, permissionMode?: string) => {
				const launched = await lead.callTool("conduit_session_launch", {
					projectSlug: "process-test",
					brief,
					provider,
					model: "sonnet",
					workspace: "local",
					clientRequestId: brief,
					...(permissionMode ? { permissionMode } : {}),
				});
				expect(launched.isError).not.toBe(true);
				return launched.structuredContent as {
					sessionId: string;
					inputId: string;
				};
			};
			const wait = async (sessionId: string, afterInputId: string) => {
				const waited = await lead.callTool("conduit_session_wait", {
					sessionId,
					afterInputId,
					timeoutSeconds: 20,
				});
				expect(waited.isError).not.toBe(true);
				return waited.structuredContent as {
					state: string;
					runOutcome?: string;
					openQuestions?: { toolId: string };
				};
			};

			const question = async () => {
				const { sessionId, inputId } = await launch("question-send", "ask");
				const asked = await wait(sessionId, inputId);
				const toolId = asked.openQuestions?.toolId;
				expect(asked.state).toBe("needs_answer");
				if (!toolId) throw new Error("no open question");
				const send = {
					sessionId,
					message: "Carry on",
					clientRequestId: "send-after-question",
				};
				const blocked = refusal(
					await lead.callTool("conduit_session_send", send),
				);
				expect(blocked.code).toBe("NeedsAnswer");
				expect(blocked.message).toContain(toolId);
				const answer = {
					sessionId,
					toolId,
					answers: { "0": "Continue" },
					clientRequestId: "answer-continue",
				};
				const answered = await lead.callTool("conduit_session_answer", answer);
				const reanswered = await lead.callTool(
					"conduit_session_answer",
					answer,
				);
				expect([answered, reanswered]).toMatchObject([
					{ structuredContent: { ok: true } },
					{ structuredContent: { ok: true } },
				]);
				const sent = await lead.callTool("conduit_session_send", send);
				expect(sent.isError).not.toBe(true);
				const { inputId: sentId } = sent.structuredContent as {
					inputId: string;
				};
				const settled = await wait(sessionId, sentId);
				expect(settled).toMatchObject({
					state: "idle",
					runOutcome: "completed",
				});
				const retried = await lead.callTool("conduit_session_send", send);
				expect(retried.structuredContent).toEqual({ inputId: sentId });
				evidence["question"] = {
					sessionId,
					asked,
					settled,
					userMessages: query(
						"SELECT input_id AS inputId FROM messages WHERE session_id = ? AND role = 'user' ORDER BY ordinal",
						sessionId,
					),
				};
				// The brief, then the one send: the retry sent nothing.
				expect(evidence["question"]).toMatchObject({
					userMessages: [{ inputId }, { inputId: sentId }],
				});
			};

			const approval = async () => {
				const { sessionId, inputId } = await launch("approval-send", "ask");
				expect((await wait(sessionId, inputId)).state).toBe("needs_approval");
				const [prompt] = query<{ id: string; type: string; toolName: string }>(
					"SELECT id, type, tool_name AS toolName FROM pending_approvals WHERE session_id = ? AND status = 'pending'",
					sessionId,
				);
				evidence["approval"] = { sessionId, prompt };
				expect(prompt).toMatchObject({ type: "permission", toolName: "Bash" });
				const refused = refusal(
					await lead.callTool("conduit_session_answer", {
						sessionId,
						toolId: prompt?.id,
						answers: { "0": "Allow" },
						clientRequestId: "answer-bash",
					}),
				);
				expect(refused.code).toBe("NotAQuestion");
			};

			const stall = async () => {
				const { sessionId, inputId } = await launch("stall-send");
				// The fake SDK took the brief, so its Run is active and holds until Stop.
				await fixture.waitForMark(
					(mark) => mark.kind === "enqueue" && mark.request === "stall-send",
				);
				const steered = await lead.callTool("conduit_session_send", {
					sessionId,
					message: "Mention the tests too",
					steer: true,
					clientRequestId: "steer-tests",
				});
				expect(steered.isError).not.toBe(true);
				const { inputId: steerId } = steered.structuredContent as {
					inputId: string;
				};
				const admitted = query<{ inputId: string; delivery: string }>(
					"SELECT json_extract(data, '$.inputId') AS inputId, json_extract(data, '$.delivery') AS delivery FROM events WHERE session_id = ? AND type = 'input.admitted' ORDER BY sequence",
					sessionId,
				);
				expect(admitted).toEqual([
					{ inputId, delivery: "queue" },
					{ inputId: steerId, delivery: "steer" },
				]);
				const interrupt = { sessionId, clientRequestId: "stop-stall" };
				const stopped = await lead.callTool(
					"conduit_session_interrupt",
					interrupt,
				);
				expect(stopped.structuredContent).toEqual({ ok: true });
				const settled = await wait(sessionId, inputId);
				expect(settled).toMatchObject({
					state: "idle",
					runOutcome: "interrupted",
				});
				const retried = await lead.callTool(
					"conduit_session_interrupt",
					interrupt,
				);
				expect(retried.structuredContent).toEqual({ ok: true });
				evidence["stall"] = {
					sessionId,
					admitted,
					settled,
					inputs: query(
						"SELECT input_id AS inputId, state FROM pending_inputs WHERE session_id = ? ORDER BY admitted_at, rowid",
						sessionId,
					),
					stops: query(
						"SELECT type FROM events WHERE session_id = ? AND type = 'interrupt.requested'",
						sessionId,
					),
				};
				// One Stop: the retry found the session idle and sent none.
				expect(evidence["stall"]).toMatchObject({
					stops: [{ type: "interrupt.requested" }],
				});
			};

			const ceiling = async () => {
				const { sessionId } = await launch("Summarise for the ceiling");
				const refused = refusal(
					await junior.callTool("conduit_session_send", {
						sessionId,
						message: "Hello",
						clientRequestId: "junior-send",
					}),
				);
				expect(refused.code).toBe("AboveCeiling");
				evidence["ceiling"] = { sessionId, refused };
			};

			await Promise.all([question(), approval(), stall(), ceiling()]);
		} finally {
			await Promise.all(clients.map((client) => client.close()));
		}
	});
});
