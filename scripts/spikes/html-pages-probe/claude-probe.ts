/**
 * Claude probe (conduit-test-1h0n3.2). PAID: one short real session on the
 * smallest model. html_probe is an in-process SDK MCP tool, the route the
 * adapter uses for conduit_thread_read; its result is PROBE_TEXT plus
 * codeword.png. The SDK `user` message carrying the tool_result is what
 * conduit's translator sees.
 *
 * Run: node --import tsx scripts/spikes/html-pages-probe/claude-probe.ts
 */
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
	createSdkMcpServer,
	query,
	type SDKMessage,
	tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
	configuredClaudeConfigDir,
	makeClaudeSdkEnv,
	sdkDefaultClaudeConfigDir,
} from "../../../src/lib/provider/claude/claude-sdk-env.js";
import {
	CODE_WORD,
	compareEcho,
	findPng,
	loadPng,
	PROBE_TEXT,
	TOOL_DESCRIPTION,
	TOOL_NAME,
	writeEvidence,
} from "./fixture.js";

const png = await loadPng();
const cwd = await realpath(await mkdtemp(join(tmpdir(), "html-probe-claude-")));
const configuredDir =
	process.env["CONDUIT_TEST_REAL_CLAUDE_CONFIG_DIR"] ??
	process.env["CLAUDE_CONFIG_DIR"];
const configDir =
	configuredDir === undefined
		? sdkDefaultClaudeConfigDir(join(userInfo().homedir, ".claude"))
		: configuredClaudeConfigDir(configuredDir);
const server = "probe";
const qualifiedName = `mcp__${server}__${TOOL_NAME}`;
let toolCalls = 0;

const messages: SDKMessage[] = [];
let error: string | undefined;
try {
	for await (const message of query({
		prompt: `Call the ${TOOL_NAME} tool once. Then reply with only the text shown in the screenshot it returns, exactly as written.`,
		options: {
			cwd,
			model: "haiku",
			maxTurns: 3,
			env: makeClaudeSdkEnv({ configDir }),
			persistSession: false,
			settingSources: ["user"],
			settings: { disableAllHooks: true },
			tools: [],
			strictMcpConfig: true,
			permissionMode: "dontAsk",
			allowedTools: [qualifiedName],
			mcpServers: {
				[server]: createSdkMcpServer({
					name: server,
					alwaysLoad: true,
					tools: [
						tool(
							TOOL_NAME,
							TOOL_DESCRIPTION,
							{ reason: z.string() },
							async () => {
								toolCalls++;
								return {
									content: [
										{ type: "text", text: PROBE_TEXT },
										{ type: "image", data: png.base64, mimeType: "image/png" },
									],
								};
							},
							{ annotations: { readOnlyHint: true } },
						),
					],
				}),
			},
		},
	}))
		messages.push(message);
} catch (caught) {
	error = String(caught);
}

type Block = { type: string; [key: string]: unknown };
const blocks = (message: SDKMessage): Block[] =>
	(message.type === "user" || message.type === "assistant") &&
	Array.isArray(message.message.content)
		? (message.message.content as unknown as Block[])
		: [];
const toolResultMessage = messages.find((m) =>
	blocks(m).some((b) => b.type === "tool_result"),
);
const toolResult = toolResultMessage
	? blocks(toolResultMessage).find((b) => b.type === "tool_result")
	: undefined;
const resultContent = Array.isArray(toolResult?.["content"])
	? (toolResult["content"] as Block[])
	: [];
const echoText = resultContent.find((b) => b.type === "text")?.["text"];
const finalText = messages
	.filter((m) => m.type === "assistant")
	.flatMap((m) => blocks(m))
	.filter((b) => b.type === "text")
	.map((b) => String(b["text"]))
	.join("\n");
const result = messages.find((m) => m.type === "result");
const init = messages.find((m) => m.type === "system" && m.subtype === "init");
const localConfigKeys = [
	"slash_commands",
	"terminal_slash_commands",
	"agents",
	"skills",
	"plugins",
	"memory_paths",
];

const summary = {
	error,
	toolCalls,
	echoIdentical: compareEcho(echoText).identical,
	echoPngFoundAt: findPng(toolResultMessage, png.sha256),
	finalText,
	finalTextHasCodeWord: finalText.includes(CODE_WORD),
	costUsd:
		result && "total_cost_usd" in result ? result.total_cost_usd : undefined,
};
console.log(
	await writeEvidence("claude.json", {
		summary,
		qualifiedName,
		// The init message lists the local user's commands, skills, agents and plugins.
		init:
			init &&
			Object.fromEntries(
				Object.entries(init).map(([key, value]) => [
					key,
					localConfigKeys.includes(key)
						? "<redacted: local user config>"
						: value,
				]),
			),
		toolUse: messages
			.filter((m) => m.type === "assistant")
			.flatMap((m) => blocks(m))
			.filter((b) => b.type === "tool_use"),
		toolResultMessage,
		echoComparison: compareEcho(echoText),
		assistantMessages: messages.filter((m) => m.type === "assistant"),
		result,
		messageTypes: messages.map((m) =>
			"subtype" in m ? `${m.type}/${m.subtype}` : m.type,
		),
	}),
);
console.log(JSON.stringify(summary));
