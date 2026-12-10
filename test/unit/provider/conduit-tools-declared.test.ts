// A tool added to the list reaches every adapter's declaration, and its calls
// reach the daemon. Failure modes: an adapter declares from its own names rather
// than the list, so a new entry never reaches it; Claude's MCP server lists the
// tool but its allow-list does not name it, or names it unqualified; Cursor
// offers the custom tool but the session config's customToolNames omits it;
// OpenCode's plugin drops a tool whose schema its zod conversion cannot read; a
// declaration loses the tool's description or input schema; a call reaches the
// daemon under the provider's name or without its Run; a failed reply reaches
// the agent as a success; a reply's image is dropped; a stopped turn still
// forwards the call, or a lost daemon is not answered with the tool's lost text;
// Codex claims a dynamic tool that is not listed; the daemon answers a name that
// is not listed, a page tool without a Run, or a gated tool its runner declared
// before its switch was turned off.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { PageToolReply } from "../../../src/lib/contracts/page.js";
import { claudeConduitTools } from "../../../src/lib/provider/claude/claude-conduit-tools.js";
import {
	answerConduitToolCall,
	codexConduitTools,
} from "../../../src/lib/provider/codex/codex-conduit-tools.js";
import {
	answerConduitTool,
	CONDUIT_TOOLS,
	type ConduitTool,
	type ConduitToolCall,
} from "../../../src/lib/provider/conduit-tools.js";
import { cursorConduitTools } from "../../../src/lib/provider/cursor/cursor-conduit-tools.js";
import { CursorCredentialFingerprint } from "../../../src/lib/provider/cursor/cursor-credential.js";
import { cursorSessionConfig } from "../../../src/lib/provider/cursor/cursor-session-config.js";
import ConduitWorktreePlugin from "../../../src/lib/provider/opencode-worktree-plugin.js";

// The test-only list: every adapter that reads the list sees only this tool.
vi.mock(
	"../../../src/lib/provider/conduit-tools.js",
	async (importOriginal) => {
		const echo: ConduitTool = {
			name: "conduit_test_echo",
			description: "Echo the text back.",
			inputSchema: {
				type: "object",
				properties: { text: { type: "string", description: "What to echo." } },
				required: ["text"],
				additionalProperties: false,
			},
			refusedWhileYouDrive: false,
			needsApproval: false,
			stopped: "Stopped.",
			lost: "Lost.",
			answer: () => {
				throw new Error("the daemon's answer is not under test");
			},
		};
		return {
			...(await importOriginal<
				typeof import("../../../src/lib/provider/conduit-tools.js")
			>()),
			CONDUIT_TOOLS: [echo],
			// OpenCode's plugin declares through it, which reads the module's own list.
			declaredConduitTools: () => [echo],
		};
	},
);

const tools = CONDUIT_TOOLS;
const echo = tools[0] as ConduitTool;
const image = { type: "image", mimeType: "image/png", data: "AAAA" } as const;
const replied: PageToolReply = {
	ok: true,
	content: [{ type: "text", text: "echoed" }, image],
};

