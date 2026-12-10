// A conduit tool that needs approval asks through conduit's own permission prompt, the same on
// every provider (6zn97.24). Each provider's recorded or fake agent calls the test-only
// conduit_test_approval tool. Failure cases: the tool runs before the user answers, or without a
// prompt in a mode that asks; it asks in a mode that runs it, or runs in dontAsk; the prompt is
// raised more than once, or is answered through a provider instead of the waiting call; the
// answered or stopped prompt stays pending; Stop leaves the call waiting out its budget; the reply
// names something other than the tool's own refusal; a prompt a killed daemon left stays pending
// after restart, with no call waiting on it; Always allow is recorded as once, still asks for the
// same tool in the same Run, or carries over to a new Run, a changed permission mode (even one
// changed back), another session, or another tool.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import type { SessionPermissionMode } from "../../../src/lib/shared-types.js";
import {
	codexModels,
	fixtureRows,
	rows,
	signedInCodexDiscoveryTrace,
	type TraceRow,
} from "../../helpers/codex-app-server.js";
import type { ProcessMark } from "../../helpers/fake-claude-process-sdk.js";
import {
	type ProcessBrowser,
	ProcessHarness,
} from "../../helpers/process-harness.js";

const TOOL = "conduit_test_approval";
const TIMEOUT = 90_000;
const RESULTS = "test-results/approval-gate";
const STOPPED = "The Run was stopped, so the note was not echoed.";
const NEVER_ASKS = `${TOOL} needs the user's approval, and this session's permission mode never asks, so it did not run.`;
const ran = (note: string) => JSON.stringify({ ran: { note } });

let harness: ProcessHarness | undefined;

afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

const results = (name: string) => {
	const root = resolve(RESULTS, name);
	mkdirSync(root, { recursive: true });
	return root;
};

/** The tool's permission card, once conduit raises it. */
const prompted = (browser: ProcessBrowser, sessionId: string) =>
	browser.waitFor(
		(message) =>
			message["type"] === "permission_pending" &&
			message["sessionId"] === sessionId &&
			message["toolName"] === TOOL,
		0,
		TIMEOUT,
	);

/** The session's permission events and prompt rows, kept as the scenario's evidence. */
const prompts = (fixture: ProcessHarness, sessionId: string, root: string) => {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		const evidence = {
			events: db
				.prepare<[string], { type: string; data: string; provider: string }>(
					"SELECT type, data, provider FROM events WHERE session_id = ? AND type IN ('permission.asked', 'permission.resolved') ORDER BY sequence",
				)
				.all(sessionId)
				.map(({ type, data, provider }) => ({
					type,
					provider,
					data: JSON.parse(data) as Record<string, unknown>,
				})),
			rows: db
				.prepare<
					[string],
					{ id: string; status: string; provider_process_id: string | null }
				>(
					"SELECT id, status, provider_process_id FROM pending_approvals WHERE session_id = ?",
				)
				.all(sessionId),
		};
		writeFileSync(
			join(root, "prompts.json"),
			`${JSON.stringify(evidence, null, 2)}\n`,
		);
		return evidence;
	} finally {
		db.close();
	}
};

/** One conduit prompt for the tool, answered with `decision` and no longer pending. */
const answeredOnce = (
	evidence: ReturnType<typeof prompts>,
	decision: "once" | "reject",
) => {
	expect(evidence.events).toEqual([
		expect.objectContaining({
			type: "permission.asked",
			provider: "conduit",
			data: expect.objectContaining({
				toolName: TOOL,
				providerProcessId: "conduit",
			}),
		}),
		expect.objectContaining({
			type: "permission.resolved",
			data: expect.objectContaining({ decision }),
		}),
	]);
	expect(evidence.rows).toEqual([
		expect.objectContaining({
			status: "resolved",
			provider_process_id: "conduit",
		}),
	]);
};

// --- Cursor: the recorded basic run, calling the tool once it is running. ---

const cursorReply = (capture: string) =>
	rows<{ kind?: string; data?: Record<string, unknown> }>(capture).find(
		(row) => row.kind === "custom.result" && row.data?.["toolName"] === TOOL,
	)?.data?.["result"];

