/**
 * Cursor probe (conduit-test-1h0n3.2). PAID: one short real run. html_probe is
 * a local customTool (the `custom-user-tools` MCP server) returning PROBE_TEXT
 * plus codeword.png. Conduit's translator reads tool results from onDelta
 * `tool-call-completed` updates; the run stream's `tool_call` messages are
 * recorded too. The default model is claude-haiku-5-5, which the Claude probe
 * showed can read this PNG. Plans that refuse it need CURSOR_PROBE_MODEL; the
 * recorded run used grok-4.7. Cursor reports the image part as raw bytes
 * (a Uint8Array), not base64.
 *
 * Run: [CURSOR_PROBE_MODEL=<id>] node --import tsx scripts/spikes/html-pages-probe/cursor-probe.ts
 */
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type SDKMessage } from "@cursor/sdk";
import { SqliteLocalAgentStore } from "@cursor/sdk/sqlite";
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

const apiKey = process.env["CURSOR_API_KEY"]?.trim();
if (!apiKey) throw new Error("CURSOR_API_KEY is not set");
// The account's plan decides which models a run may use; override when it refuses this one.
const model = { id: process.env["CURSOR_PROBE_MODEL"] ?? "claude-haiku-5-5" };
const png = await loadPng();
const root = await realpath(
	await mkdtemp(join(tmpdir(), "html-probe-cursor-")),
);
const cwd = join(root, "workspace");
await mkdir(cwd, { recursive: true });

/** Every string under `value` that holds PROBE_TEXT's opening marker, with its path. */
function probeStrings(
	value: unknown,
	path = "$",
): { path: string; text: string }[] {
	if (typeof value === "string")
		return value.includes("PROBE-TEXT-BEGIN") ? [{ path, text: value }] : [];
	if (Array.isArray(value))
		return value.flatMap((child, i) => probeStrings(child, `${path}[${i}]`));
	if (value && typeof value === "object")
		return Object.entries(value).flatMap(([key, child]) =>
			probeStrings(child, `${path}.${key}`),
		);
	return [];
}

const executions: unknown[] = [];
const toolUpdates: unknown[] = [];
const streamToolCalls: SDKMessage[] = [];
const streamAssistant: SDKMessage[] = [];
const updateTypes: Record<string, number> = {};
let deltaText = "";
const evidence: Record<string, unknown> = { model, pngSha256: png.sha256 };

const store = await SqliteLocalAgentStore.open({
	workspaceRef: cwd,
	stateRoot: join(root, "state"),
});
try {
	const agent = await Agent.create({
		apiKey,
		model,
		local: {
			cwd,
			store,
			settingSources: [],
			customTools: {
				[TOOL_NAME]: {
					description: TOOL_DESCRIPTION,
					inputSchema: {
						type: "object",
						properties: { reason: { type: "string" } },
						required: ["reason"],
					},
					execute: (args, context) => {
						executions.push({ args, context });
						return {
							content: [
								{ type: "text", text: PROBE_TEXT },
								{ type: "image", data: png.base64, mimeType: "image/png" },
							],
						};
					},
				},
			},
		},
	});
	try {
		const run = await agent.send(
			`Call the ${TOOL_NAME} tool once. Then reply with only the text shown in the screenshot it returns, exactly as written.`,
			{
				model,
				mode: "agent",
				onDelta: ({ update }) => {
					updateTypes[update.type] = (updateTypes[update.type] ?? 0) + 1;
					if (update.type === "text-delta") deltaText += update.text;
					if (update.type.includes("tool-call")) toolUpdates.push(update);
				},
			},
		);
		for await (const message of run.stream()) {
			if (message.type === "tool_call") streamToolCalls.push(message);
			if (message.type === "assistant") streamAssistant.push(message);
		}
		evidence["runResult"] = await run.wait();
	} finally {
		await agent[Symbol.asyncDispose]();
		agent.close();
	}
} catch (error) {
	evidence["error"] = String(error);
} finally {
	await store.dispose();
}

const completed = toolUpdates.filter(
	(u) =>
		typeof u === "object" &&
		u !== null &&
		"type" in u &&
		u.type === "tool-call-completed",
);
const deltaEchoes = probeStrings(completed);
const streamEchoes = probeStrings(streamToolCalls);
const summary = {
	error: evidence["error"],
	executions: executions.length,
	deltaEchoes: deltaEchoes.map(({ path, text }) => ({
		path,
		...compareEcho(text),
	})),
	deltaPngFoundAt: findPng(completed, png.sha256),
	streamEchoes: streamEchoes.map(({ path, text }) => ({
		path,
		...compareEcho(text),
	})),
	streamPngFoundAt: findPng(streamToolCalls, png.sha256),
	streamTruncated: streamToolCalls.map((m) =>
		m.type === "tool_call" ? m.truncated : undefined,
	),
	deltaText,
	answerHasCodeWord: deltaText.includes(CODE_WORD),
	updateTypes,
};
console.log(
	await writeEvidence("cursor.json", {
		summary,
		...evidence,
		executions,
		toolUpdates,
		streamToolCalls,
		streamAssistant,
	}),
);
console.log(
	JSON.stringify({
		...summary,
		deltaEchoes: summary.deltaEchoes.map((e) => ({
			path: e.path,
			identical: e.identical,
		})),
		streamEchoes: summary.streamEchoes.map((e) => ({
			path: e.path,
			identical: e.identical,
		})),
	}),
);
process.exit(0);