describe("a tool in the conduit tool list", () => {
	it("is in the Codex thread/start declaration", () => {
		expect(codexConduitTools(tools)).toEqual([
			{
				type: "function",
				name: echo.name,
				description: echo.description,
				inputSchema: echo.inputSchema,
			},
		]);
	});

	it("is in Claude's MCP tool list and allow-list, and its calls reach the daemon", async () => {
		const calls: [string, unknown, string | undefined][] = [];
		const replies: PageToolReply[] = [
			replied,
			{ ok: false, error: "No text." },
		];
		const claude = claudeConduitTools(tools, async (tool, args, toolUseId) => {
			calls.push([tool.name, args, toolUseId]);
			return replies.shift() ?? { ok: false, error: "unexpected call" };
		});
		expect(claude.allowedTools).toEqual(["mcp__conduit__conduit_test_echo"]);
		const client = new Client({ name: "test", version: "1.0.0" });
		const [clientTransport, serverTransport] =
			InMemoryTransport.createLinkedPair();
		await claude.server.instance.connect(serverTransport);
		await client.connect(clientTransport);
		try {
			const { tools: listed } = await client.listTools();
			expect(listed).toEqual([
				expect.objectContaining({
					name: echo.name,
					description: echo.description,
					inputSchema: expect.objectContaining({
						properties: {
							text: expect.objectContaining({
								type: "string",
								description: "What to echo.",
							}),
						},
						required: ["text"],
					}),
				}),
			]);
			expect(
				await client.callTool({
					name: echo.name,
					arguments: { text: "hi" },
					_meta: { "claudecode/toolUseId": "toolu_1" },
				}),
			).toEqual(
				expect.objectContaining({
					content: [{ type: "text", text: "echoed" }, image],
				}),
			);
			expect(
				await client.callTool({ name: echo.name, arguments: { text: "" } }),
			).toEqual(
				expect.objectContaining({
					content: [{ type: "text", text: "No text." }],
					isError: true,
				}),
			);
			expect(calls).toEqual([
				[echo.name, { text: "hi" }, "toolu_1"],
				[echo.name, { text: "" }, undefined],
			]);
		} finally {
			await client.close();
		}
	});

	it("is in Cursor's custom tools and the session's tool names", () => {
		expect(
			cursorConduitTools(
				tools,
				"run",
				new AbortController().signal,
				() => {},
				() => Effect.never,
			),
		).toEqual({
			[echo.name]: {
				description: echo.description,
				inputSchema: echo.inputSchema,
				execute: expect.any(Function),
			},
		});
		expect(
			cursorSessionConfig({
				cwd: "/work",
				storePath: "/store",
				workspaceRoot: "/work",
				extraFolders: [],
				modelId: "auto",
				modelParams: [],
				credential: { fingerprint: CursorCredentialFingerprint.make("test") },
				conduitTools: tools,
			}).agent.customToolNames,
		).toEqual(["ask_user", echo.name]);
	});

	it("is answered on Cursor under the turn's Run, and a stop or lost daemon still answers", async () => {
		const calls: ConduitToolCall[] = [];
		const execute = (
			signal: AbortSignal,
			reply: Effect.Effect<PageToolReply, string>,
		) =>
			cursorConduitTools(
				tools,
				"run-1",
				signal,
				(work) => {
					Effect.runFork(work);
				},
				(call) => {
					calls.push(call);
					return reply;
				},
			)[echo.name]?.execute({ text: "hi" }, {});
		const live = new AbortController().signal;
		expect(await execute(live, Effect.succeed(replied))).toEqual({
			content: replied.content,
		});
		expect(
			await execute(live, Effect.succeed({ ok: false, error: "No text." })),
		).toEqual({ content: [{ type: "text", text: "No text." }], isError: true });
		expect(await execute(live, Effect.fail("gone"))).toEqual({
			content: [{ type: "text", text: "Lost." }],
			isError: true,
		});
		const forwarded = {
			toolName: echo.name,
			arguments: { text: "hi" },
			runId: "run-1",
		};
		expect(calls).toEqual([forwarded, forwarded, forwarded]);
		expect(await execute(AbortSignal.abort(), Effect.never)).toEqual({
			content: [{ type: "text", text: "Stopped." }],
			isError: true,
		});
		expect(calls).toHaveLength(3);
	});

	it("is answered on Codex, and an unlisted dynamic tool is left alone", async () => {
		const calls: ConduitToolCall[] = [];
		const answer = (
			tool: string,
			stopped: boolean,
			reply: Effect.Effect<PageToolReply, string>,
		) =>
			answerConduitToolCall(
				{
					threadId: "thread",
					turnId: "turn",
					callId: "call",
					tool,
					arguments: { text: "hi" },
				},
				undefined,
				stopped,
				(call) => {
					calls.push(call);
					return reply;
				},
			);
		expect(answer("other_tool", false, Effect.succeed(replied))).toBe(
			undefined,
		);
		expect(
			answerConduitToolCall({ tool: echo.name }, "run-1", false, () =>
				Effect.succeed(replied),
			),
		).toBe(undefined);
		expect(
			await Effect.runPromise(
				answer(echo.name, false, Effect.succeed(replied)) ?? Effect.never,
			),
		).toEqual({
			contentItems: [
				{ type: "inputText", text: "echoed" },
				{ type: "inputImage", imageUrl: "data:image/png;base64,AAAA" },
			],
			success: true,
		});
		expect(
			await Effect.runPromise(
				answer(echo.name, false, Effect.fail("gone")) ?? Effect.never,
			),
		).toEqual({
			contentItems: [{ type: "inputText", text: "Lost." }],
			success: false,
		});
		expect(
			await Effect.runPromise(
				answer(echo.name, true, Effect.succeed(replied)) ?? Effect.never,
			),
		).toEqual({
			contentItems: [{ type: "inputText", text: "Stopped." }],
			success: false,
		});
		// A wake turn has no Run, so none is sent.
		const forwarded = { toolName: echo.name, arguments: { text: "hi" } };
		expect(calls).toEqual([forwarded, forwarded]);
	});

	it("is in the OpenCode plugin's tools", async () => {
		const { tool } = await ConduitWorktreePlugin();
		// The spread list's index signature does not survive the plugin's literal.
		const declared = (
			tool as unknown as Record<
				string,
				{
					readonly description: string;
					readonly args: Record<string, unknown>;
					readonly execute: (
						args: Record<string, unknown>,
						context: { sessionID: string; abort: AbortSignal },
					) => Promise<unknown>;
				}
			>
		)[echo.name];
		expect(declared?.description).toBe(echo.description);
		expect(Object.keys(declared?.args ?? {})).toEqual(["text"]);
		await expect(
			declared?.execute(
				{ text: "hi" },
				{ sessionID: "ses", abort: new AbortController().signal },
			),
		).rejects.toThrow(
			"Conduit's daemon connection is not configured, so conduit_test_echo did not run.",
		);
	});
});