const cursor = async (name: string, permissionMode: SessionPermissionMode) => {
	const root = results(`cursor-${name}`);
	const basic = readFileSync(
		resolve("test/fixtures/cursor-sdk-traces/basic.jsonl"),
		"utf8",
	)
		.trim()
		.split("\n");
	const running = basic.findIndex((line) => line.includes('"RUNNING"'));
	const trace = join(root, "trace.jsonl");
	writeFileSync(
		trace,
		`${[
			...basic.slice(0, running + 1),
			JSON.stringify({
				kind: "custom.start",
				data: {
					toolName: TOOL,
					args: { note: "cursor" },
					context: { toolCallId: "call-approval" },
				},
			}),
			...basic.slice(running + 1),
		].join("\n")}\n`,
	);
	const capture = join(root, "capture.jsonl");
	writeFileSync(capture, "");
	harness = ProcessHarness.create({
		dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
	});
	const fixture = harness;
	const auth = join(fixture.root, "cursor-auth.json");
	writeFileSync(auth, JSON.stringify({ accounts: {} }));
	await fixture.restart({
		startupTimeoutMs: TIMEOUT,
		runnerStartupTimeoutMs: TIMEOUT,
		serviceEnvironment: {
			CONDUIT_TEST_APPROVAL_TOOL: "1",
			CONDUIT_CURSOR_SDK_TRACE: trace,
			CONDUIT_CURSOR_SDK_CAPTURE: capture,
			CONDUIT_TEST_CURSOR_AUTH_STATE: auth,
		},
	});
	const { addedInstanceId } = await fixture.requestRpc({
		_tag: "AddInstance",
		name: "Cursor approvals replay",
		driver: "cursor",
	});
	if (!addedInstanceId) throw new Error("Missing Cursor account");
	writeFileSync(
		auth,
		JSON.stringify({
			accounts: {
				[addedInstanceId]: {
					status: { status: "logged-in" },
					credential: {
						apiKey: `[REDACTED:${addedInstanceId}]`,
						backendUrl: "https://api2.cursor.sh",
						createdAtMs: 0,
					},
				},
			},
		}),
	);
	const browser = await fixture.connect();
	const sessionId = await browser.createSession(
		"Approval",
		addedInstanceId,
		"cursor",
		{ modelId: "composer-2.5", contextWindow: "", permissionMode },
	);
	return {
		fixture,
		browser,
		sessionId,
		root,
		turn: () => browser.send(sessionId, "Say hi.", TIMEOUT),
		reply: () => cursorReply(capture),
	};
};

it("Cursor in plan mode: the tool raises one conduit prompt and runs only once it is allowed", async () => {
	const { fixture, browser, sessionId, root, turn, reply } = await cursor(
		"plan",
		"plan",
	);
	const ended = turn();
	const card = await prompted(browser, sessionId);
	expect(reply()).toBeUndefined();
	await browser.answerApproval(card, "allow");
	await ended;
	expect(reply()).toEqual({
		content: [{ type: "text", text: ran("cursor") }],
	});
	answeredOnce(prompts(fixture, sessionId, root), "once");
});

it("Cursor in full mode: the tool runs without a prompt", async () => {
	const { fixture, sessionId, root, turn, reply } = await cursor(
		"full",
		"full",
	);
	await turn();
	expect(reply()).toEqual({ content: [{ type: "text", text: ran("cursor") }] });
	expect(prompts(fixture, sessionId, root)).toEqual({ events: [], rows: [] });
});

it("Stopping the Run while the prompt waits ends the call with the tool's stopped answer and clears the prompt", async () => {
	const { fixture, browser, sessionId, root, turn, reply } = await cursor(
		"stop",
		"plan",
	);
	const ended = turn().catch(() => undefined);
	const card = await prompted(browser, sessionId);
	await Effect.runPromise(
		browser.rpc.CancelSession({ sessionId, commandId: randomUUID() }),
	);
	await browser.waitFor(
		(message) =>
			message["type"] === "approval_removed" &&
			message["id"] === card["requestId"],
		0,
		TIMEOUT,
	);
	await ended;
	// The call ends before the Run's interrupt is sent, so the turn's end follows the reply.
	expect(reply()).toEqual({
		content: [{ type: "text", text: STOPPED }],
		isError: true,
	});
	answeredOnce(prompts(fixture, sessionId, root), "reject");
});

// --- Claude: the fake SDK calls the tool through conduit's MCP server. ---

const claude = async (name: string, permissionMode: SessionPermissionMode) => {
	const root = results(`claude-${name}`);
	harness = ProcessHarness.create();
	const fixture = harness;
	await fixture.restart({
		serviceEnvironment: { CONDUIT_TEST_APPROVAL_TOOL: "1" },
	});
	const browser = await fixture.connect();
	const sessionId = await browser.createSession(
		"Approval",
		undefined,
		"claude",
		{ permissionMode },
	);
	return {
		fixture,
		browser,
		sessionId,
		root,
		turn: () => browser.send(sessionId, "conduit-approval-call", TIMEOUT),
		reply: () =>
			fixture.marks.find(
				(mark): mark is Extract<ProcessMark, { kind: "mcp-tool-call" }> =>
					mark.kind === "mcp-tool-call" &&
					mark.toolName === `mcp__conduit__${TOOL}`,
			)?.result,
	};
};

it("Claude in plan mode: the tool raises one conduit prompt and runs only once it is allowed", async () => {
	const { fixture, browser, sessionId, root, turn, reply } = await claude(
		"plan",
		"plan",
	);
	const ended = turn();
	const card = await prompted(browser, sessionId);
	expect(reply()).toBeUndefined();
	await browser.answerApproval(card, "allow");
	await ended;
	expect(reply()).toMatchObject({
		content: [{ type: "text", text: ran("claude") }],
	});
	expect(reply()?.isError).not.toBe(true);
	answeredOnce(prompts(fixture, sessionId, root), "once");
});

it("Claude in dontAsk mode: the tool is refused without a prompt", async () => {
	const { fixture, sessionId, root, turn, reply } = await claude(
		"dont-ask",
		"dontAsk",
	);
	await turn();
	expect(reply()).toMatchObject({
		content: [{ type: "text", text: NEVER_ASKS }],
		isError: true,
	});
	expect(prompts(fixture, sessionId, root)).toEqual({ events: [], rows: [] });
});

it("Claude: Always allow covers the tool's later calls in the same Run, session and permission mode only", async () => {
	const OTHER = `${TOOL}_other`;
	const { fixture, browser, sessionId, root } = await claude("always", "ask");
	const calls = (session: string, ...tools: string[]) =>
		browser.send(session, `conduit-approval-call ${tools.join(" ")}`, TIMEOUT);
	/** Answers the next prompt, which must be for `tool`, and returns the cursor after it. */
	const answer = async (
		cursor: number,
		tool: string,
		decision: "allow" | "allow_always",
		meanwhile?: () => Promise<unknown>,
	) => {
		const card = await browser.waitFor(
			(message) => message["type"] === "permission_pending",
			cursor,
			TIMEOUT,
		);
		expect(card["toolName"]).toBe(tool);
		await meanwhile?.();
		await browser.answerApproval(card, decision);
		return browser.frames.length;
	};

	// One Run: the second call of the allowed tool skips the prompt; the other tool still asks.
	let cursor = browser.frames.length;
	let ended = calls(sessionId, TOOL, TOOL, OTHER);
	cursor = await answer(cursor, TOOL, "allow_always");
	cursor = await answer(cursor, OTHER, "allow");
	await ended;
	// A new Run asks again; so does the same Run once its permission mode changed, even back.
	ended = calls(sessionId, TOOL, OTHER, TOOL);
	cursor = await answer(cursor, TOOL, "allow_always");
	cursor = await answer(cursor, OTHER, "allow", async () => {
		for (const mode of ["plan", "ask"] as const)
			await Effect.runPromise(
				browser.rpc.SwitchPermissionMode({ sessionId, mode }),
			);
	});
	cursor = await answer(cursor, TOOL, "allow");
	await ended;
	// Another session's call asks.
	const elsewhere = await browser.createSession(
		"Approval elsewhere",
		undefined,
		"claude",
		{ permissionMode: "ask" },
	);
	ended = calls(elsewhere, TOOL);
	await answer(cursor, TOOL, "allow");
	await ended;

	expect(
		fixture.marks.flatMap((mark) =>
			mark.kind === "mcp-tool-call" ? [mark.result] : [],
		),
	).toEqual(
		Array.from({ length: 7 }, () =>
			expect.objectContaining({
				content: [{ type: "text", text: ran("claude") }],
			}),
		),
	);
	const asked = (tool: string, decision: "once" | "always") => [
		expect.objectContaining({
			type: "permission.asked",
			data: expect.objectContaining({ toolName: tool }),
		}),
		expect.objectContaining({
			type: "permission.resolved",
			data: expect.objectContaining({ decision }),
		}),
	];
	expect(prompts(fixture, sessionId, root).events).toEqual([
		...asked(TOOL, "always"),
		...asked(OTHER, "once"),
		...asked(TOOL, "always"),
		...asked(OTHER, "once"),
		...asked(TOOL, "once"),
	]);
	expect(prompts(fixture, elsewhere, root).events).toEqual(asked(TOOL, "once"));
});