describe("the daemon's answer to a conduit tool call", () => {
	const pageCalls: unknown[] = [];
	const pageTools = {
		enabled: Effect.succeed(true),
		call: (sessionId: string, call: ConduitToolCall) => {
			pageCalls.push([sessionId, call]);
			return Effect.succeed(replied);
		},
	};
	const answer = (
		call: ConduitToolCall,
		services: Parameters<typeof answerConduitTool>[0] = { pageTools },
	) => Effect.runPromise(answerConduitTool(services, "session-1", call));

	it("refuses a name that is not listed", async () => {
		expect(
			await answer({ toolName: "conduit_test_echo", arguments: {} }),
		).toEqual({
			ok: false,
			error: "Conduit has no tool named conduit_test_echo.",
		});
	});

	it("forwards a page tool under its Run, and refuses one without a Run or with page tools off", async () => {
		const call = { toolName: "html_preview", arguments: { html: "<p>" } };
		expect(await answer({ ...call, runId: "run-1" })).toEqual(replied);
		expect(pageCalls).toEqual([["session-1", { ...call, runId: "run-1" }]]);
		expect(await answer(call)).toEqual({
			ok: false,
			error: "Pages can only be previewed during a Run the user started.",
		});
		const off = {
			ok: false,
			error:
				"Page tools are turned off in conduit's Daemon Settings, so the page was not previewed.",
		};
		expect(
			await answer(
				{ ...call, runId: "run-1" },
				{ pageTools: { ...pageTools, enabled: Effect.succeed(false) } },
			),
		).toEqual(off);
		expect(await answer({ ...call, runId: "run-1" }, {})).toEqual(off);
		expect(pageCalls).toHaveLength(1);
	});
});