// --- Codex: the recorded html_render call, renamed to the test tool. ---

it("Codex in plan mode: the tool raises one conduit prompt and runs only once it is allowed", async () => {
	const root = results("codex-plan");
	const arguments_ = { note: "codex" };
	const trace = fixtureRows("codex-html-render").map((row): TraceRow => {
		const message = row.message;
		const params = message?.params;
		const item = params?.["item"];
		if (!message || !params) return row;
		if (message.method === "item/tool/call")
			return {
				...row,
				message: {
					...message,
					params: { ...params, tool: TOOL, arguments: arguments_ },
				},
			};
		return typeof item === "object" &&
			item !== null &&
			"type" in item &&
			item.type === "dynamicToolCall"
			? {
					...row,
					message: {
						...message,
						params: {
							...params,
							item: {
								...item,
								tool: TOOL,
								arguments: arguments_,
								...(message.method === "item/completed" && {
									contentItems: [{ type: "inputText", text: ran("codex") }],
								}),
							},
						},
					},
				}
			: row;
	});
	const reportPath = join(root, "trace-report.jsonl");
	const capturePath = join(root, "capture.jsonl");
	writeFileSync(reportPath, "");
	writeFileSync(capturePath, "");
	harness = ProcessHarness.create({
		dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
	});
	const fixture = harness;
	const tracePath = join(fixture.root, "codex-replay.jsonl");
	const writeTrace = (written: readonly TraceRow[]) =>
		writeFileSync(
			tracePath,
			`${written.map((row) => JSON.stringify(row)).join("\n")}\n`,
		);
	writeTrace(signedInCodexDiscoveryTrace());
	await fixture.restart({
		startupTimeoutMs: TIMEOUT,
		runnerStartupTimeoutMs: TIMEOUT,
		serviceEnvironment: {
			CONDUIT_TEST_APPROVAL_TOOL: "1",
			CONDUIT_CODEX_APP_SERVER_TRACE: tracePath,
			CONDUIT_CODEX_APP_SERVER_CAPTURE: capturePath,
			CONDUIT_CODEX_APP_SERVER_TRACE_REPORT: reportPath,
		},
	});
	const browser = await fixture.connect();
	await browser.followSessions();
	browser.followInstances();
	const codex = (frame: Record<string, unknown>) =>
		frame["type"] === "instances" && Array.isArray(frame["instances"])
			? (frame["instances"] as readonly { id: string; driver: string }[]).find(
					({ driver }) => driver === "codex",
				)
			: undefined;
	const account = codex(await browser.waitFor((frame) => !!codex(frame)));
	if (!account) throw new Error("No Codex account");
	await codexModels(browser, account.id);
	const sessionId = await browser.createSession(
		"Approval",
		account.id,
		"codex",
		{ modelId: "gpt-6.1-sol", contextWindow: "", permissionMode: "plan" },
	);
	writeTrace(trace);
	const call = trace.find(
		(row) => row.message?.method === "item/tool/call",
	)?.message;
	const reply = () =>
		rows<TraceRow>(capturePath).find(
			(row) =>
				row.dir === "out" &&
				row.message?.method === undefined &&
				row.message?.id === call?.id,
		)?.message?.result;

	const ended = browser.send(sessionId, "Say hello", TIMEOUT);
	const card = await prompted(browser, sessionId);
	expect(reply()).toBeUndefined();
	await browser.answerApproval(card, "allow");
	await ended;
	expect(reply()).toEqual({
		contentItems: [{ type: "inputText", text: ran("codex") }],
		success: true,
	});
	answeredOnce(prompts(fixture, sessionId, root), "once");
	await fixture.dispose();
	harness = undefined;
	for (const report of rows<{
		consumed: number;
		total: number;
		mismatches: unknown[];
	}>(reportPath)) {
		expect(report.consumed).toBe(report.total);
		expect(report.mismatches).toEqual([]);
	}
});

// --- OpenCode: the call conduit's plugin makes over the protected socket. ---

const opencode = async (name: string) => {
	const root = results(`opencode-${name}`);
	harness = ProcessHarness.create({ managedOpenCode: true });
	const fixture = harness;
	await fixture.restart({
		serviceEnvironment: { CONDUIT_TEST_APPROVAL_TOOL: "1" },
	});
	const socket = join(fixture.configDir, "relay.sock");
	const browser = await fixture.connect();
	const sessionId = await browser.createSession(
		"Approval",
		"managed-test",
		"opencode",
		{ permissionMode: "ask" },
	);
	await sendRpcRequest(socket, {
		_tag: "input.submit",
		sessionId,
		inputId: "approval-prompt",
		text: "Reply with pong.",
		delivery: "queue",
	});
	// OpenCode's session id, as conduit's plugin names it once the prompt reached OpenCode.
	// test-waits-allow polling: the fake OpenCode request log has no event.
	await vi.waitFor(
		() =>
			expect(
				fixture
					.opencodeRequestBodies()
					.some(({ path }) => path.endsWith("/prompt_async")),
			).toBe(true),
		{ timeout: TIMEOUT, interval: 100 },
	);
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	const providerSessionId = (() => {
		try {
			return db
				.prepare<[string], { sid: string }>(
					"SELECT COALESCE(binding.provider_sid, session.provider_sid, session.id) AS sid FROM sessions session JOIN session_providers binding ON binding.session_id = session.id AND binding.status = 'active' WHERE session.id = ?",
				)
				.get(sessionId)?.sid;
		} finally {
			db.close();
		}
	})();
	if (!providerSessionId)
		throw new Error("The session is not bound to OpenCode");
	return {
		fixture,
		browser,
		sessionId,
		root,
		// The call conduit's OpenCode plugin makes for the tool.
		call: () =>
			sendRpcRequest(
				socket,
				{
					_tag: "OpenCodePageTool",
					instanceId: "managed-test",
					providerSessionId,
					toolName: TOOL,
					arguments: { note: "opencode" },
				},
				{ requestTimeoutMs: TIMEOUT },
			),
	};
};

// test-waits-allow timeout-override: managed OpenCode's start and its first prompt exceed 30 s.
it(
	"OpenCode in ask mode: the call raises one conduit prompt and runs only once it is allowed",
	async () => {
		const { fixture, browser, sessionId, root, call } = await opencode("ask");
		let result: unknown;
		const called = call().then((reply) => {
			result = reply;
		});
		const card = await prompted(browser, sessionId);
		expect(result).toBeUndefined();
		await browser.answerApproval(card, "allow");
		await called;
		expect(result).toEqual({
			ok: true,
			content: [{ type: "text", text: ran("opencode") }],
		});
		answeredOnce(prompts(fixture, sessionId, root), "once");
	},
	TIMEOUT,
);

// --- A daemon killed while the prompt waits: nothing in the new daemon waits on it. ---

/**
 * Kills the daemon under a waiting prompt and restarts it. The provider's first sight in the new
 * daemon retires the prompt, unanswered, as it does a replaced provider process's own.
 */
const clearedAfterRestart = async (
	fixture: ProcessHarness,
	sessionId: string,
	root: string,
) => {
	await fixture.kill();
	await fixture.restart({
		serviceEnvironment: { CONDUIT_TEST_APPROVAL_TOOL: "1" },
	});
	await fixture.connect(sessionId);
	// test-waits-allow polling: the retirement is read back from the store.
	await vi.waitFor(
		() =>
			expect(prompts(fixture, sessionId, root)).toEqual({
				events: [
					expect.objectContaining({ type: "permission.asked" }),
					expect.objectContaining({
						type: "permission.resolved",
						data: expect.objectContaining({ decision: "reject" }),
					}),
				],
				rows: [
					expect.objectContaining({
						status: "resolved",
						provider_process_id: "conduit",
					}),
				],
			}),
		{ timeout: 20_000, interval: 250 },
	);
};

it("Claude: a prompt a killed daemon left waiting is cleared once its runner reattaches", async () => {
	const { fixture, browser, sessionId, root, turn } = await claude(
		"restart",
		"plan",
	);
	void turn().catch(() => undefined);
	await prompted(browser, sessionId);
	await clearedAfterRestart(fixture, sessionId, root);
});

// test-waits-allow timeout-override: managed OpenCode's start and its first prompt exceed 30 s.
it(
	"OpenCode: a prompt a killed daemon left waiting is cleared once OpenCode reconnects",
	async () => {
		const { fixture, browser, sessionId, root, call } =
			await opencode("restart");
		void call().catch(() => undefined);
		await prompted(browser, sessionId);
		await clearedAfterRestart(fixture, sessionId, root);
	},
	TIMEOUT * 2,
);
