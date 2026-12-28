// test/unit/provider/claude/claude-provider-instance-send-turn.test.ts

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, ManagedRuntime, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type Mock,
	vi,
} from "vitest";
import { AttachmentRefSchema } from "../../../../src/lib/contracts/attachment-ref.js";
import { ClaudeEventPersistEffectError } from "../../../../src/lib/persistence/effect/claude-event-persist-effect.js";
import type { CanonicalEvent } from "../../../../src/lib/persistence/events.js";
import type { ClaudeCapabilitiesService } from "../../../../src/lib/provider/claude/claude-capabilities-service.js";
import type {
	ClaudeProviderInstance,
	ClaudeProviderInstanceDeps,
} from "../../../../src/lib/provider/claude/claude-provider-instance.js";
import { makeClaudeSessionRunner } from "../../../../src/lib/provider/claude/claude-provider-runtime.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import {
	type ClaudeSubagentSdk,
	claudeSubagentSessionId,
} from "../../../../src/lib/provider/claude/claude-subagent-materializer.js";
import type {
	ClaudeSessionContext,
	Query,
	SDKMessage,
	SDKPartialAssistantMessage,
	SDKUserMessage,
	SessionMessage,
} from "../../../../src/lib/provider/claude/types.js";
import { ClaudeBoundaryError } from "../../../../src/lib/provider/event-sink-errors.js";
import type { SessionRunner } from "../../../../src/lib/provider/runner/session-runner.js";
import type {
	ModelInfo,
	ResolvedSendTurnInput,
} from "../../../../src/lib/provider/types.js";
import {
	provisionalLimitReply,
	provisionalUsageLimitTurn,
} from "../../../fixtures/claude-sdk-traces/provisional-usage-limit-turn.js";
import { makeTestClaudeProviderInstance } from "../../../helpers/claude-provider-instance.js";
import { getClaudeRuntimeSessionForTest } from "../../../helpers/claude-runtime-state.js";
import {
	createMockEventSink,
	createMockQuery,
	makeErrorResult,
	makeBaseSendTurnInput as makeRawBaseSendTurnInput,
	makeSuccessResult,
} from "../../../helpers/mock-sdk.js";

function makeBaseSendTurnInput(
	overrides: Partial<ResolvedSendTurnInput> = {},
): ResolvedSendTurnInput {
	return makeRawBaseSendTurnInput({
		model: { providerId: "claude", modelId: "claude-sonnet-4-5" },
		...overrides,
	});
}

async function readFirstPromptText(callArgs: unknown): Promise<string> {
	const prompt = (callArgs as { prompt: AsyncIterable<SDKUserMessage> }).prompt;
	const result = await prompt[Symbol.asyncIterator]().next();
	const message = result.value as {
		message?: { content?: Array<{ type?: string; text?: string }> };
	};
	const textPart = message.message?.content?.find(
		(part) => part.type === "text",
	);
	return textPart?.text ?? "";
}

function createQueryFromGenerator(
	gen: AsyncGenerator<SDKMessage, void, unknown>,
): Query {
	return Object.assign(gen, {
		interrupt: vi.fn(async () => {}),
		close: vi.fn(),
		setModel: vi.fn(async () => {}),
		setPermissionMode: vi.fn(async () => {}),
		streamInput: vi.fn(async () => {}),
		setMaxThinkingTokens: vi.fn(async () => {}),
		applyFlagSettings: vi.fn(async () => {}),
		initializationResult: vi.fn(async () => ({})),
		supportedCommands: vi.fn(async () => []),
		supportedModels: vi.fn(async () => []),
		supportedAgents: vi.fn(async () => []),
		mcpServerStatus: vi.fn(async () => []),
		getContextUsage: vi.fn(async () => ({})),
		reloadPlugins: vi.fn(async () => ({})),
		accountInfo: vi.fn(async () => ({})),
		rewindFiles: vi.fn(async () => ({ canRewind: false })),
		seedReadState: vi.fn(async () => {}),
		reconnectMcpServer: vi.fn(async () => {}),
		toggleMcpServer: vi.fn(async () => {}),
		setMcpServers: vi.fn(async () => ({})),
		stopTask: vi.fn(async () => {}),
		next: gen.next.bind(gen),
		return: gen.return.bind(gen),
		throw: gen.throw.bind(gen),
		[Symbol.asyncIterator]: () => gen,
	}) as unknown as Query;
}

function makeCapabilitiesService(
	models: readonly ModelInfo[],
	failure?: Error,
): ClaudeCapabilitiesService & { get: ReturnType<typeof vi.fn> } {
	return {
		get: vi.fn(() =>
			failure
				? Effect.fail(
						new ClaudeBoundaryError({
							operation: "probeCapabilities",
							cause: failure,
						}),
					)
				: Effect.succeed({ models, commands: [], agents: [] }),
		),
	};
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAssertion(assertion: () => void): Promise<void> {
	await vi.waitFor(assertion, { timeout: 500 });
}

describe("ClaudeProviderInstance.sendTurn()", () => {
	let workspace: string;
	let queryFactorySpy: Mock<
		NonNullable<ClaudeProviderInstanceDeps["queryFactory"]>
	>;

	beforeEach(() => {
		workspace = join(tmpdir(), `conduit-claude-send-turn-${Date.now()}`);
		mkdirSync(workspace, { recursive: true });
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	it("delivers attached text, PDF and JPEG bytes to the SDK prompt stream", async () => {
		const text = readFileSync(
			new URL("../../../fixtures/attachments/notes.txt", import.meta.url),
			"utf8",
		);
		const pdf = readFileSync(
			new URL("../../../fixtures/attachments/guide.pdf", import.meta.url),
		);
		let received: SDKUserMessage | undefined;
		const instance = makeTestClaudeProviderInstance({
			queryFactory: ({ prompt }) =>
				createQueryFromGenerator(
					(async function* () {
						if (typeof prompt === "string")
							throw new Error("Expected streamed content");
						received = (await prompt[Symbol.asyncIterator]().next()).value;
						yield makeSuccessResult();
					})(),
				),
		});
		try {
			await Effect.runPromise(
				instance.sendTurnEffect(
					makeBaseSendTurnInput({
						images: [
							{
								ref: Schema.decodeUnknownSync(AttachmentRefSchema)({
									attachmentHash: "a".repeat(64),
									mime: "text/plain",
									name: "Résumé notes.txt",
								}),
								dataUrl: `data:text/plain;name=R%C3%A9sum%C3%A9%20notes.txt;base64,${Buffer.from(text).toString("base64")}`,
							},
							{
								ref: Schema.decodeUnknownSync(AttachmentRefSchema)({
									attachmentHash: "b".repeat(64),
									mime: "application/pdf",
									name: "guide.pdf",
								}),
								dataUrl: `data:application/pdf;name=guide.pdf;base64,${Buffer.from(pdf).toString("base64")}`,
							},
							{
								ref: Schema.decodeUnknownSync(AttachmentRefSchema)({
									attachmentHash: "c".repeat(64),
									mime: "image/jpeg",
								}),
								dataUrl: "data:image/jpeg;base64,/9j/",
							},
						],
					}),
				),
			);
			expect(received?.message.content).toEqual([
				{
					type: "document",
					title: "Résumé notes.txt",
					source: { type: "text", media_type: "text/plain", data: text },
				},
				{
					type: "document",
					title: "guide.pdf",
					source: {
						type: "base64",
						media_type: "application/pdf",
						data: Buffer.from(pdf).toString("base64"),
					},
				},
				{
					type: "image",
					source: { type: "base64", media_type: "image/jpeg", data: "/9j/" },
				},
				{ type: "text", text: makeBaseSendTurnInput().prompt },
			]);
		} finally {
			await Effect.runPromise(instance.shutdownEffect());
		}
	});

	it.each([
		"rejected",
		"assistant",
		"result",
		"non-limit",
		"assistant-first",
		"late-notice",
	] as const)("classifies the independent %s signal before persisting synthetic output", async (signal) => {
		const fixture = provisionalUsageLimitTurn("sdk-limited", {
			type: "user",
			message: { role: "user", content: "Finish the original request" },
			parent_tool_use_id: null,
		});
		const messages = fixture.events.flatMap((message): SDKMessage[] => {
			if (message.type === "rate_limit_event")
				return signal === "rejected" ||
					signal === "assistant-first" ||
					signal === "late-notice"
					? [message]
					: [];
			if (message.type === "assistant" && message.error === "rate_limit") {
				if (
					signal === "assistant" ||
					signal === "assistant-first" ||
					signal === "late-notice"
				)
					return [message];
				const { error: _error, ...snapshot } = message;
				return [snapshot];
			}
			if (
				message.type === "result" &&
				signal !== "result" &&
				signal !== "assistant-first" &&
				signal !== "late-notice"
			) {
				const { terminal_reason: _reason, ...result } = message;
				return [{ ...result, is_error: signal !== "non-limit" }];
			}
			return [message];
		});
		if (signal === "assistant-first" || signal === "late-notice") {
			const [notice] = messages.splice(
				messages.findIndex((message) => message.type === "rate_limit_event"),
				1,
			);
			if (!notice) throw new Error("No rejected notice in fixture");
			messages.splice(
				signal === "assistant-first" ? messages.length - 1 : messages.length,
				0,
				notice,
			);
		}
		const sink = createMockEventSink();
		let consumed = false;
		const instance = makeTestClaudeProviderInstance({
			queryFactory: () =>
				createQueryFromGenerator(
					(async function* () {
						yield* messages;
						consumed = true;
					})(),
				),
		});
		const result = await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "limited",
					inputId: "cut-off-user",
					instanceId: "account-1",
					eventSink: sink,
				}),
			),
		);
		await waitForAssertion(() => expect(consumed).toBe(true));
		const emitted = vi.mocked(sink.push).mock.calls.map(([event]) => event);
		expect(result.status).toBe("completed");
		expect(emitted.some((event) => event.type === "tool.completed")).toBe(true);
		const limits = emitted.filter(
			(event) => event.type === "session.usage_limited",
		);
		if (signal === "non-limit") {
			expect(limits).toHaveLength(0);
			expect(JSON.stringify(emitted)).toContain(provisionalLimitReply);
		} else {
			expect(limits).toHaveLength(signal === "late-notice" ? 2 : 1);
			if (signal === "late-notice")
				expect(limits[1]?.data).toEqual(limits[0]?.data);
			expect(limits[0]?.data).toMatchObject({
				instanceId: "account-1",
				rateLimitType:
					signal === "rejected" || signal === "assistant-first"
						? "seven_day"
						: "unknown",
				cutOffMessageId: "cut-off-user",
			});
			expect(JSON.stringify(emitted)).not.toContain(provisionalLimitReply);
		}
		await Effect.runPromise(instance.shutdownEffect());
	});

	it.each([
		"end",
		"throw",
	] as const)("keeps ordinary synthetic output if the SDK %s without a result", async (termination) => {
		const fixture = provisionalUsageLimitTurn("sdk-synthetic", {
			type: "user",
			message: { role: "user", content: "Run the command" },
			parent_tool_use_id: null,
		});
		const messages = fixture.events.flatMap((message): SDKMessage[] => {
			if (message.type === "result" || message.type === "rate_limit_event")
				return [];
			if (message.type === "assistant") {
				const { error: _error, ...snapshot } = message;
				return [snapshot];
			}
			return [message];
		});
		const sink = createMockEventSink();
		const instance = makeTestClaudeProviderInstance({
			queryFactory: () =>
				createQueryFromGenerator(
					(async function* () {
						yield* messages;
						if (termination === "throw")
							throw new Error("SDK connection lost after synthetic output");
					})(),
				),
		});
		await Effect.runPromise(
			instance
				.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: "synthetic",
						inputId: "command-user",
						instanceId: "account-1",
						eventSink: sink,
					}),
				)
				.pipe(Effect.exit),
		);
		const emitted = vi.mocked(sink.push).mock.calls.map(([event]) => event);
		expect(
			emitted.filter((event) => event.type === "session.usage_limited"),
		).toHaveLength(0);
		expect(JSON.stringify(emitted)).toContain(provisionalLimitReply);
		await Effect.runPromise(instance.shutdownEffect());
	});

	it("classifies an assistant limit when the SDK closes before a result", async () => {
		const fixture = provisionalUsageLimitTurn("sdk-limited", {
			type: "user",
			message: { role: "user", content: "Finish the original request" },
			parent_tool_use_id: null,
		});
		const sink = createMockEventSink();
		const instance = makeTestClaudeProviderInstance({
			queryFactory: () =>
				createMockQuery(
					fixture.events.filter(
						(message) =>
							message.type !== "result" && message.type !== "rate_limit_event",
					),
				),
		});
		await expect(
			Effect.runPromise(
				instance.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: "limited",
						inputId: "cut-off-user",
						instanceId: "account-1",
						eventSink: sink,
					}),
				),
			),
		).rejects.toThrow("SDK stream ended without result");
		const emitted = vi.mocked(sink.push).mock.calls.map(([event]) => event);
		expect(
			emitted.filter((event) => event.type === "session.usage_limited"),
		).toHaveLength(1);
		expect(JSON.stringify(emitted)).not.toContain(provisionalLimitReply);
		await Effect.runPromise(instance.shutdownEffect());
	});

	it("first turn creates a new session, calls query(), and resolves with TurnResult", async () => {
		const resultMsg = makeSuccessResult();
		const mockQuery = createMockQuery([resultMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const input = makeBaseSendTurnInput({ sessionId: "session-new" });
		const result = await Effect.runPromise(instance.sendTurnEffect(input));

		// queryFactory was called exactly once
		expect(queryFactorySpy).toHaveBeenCalledTimes(1);

		// Verify the query was called with prompt (an AsyncIterable) and options
		const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect(callArgs["prompt"]).toBeDefined();
		expect(callArgs["options"]).toBeDefined();
		expect((callArgs["options"] as Record<string, unknown>)["cwd"]).toBe(
			"/tmp/ws",
		);
		expect(
			(callArgs["options"] as Record<string, unknown>)["forwardSubagentText"],
		).toBe(true);
		expect(
			(callArgs["options"] as Record<string, unknown>)["settings"],
		).toEqual({ showThinkingSummaries: true });

		// Result should be a proper TurnResult
		expect(result.status).toBe("completed");
		expect(result.cost).toBe(0.05);
		expect(result.tokens.input).toBe(100);
		expect(result.tokens.output).toBe(50);
		expect(result.durationMs).toBe(1500);
	});

	it.each([
		{ mode: "ask" as const, expectedPermissionMode: "default" },
		{ mode: "acceptEdits" as const, expectedPermissionMode: "acceptEdits" },
		{ mode: "auto" as const, expectedPermissionMode: "auto" },
		{ mode: "full" as const, expectedPermissionMode: "bypassPermissions" },
		{ mode: "plan" as const, expectedPermissionMode: "plan" },
		{ mode: "dontAsk" as const, expectedPermissionMode: "dontAsk" },
	])("maps conduit $mode onto the SDK permission mode", async ({
		mode,
		expectedPermissionMode,
	}) => {
		queryFactorySpy = vi.fn(() => createMockQuery([makeSuccessResult()]));
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: `session-permission-${mode}`,
					permissionMode: mode,
				}),
			),
		);

		const call = queryFactorySpy.mock.calls[0]?.[0] as {
			readonly options: { readonly permissionMode?: string };
		};
		expect(call.options.permissionMode).toBe(expectedPermissionMode);
	});

	it("applies a permission-mode update that arrives during query construction", async () => {
		const query = createMockQuery([makeSuccessResult()]);
		let modeUpdate: Promise<void> | undefined;
		let instance: ClaudeProviderInstance;
		queryFactorySpy = vi.fn(() => {
			modeUpdate = Effect.runPromise(
				instance.setPermissionModeEffect("session-permission-race", "auto"),
			);
			return query;
		});
		instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-permission-race",
					permissionMode: "ask",
				}),
			),
		);
		if (!modeUpdate) {
			throw new Error("query factory did not start the permission-mode update");
		}
		await modeUpdate;

		expect(query.setPermissionMode).toHaveBeenCalledWith("auto");
	});

	it("rejects a model-less direct Claude call before query creation", async () => {
		queryFactorySpy = vi.fn(() => createMockQuery([makeSuccessResult()]));
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const outcome = await Effect.runPromise(
			Effect.result(
				instance.sendTurnEffect(
					makeRawBaseSendTurnInput({
						sessionId: "session-model-required",
					}),
				),
			),
		);

		expect(outcome._tag).toBe("Failure");
		if (outcome._tag === "Failure") {
			expect(outcome.failure.message).toContain("model");
		}
		expect(queryFactorySpy).not.toHaveBeenCalled();
	});

	it("uses the turn's Claude config dir when creating the SDK query", async () => {
		const mockQuery = createMockQuery([makeSuccessResult()]);
		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-named-instance",
					configDir: configuredClaudeConfigDir("/instances/work-claude"),
				}),
			),
		);

		const call = queryFactorySpy.mock.calls[0]?.[0] as {
			readonly options: {
				readonly env?: Record<string, string | undefined>;
			};
		};
		expect(call.options.env?.["CLAUDE_CONFIG_DIR"]).toBe(
			"/instances/work-claude",
		);
	});

	it("launches concurrent sessions with their admitted environment snapshots", async () => {
		queryFactorySpy = vi.fn(() => createMockQuery([makeSuccessResult()]));
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});
		await Promise.all(
			["a", "b"].map((id) => {
				const launch = {
					sessionId: `snapshot-${id}`,
					workspaceRoot: join(workspace, id),
					extraFolders: [join(workspace, `${id}-extra`)],
					shellEnv: Object.freeze({ CALL_MARKER: id }),
				};
				return Effect.runPromise(
					instance.sendTurnEffect(makeBaseSendTurnInput(launch)),
				);
			}),
		);
		const launches = queryFactorySpy.mock.calls.map(([call]) => ({
			cwd: call.options?.cwd,
			extra: call.options?.additionalDirectories,
			marker: call.options?.env?.["CALL_MARKER"],
		}));
		expect(launches).toEqual(
			expect.arrayContaining(
				["a", "b"].map((id) => ({
					cwd: join(workspace, id),
					extra: [join(workspace, `${id}-extra`)],
					marker: id,
				})),
			),
		);
	});

	it("uses a session's changed folder and snapshot on its next launch", async () => {
		queryFactorySpy = vi.fn(() => createMockQuery([makeSuccessResult()]));
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});
		for (const folder of ["first", "moved"]) {
			const launch = {
				sessionId: "moving-session",
				workspaceRoot: join(workspace, folder),
				extraFolders: [join(workspace, `${folder}-extra`)],
				shellEnv: Object.freeze({ CALL_MARKER: folder }),
			};
			await Effect.runPromise(
				instance.sendTurnEffect(makeBaseSendTurnInput(launch)),
			);
			await Effect.runPromise(instance.endSessionEffect(launch.sessionId));
		}
		expect(queryFactorySpy.mock.calls.map(([call]) => call.options)).toEqual([
			expect.objectContaining({
				cwd: join(workspace, "first"),
				additionalDirectories: [join(workspace, "first-extra")],
				env: expect.objectContaining({ CALL_MARKER: "first" }),
			}),
			expect.objectContaining({
				cwd: join(workspace, "moved"),
				additionalDirectories: [join(workspace, "moved-extra")],
				env: expect.objectContaining({ CALL_MARKER: "moved" }),
			}),
		]);
	});

	it("uses the current session event sink for Claude permission callbacks", async () => {
		const firstQuery = createMockQuery([
			makeSuccessResult({ session_id: "sdk-session-1" } as Record<
				string,
				unknown
			>),
		]);
		const secondQuery = createMockQuery([
			makeSuccessResult({ session_id: "sdk-session-2" } as Record<
				string,
				unknown
			>),
		]);
		queryFactorySpy = vi
			.fn()
			.mockReturnValueOnce(firstQuery)
			.mockReturnValueOnce(secondQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink1 = createMockEventSink();
		const sink2 = createMockEventSink();
		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-one",
					inputId: "turn-1",
					eventSink: sink1,
				}),
			),
		);
		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-two",
					inputId: "turn-2",
					eventSink: sink2,
				}),
			),
		);

		const secondCall = queryFactorySpy.mock.calls[1]?.[0] as {
			options: { canUseTool?: NonNullable<unknown> };
		};
		const canUseTool = secondCall.options.canUseTool as (
			toolName: string,
			toolInput: Record<string, unknown>,
			options: { signal: AbortSignal; toolUseID: string },
		) => Promise<unknown>;
		const permission = canUseTool(
			"Bash",
			{ command: "pwd" },
			{
				signal: new AbortController().signal,
				toolUseID: "tool-session-two",
			},
		);
		await waitForAssertion(() =>
			expect(sink2.requestPermission).toHaveBeenCalledOnce(),
		);
		await Effect.runPromise(
			instance.resolvePermissionEffect(
				"session-two",
				"tool-session-two",
				"once",
			),
		);
		await expect(permission).resolves.toEqual({
			behavior: "allow",
			updatedInput: { command: "pwd" },
		});

		expect(sink1.requestPermission).not.toHaveBeenCalled();
		expect(sink2.requestPermission).toHaveBeenCalledTimes(1);
	});

	it("subsequent turn enqueues into existing session without creating new query()", async () => {
		// First result resolves the first turn; second result resolves the second.
		const result1 = makeSuccessResult({ session_id: "sdk-session-1" } as Record<
			string,
			unknown
		>);
		const result2 = makeSuccessResult({
			session_id: "sdk-session-1",
			total_cost_usd: 0.1,
		} as Record<string, unknown>);

		// Use a controllable query that yields both results on demand
		let resolveSecond: (() => void) | undefined;
		const secondReady = new Promise<void>((r) => {
			resolveSecond = r;
		});
		const gen = (async function* () {
			// Yield first result
			yield result1;
			// Wait until second turn is enqueued
			await secondReady;
			yield result2;
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input1 = makeBaseSendTurnInput({
			sessionId: "session-multi",
			inputId: "turn-1",
			prompt: "First message",
			eventSink: sink,
		});

		// First turn
		const turn1Promise = Effect.runPromise(instance.sendTurnEffect(input1));
		const turn1Result = await turn1Promise;

		expect(queryFactorySpy).toHaveBeenCalledTimes(1);
		expect(turn1Result.status).toBe("completed");

		// Second turn - should reuse the query
		const input2 = makeBaseSendTurnInput({
			sessionId: "session-multi",
			inputId: "turn-2",
			prompt: "Second message",
			eventSink: sink,
		});

		const turn2Promise = Effect.runPromise(instance.sendTurnEffect(input2));
		// Unblock the second message
		resolveSecond?.();
		const turn2Result = await turn2Promise;

		// query() should NOT have been called again
		expect(queryFactorySpy).toHaveBeenCalledTimes(1);
		expect(turn2Result.status).toBe("completed");
		expect(turn2Result.cost).toBe(0.1);
	});

	it("routes translated events from a second turn to the second turn sink", async () => {
		const result1 = makeSuccessResult({ session_id: "sdk-session-1" } as Record<
			string,
			unknown
		>);
		const result2 = makeSuccessResult({
			session_id: "sdk-session-1",
			total_cost_usd: 0.1,
		} as Record<string, unknown>);
		const turn2MessageStart: SDKPartialAssistantMessage = {
			type: "stream_event",
			event: {
				type: "message_start",
				message: {
					id: "msg-turn-2",
					type: "message",
					role: "assistant",
					content: [],
					diagnostics: null,
					container: null,
					context_management: null,
					model: "claude-sonnet-4-5",
					stop_details: null,
					stop_reason: null,
					stop_sequence: null,
					usage: {
						cache_creation: null,
						cache_creation_input_tokens: null,
						cache_read_input_tokens: null,
						fallback_credit: null,
						inference_geo: null,
						input_tokens: 0,
						iterations: null,
						output_tokens: 0,
						output_tokens_details: null,
						server_tool_use: null,
						service_tier: null,
						speed: null,
					},
				},
			},
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000101",
			session_id: "sdk-session-1",
		};
		const turn2TextStart: SDKPartialAssistantMessage = {
			type: "stream_event",
			event: {
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "", citations: null },
			},
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000102",
			session_id: "sdk-session-1",
		};
		const turn2TextDelta: SDKPartialAssistantMessage = {
			type: "stream_event",
			event: {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "second turn text" },
			},
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000103",
			session_id: "sdk-session-1",
		};

		let releaseTurn2: (() => void) | undefined;
		const turn2Ready = new Promise<void>((resolve) => {
			releaseTurn2 = resolve;
		});
		const gen = (async function* () {
			yield result1;
			await turn2Ready;
			yield turn2MessageStart;
			yield turn2TextStart;
			yield turn2TextDelta;
			yield result2;
		})();
		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;
		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sinkA = createMockEventSink();
		const sinkB = createMockEventSink();
		const turn1Result = await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-multi-sink",
					inputId: "turn-1",
					eventSink: sinkA,
				}),
			),
		);
		expect(turn1Result.status).toBe("completed");

		const turn2Promise = Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-multi-sink",
					inputId: "turn-2",
					eventSink: sinkB,
				}),
			),
		);
		releaseTurn2?.();
		await turn2Promise;

		const sinkBTypes = (sinkB.push as ReturnType<typeof vi.fn>).mock.calls.map(
			([event]) => (event as CanonicalEvent).type,
		);
		const sinkAText = (sinkA.push as ReturnType<typeof vi.fn>).mock.calls.map(
			([event]) => ((event as CanonicalEvent).data as { text?: string }).text,
		);
		const sinkBText = (sinkB.push as ReturnType<typeof vi.fn>).mock.calls.map(
			([event]) => ((event as CanonicalEvent).data as { text?: string }).text,
		);
		const turnCompleted = (
			sinkB.push as ReturnType<typeof vi.fn>
		).mock.calls.find(
			([event]) => (event as CanonicalEvent).type === "turn.completed",
		)?.[0] as CanonicalEvent | undefined;
		expect(sinkBTypes).toContain("message.created");
		expect(sinkBTypes).toContain("text.delta");
		expect(sinkBText).toContain("second turn text");
		expect(sinkAText).not.toContain("second turn text");
		expect(turnCompleted?.data).toMatchObject({ messageId: "msg-turn-2" });

		await Effect.runPromise(instance.shutdownEffect());
	});

	it("does not expose deterministic child state when early child session ensure fails", async () => {
		const parentSessionId = "parent-session-ensure-fails";
		const parentClaudeSessionId = "sdk-parent-ensure-fails";
		const sdkSubagentId = "task-ensure-fails";
		const taskToolUseId = "task-tool-ensure-fails";
		const childSessionId = claudeSubagentSessionId({
			parentConduitSessionId: parentSessionId,
			parentClaudeSessionId,
			sdkSubagentId,
		});
		const taskToolUse: SDKPartialAssistantMessage = {
			type: "stream_event",
			event: {
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "tool_use",
					id: taskToolUseId,
					name: "Task",
					input: { description: "Audit auth" },
					caller: { type: "direct" },
				},
			},
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000629",
			session_id: parentClaudeSessionId,
		};
		const taskStarted = {
			type: "system",
			subtype: "task_started",
			task_id: sdkSubagentId,
			tool_use_id: taskToolUseId,
			session_id: parentClaudeSessionId,
			uuid: "00000000-0000-0000-0000-000000000630",
			description: "Audit auth",
			task_type: "explore",
		} as unknown as SDKMessage;
		let releaseResult: (() => void) | undefined;
		let taskStartedTranslated: (() => void) | undefined;
		const afterTaskStarted = new Promise<void>((resolve) => {
			taskStartedTranslated = resolve;
		});
		const resultReady = new Promise<void>((resolve) => {
			releaseResult = resolve;
		});
		const transcript: readonly SessionMessage[] = [
			{
				type: "assistant",
				uuid: "sub-assistant-ensure-fails-1",
				session_id: parentClaudeSessionId,
				parent_tool_use_id: null,
				parent_agent_id: null,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Should not persist" }],
				},
			},
		] as readonly SessionMessage[];
		const gen = (async function* () {
			yield taskToolUse;
			yield taskStarted;
			yield {
				...transcript[0],
				parent_tool_use_id: taskToolUseId,
			} as unknown as SDKMessage;
			taskStartedTranslated?.();
			await resultReady;
			yield makeSuccessResult({
				session_id: parentClaudeSessionId,
				uuid: "00000000-0000-0000-0000-000000000631" as `${string}-${string}-${string}-${string}-${string}`,
			}) as SDKMessage;
		})();
		const subagentSdk: ClaudeSubagentSdk = {
			listSubagents: vi.fn(async () => [sdkSubagentId]),
			getSubagentMessages: vi.fn(async () => transcript),
		};
		queryFactorySpy = vi.fn(() => createQueryFromGenerator(gen));
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
			subagentSdk,
			ensureClaudeSubagentSession: vi.fn(() =>
				Effect.fail(
					new ClaudeEventPersistEffectError({
						operation: "ensureClaudeSubagentSession",
						cause: new Error("db locked"),
					}),
				),
			),
		});
		const sink = createMockEventSink();
		const turnPromise = Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: parentSessionId,
					workspaceRoot: workspace,
					eventSink: sink,
				}),
			),
		);

		await afterTaskStarted;

		try {
			const events = (sink.push as ReturnType<typeof vi.fn>).mock.calls.map(
				([event]) => event as CanonicalEvent,
			);
			const deterministicChildLinks = events.filter(
				(event) =>
					event.sessionId === parentSessionId &&
					(event.data as { metadata?: Record<string, unknown> }).metadata?.[
						"childSessionId"
					] === childSessionId,
			);
			expect(deterministicChildLinks).toEqual([]);
			expect(events.some((event) => event.sessionId === childSessionId)).toBe(
				false,
			);
			const ctx = getClaudeRuntimeSessionForTest(instance, parentSessionId);
			expect(
				ctx?.tasks?.facts.get(sdkSubagentId)?.childSessionId,
			).toBeUndefined();
			expect(ctx?.subagentPollers?.has(sdkSubagentId)).toBe(false);

			releaseResult?.();
			await expect(turnPromise).resolves.toEqual(
				expect.objectContaining({ status: "completed" }),
			);
		} finally {
			releaseResult?.();
			await turnPromise.catch(() => undefined);
			await Effect.runPromise(instance.shutdownEffect());
		}
	});

	// Sol review of conduit-test-hyx7k.4: a list is the SDK's word on which runs are live. One sent
	// again because ownership learned a task's Child Session or detail would name run-1 after run-2
	// started, and the ledger would end the live run-2 lost for being off it.
	it("sends no list of its own when a task's Child Session and detail arrive after its listing", async () => {
		const parentSessionId = "parent-late-task-facts";
		const parentClaudeSessionId = "sdk-parent-late-task-facts";
		const sdkSubagentId = "task-late-facts";
		const taskToolUseId = "task-tool-late-facts";
		const gen = (async function* () {
			yield {
				type: "stream_event",
				event: {
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "tool_use",
						id: taskToolUseId,
						name: "Task",
						input: { description: "Audit auth", subagent_type: "explore" },
						caller: { type: "direct" },
					},
				},
				parent_tool_use_id: null,
				uuid: "00000000-0000-0000-0000-000000000640",
				session_id: parentClaudeSessionId,
			} satisfies SDKPartialAssistantMessage;
			yield {
				type: "system",
				subtype: "background_tasks_changed",
				tasks: [
					{
						task_id: sdkSubagentId,
						run_id: "run-1",
						task_type: "local_agent",
						description: "Audit auth",
					},
				],
				session_id: parentClaudeSessionId,
				uuid: "00000000-0000-0000-0000-000000000641",
			} as unknown as SDKMessage;
			yield {
				type: "stream_event",
				event: { type: "content_block_stop", index: 0 },
				parent_tool_use_id: null,
				uuid: "00000000-0000-0000-0000-000000000642",
				session_id: parentClaudeSessionId,
			} as SDKMessage;
			yield {
				type: "system",
				subtype: "task_started",
				task_id: sdkSubagentId,
				run_id: "run-2",
				tool_use_id: taskToolUseId,
				session_id: parentClaudeSessionId,
				uuid: "00000000-0000-0000-0000-000000000643",
				description: "Audit auth",
				task_type: "local_agent",
			} as unknown as SDKMessage;
			yield makeSuccessResult({
				session_id: parentClaudeSessionId,
				uuid: "00000000-0000-0000-0000-000000000644" as `${string}-${string}-${string}-${string}-${string}`,
			}) as SDKMessage;
		})();
		queryFactorySpy = vi.fn(() => createQueryFromGenerator(gen));
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
			subagentSdk: {
				listSubagents: vi.fn(async () => [sdkSubagentId]),
				getSubagentMessages: vi.fn(async () => []),
			},
		});
		const sink = createMockEventSink();
		try {
			await Effect.runPromise(
				instance.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: parentSessionId,
						workspaceRoot: workspace,
						eventSink: sink,
					}),
				),
			);
			expect(
				vi
					.mocked(sink.push)
					.mock.calls.flatMap(([event]) =>
						event.type === "evidence.tasks_snapshot" ? [event.data] : [],
					),
			).toEqual([
				{
					label: "",
					tasks: [
						expect.objectContaining({
							key: { taskId: sdkSubagentId, runId: "run-1" },
						}),
					],
				},
				// The query's end clears its tasks.
				{ label: "", tasks: [] },
			]);
			// The late facts did arrive.
			expect(
				getClaudeRuntimeSessionForTest(
					instance,
					parentSessionId,
				)?.tasks?.facts.get(sdkSubagentId)?.childSessionId,
			).toBe(
				claudeSubagentSessionId({
					parentConduitSessionId: parentSessionId,
					parentClaudeSessionId,
					sdkSubagentId,
				}),
			);
		} finally {
			await Effect.runPromise(instance.shutdownEffect());
		}
	});

	it("final-reads the child and stops polling when the SDK stream ends without a result", async () => {
		const parentClaudeSessionId = "sdk-parent-no-result";
		const sdkSubagentId = "task-no-result";
		const taskToolUse: SDKPartialAssistantMessage = {
			type: "stream_event",
			event: {
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "tool_use",
					id: "task-tool-no-result",
					name: "Task",
					input: { description: "No result task" },
					caller: { type: "direct" },
				},
			},
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000632",
			session_id: parentClaudeSessionId,
		};
		const taskStarted = {
			type: "system",
			subtype: "task_started",
			task_id: sdkSubagentId,
			tool_use_id: "task-tool-no-result",
			session_id: parentClaudeSessionId,
			uuid: "00000000-0000-0000-0000-000000000634",
			description: "No result task",
		} as unknown as SDKMessage;
		const subagentSdk: ClaudeSubagentSdk = {
			listSubagents: vi.fn(async () => [sdkSubagentId]),
			getSubagentMessages: vi.fn(async () => []),
		};
		let pollFiber: Fiber.Fiber<void, never> | undefined;
		queryFactorySpy = vi.fn(() =>
			createQueryFromGenerator(
				(async function* () {
					yield taskToolUse;
					yield taskStarted;
					pollFiber = getClaudeRuntimeSessionForTest(
						instance,
						"parent-no-result",
					)?.subagentPollers?.get(sdkSubagentId)?.fiber;
				})(),
			),
		);
		const finalized = vi.fn();
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
			subagentSdk,
			subagentPollIntervalMs: 10,
			runnerFactory: (deps, emit) =>
				makeClaudeSessionRunner(
					{ ...deps, onSubagentFinalizationComplete: finalized },
					emit,
				),
		});

		const result = await Effect.runPromise(
			Effect.result(
				instance.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: "parent-no-result",
						workspaceRoot: workspace,
						eventSink: createMockEventSink(),
					}),
				),
			),
		);
		expect(result._tag).toBe("Failure");
		await vi.waitFor(() =>
			expect(subagentSdk.getSubagentMessages).toHaveBeenCalled(),
		);
		const reads = vi.mocked(subagentSdk.getSubagentMessages).mock.calls.length;
		// Finalization completes the final read and removes every periodic feed.
		await vi.waitFor(() => expect(finalized).toHaveBeenCalled());
		if (!pollFiber) throw new Error("No periodic subagent poll fiber started");
		// Await actual termination so a leaked fiber cannot hide behind map removal.
		await Effect.runPromise(Fiber.await(pollFiber));
		expect(
			getClaudeRuntimeSessionForTest(instance, "parent-no-result")
				?.subagentPollers?.size,
		).toBe(0);
		expect(subagentSdk.getSubagentMessages).toHaveBeenCalledTimes(reads);

		await Effect.runPromise(instance.shutdownEffect());
	});

	it.each([
		"parent result",
		"Stop",
		"stream-end",
	] as const)("completes %s before hung reads and bounds all end finalization to the configured deadline", async (ending) => {
		const clock = ManagedRuntime.make(TestClock.layer());
		const clockContext = await clock.context();
		const parentClaudeSessionId = "sdk-parent-final-poll-timeout";
		const sdkSubagentId = "task-final-poll-timeout";
		const taskToolUse: SDKPartialAssistantMessage = {
			type: "stream_event",
			event: {
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "tool_use",
					id: "task-tool-final-poll-timeout",
					name: "Task",
					input: { description: "Final poll timeout task" },
					caller: { type: "direct" },
				},
			},
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000636",
			session_id: parentClaudeSessionId,
		};
		const taskStarted = {
			type: "system",
			subtype: "task_started",
			task_id: sdkSubagentId,
			tool_use_id: "task-tool-final-poll-timeout",
			session_id: parentClaudeSessionId,
			uuid: "00000000-0000-0000-0000-000000000633",
			description: "Final poll timeout task",
		} as unknown as SDKMessage;
		const result = makeSuccessResult({
			session_id: parentClaudeSessionId,
			uuid: "00000000-0000-0000-0000-000000000635" as `${string}-${string}-${string}-${string}-${string}`,
		} as Record<string, unknown>);
		const taskIds = [sdkSubagentId, `${sdkSubagentId}-2`, `${sdkSubagentId}-3`];
		let releaseStream = () => {};
		const streamReleased = new Promise<void>((resolve) => {
			releaseStream = resolve;
		});
		let markTasksStarted = () => {};
		const tasksStarted = new Promise<void>((resolve) => {
			markTasksStarted = resolve;
		});
		const finishPolls: Array<(messages: readonly SessionMessage[]) => void> =
			[];
		const releasePendingPolls = async () => {
			for (let i = 0; i < 3; i++) {
				const releases = finishPolls.splice(0);
				for (const release of releases) release([]);
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
		};
		const subagentSdk: ClaudeSubagentSdk = {
			listSubagents: vi.fn(async () => [sdkSubagentId]),
			getSubagentMessages: vi.fn(
				() =>
					new Promise<readonly SessionMessage[]>((resolve) => {
						finishPolls.push(resolve);
					}),
			),
		};
		const query = createQueryFromGenerator(
			(async function* () {
				for (const [index, taskId] of taskIds.entries()) {
					if (
						taskToolUse.event.type !== "content_block_start" ||
						taskStarted.type !== "system" ||
						taskStarted.subtype !== "task_started"
					)
						throw new Error("Invalid task fixture");
					yield {
						...taskToolUse,
						event: {
							...taskToolUse.event,
							index,
							content_block: {
								...taskToolUse.event.content_block,
								id: `${taskId}-tool`,
							},
						},
					};
					yield {
						...taskStarted,
						task_id: taskId,
						tool_use_id: `${taskId}-tool`,
					};
				}
				markTasksStarted();
				await streamReleased;
				if (ending === "parent result") yield result;
				if (ending === "Stop")
					yield makeErrorResult({ errors: ["Interrupted"] });
			})(),
		);
		query.close = vi.fn(releaseStream);
		vi.mocked(query.interrupt).mockImplementation(async () => {
			releaseStream();
			return undefined;
		});
		let runner: SessionRunner | undefined;
		const finalized = vi.fn();
		const instance = makeTestClaudeProviderInstance({
			queryFactory: ({ prompt }) => {
				const stream = query[Symbol.asyncIterator]();
				return Object.assign({}, query, {
					[Symbol.asyncIterator]: () =>
						(async function* () {
							await prompt[Symbol.asyncIterator]().next();
							yield* stream;
						})(),
				});
			},
			subagentSdk,
			subagentPollIntervalMs: 10,
			subagentPollTimeoutMs: 100,
			runnerFactory: (deps, emit) =>
				makeClaudeSessionRunner(
					{ ...deps, onSubagentFinalizationComplete: finalized },
					emit,
				).pipe(
					Effect.provide(clockContext),
					Effect.tap((created) =>
						Effect.sync(() => {
							runner = created;
						}),
					),
				),
		});
		const sink = createMockEventSink();
		const turnPromise = clock.runPromise(
			Effect.result(
				instance.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: "parent-final-poll-timeout",
						workspaceRoot: workspace,
						eventSink: sink,
					}),
				),
			),
		);
		try {
			await tasksStarted;
			await clock.runPromise(TestClock.adjust("10 millis"));
			expect(subagentSdk.getSubagentMessages).toHaveBeenCalledTimes(3);
			const ctx = getClaudeRuntimeSessionForTest(
				instance,
				"parent-final-poll-timeout",
			);
			if (!ctx) throw new Error("No runtime context");
			const denyApproval = vi.fn(() => Effect.void);
			ctx.approvalResolvers.set("pending-approval", {
				registeredAt: Date.now(),
				resolve: denyApproval,
			});
			const stop =
				ending === "Stop"
					? clock.runPromise(instance.interruptTurnEffect(ctx.sessionId))
					: Promise.resolve(releaseStream());
			// Foreground cleanup must finish while every transcript and timeout is pending.
			const turnResult = await turnPromise;
			if (ending === "stream-end") expect(turnResult._tag).toBe("Failure");
			else {
				expect(turnResult._tag).toBe("Success");
				if (turnResult._tag === "Success")
					expect(turnResult.success.status).toBe(
						ending === "Stop" ? "interrupted" : "completed",
					);
			}
			await stop;
			if (ending === "Stop") {
				expect(denyApproval).toHaveBeenCalledWith("reject");
				expect(query.interrupt).toHaveBeenCalledOnce();
				expect(query.close).not.toHaveBeenCalled();
				expect(
					vi
						.mocked(sink.push)
						.mock.calls.some(([event]) => event.type === "turn.interrupted"),
				).toBe(true);
			}
			// The ended query's tasks can never report again: its list empties, once. Gap: a
			// stream end that fails the turn reports no list to the turn's sink. It never did; the
			// routed messages' republish hid that until conduit-test-hyx7k.2 deleted it.
			if (ending !== "stream-end")
				expect(
					vi
						.mocked(sink.push)
						.mock.calls.flatMap(([event]) =>
							event.type === "evidence.tasks_snapshot" ? [event.data] : [],
						),
				).toEqual([{ label: "", tasks: [] }]);
			await clock.runPromise(TestClock.adjust("99 millis"));
			expect(runner?.hasPendingSubagentFinalizers?.(ctx.sessionId)).toBe(true);
			expect(finalized).not.toHaveBeenCalled();
			await clock.runPromise(TestClock.adjust("1 millis"));
			expect(runner?.hasPendingSubagentFinalizers?.(ctx.sessionId)).toBe(false);
			expect(finalized).toHaveBeenCalled();
			expect(ctx.subagentPollers?.size).toBe(0);
			// Completing abandoned SDK promises cannot resurrect a feed or emit history.
			const emitted = vi.mocked(sink.push).mock.calls.length;
			expect(finishPolls.length).toBeGreaterThan(0);
			await releasePendingPolls();
			expect(finishPolls).toHaveLength(0);
			expect(vi.mocked(sink.push).mock.calls).toHaveLength(emitted);
		} finally {
			releaseStream();
			await releasePendingPolls();
			await Promise.race([turnPromise.catch(() => undefined), delay(25)]);
			await Effect.runPromise(instance.shutdownEffect());
			await clock.dispose();
		}
	});

	it("restarts the SDK query when the Claude agent changes between turns", async () => {
		const result1 = makeSuccessResult({ session_id: "sdk-session-1" } as Record<
			string,
			unknown
		>);
		const resultFromOldQuery = makeSuccessResult({
			session_id: "sdk-session-1",
			total_cost_usd: 9.99,
		} as Record<string, unknown>);
		const resultFromNewQuery = makeSuccessResult({
			session_id: "sdk-session-2",
			total_cost_usd: 0.22,
		} as Record<string, unknown>);

		let releaseOldQuery: (() => void) | undefined;
		const oldQueryReleased = new Promise<void>((resolve) => {
			releaseOldQuery = resolve;
		});
		const oldGen = (async function* () {
			yield result1;
			await oldQueryReleased;
			yield resultFromOldQuery;
		})();
		const oldQuery = Object.assign(oldGen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(() => releaseOldQuery?.()),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: oldGen.next.bind(oldGen),
			return: oldGen.return.bind(oldGen),
			throw: oldGen.throw.bind(oldGen),
			[Symbol.asyncIterator]: () => oldGen,
		}) as unknown as Query;
		const newQuery = createMockQuery([resultFromNewQuery]);
		queryFactorySpy = vi
			.fn()
			.mockReturnValueOnce(oldQuery)
			.mockReturnValueOnce(newQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});
		const sink = createMockEventSink();

		const firstResult = await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-agent",
					inputId: "turn-1",
					agent: "Explore",
					eventSink: sink,
				}),
			),
		);
		expect(firstResult.status).toBe("completed");

		const secondPromise = Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-agent",
					inputId: "turn-2",
					agent: "Plan",
					eventSink: sink,
				}),
			),
		);

		try {
			await vi.waitFor(() => expect(queryFactorySpy).toHaveBeenCalledTimes(2));
			expect(queryFactorySpy).toHaveBeenCalledTimes(2);
			expect(oldQuery.close).toHaveBeenCalledTimes(1);
			expect(
				(queryFactorySpy.mock.calls[0]?.[0] as { options: { agent?: string } })
					.options.agent,
			).toBe("Explore");
			expect(
				(queryFactorySpy.mock.calls[1]?.[0] as { options: { agent?: string } })
					.options.agent,
			).toBe("Plan");

			const secondResult = await secondPromise;
			expect(secondResult.cost).toBe(0.22);
		} finally {
			releaseOldQuery?.();
			await Promise.race([
				secondPromise.catch(() => undefined),
				new Promise((resolve) => setTimeout(resolve, 25)),
			]);
			await Effect.runPromise(instance.shutdownEffect());
		}
	});

	it("sends the server-prepared handoff prompt verbatim when the agent changes", async () => {
		const oldQuery = createMockQuery([
			makeSuccessResult({ session_id: "sdk-session-1" } as Record<
				string,
				unknown
			>),
		]);
		const newQuery = createMockQuery([
			makeSuccessResult({
				session_id: "sdk-session-2",
				total_cost_usd: 0.22,
			} as Record<string, unknown>),
		]);
		queryFactorySpy = vi
			.fn()
			.mockReturnValueOnce(oldQuery)
			.mockReturnValueOnce(newQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});
		const sink = createMockEventSink();

		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-agent-history",
					inputId: "turn-1",
					agent: "Explore",
					eventSink: sink,
				}),
			),
		);

		const preparedPrompt =
			"Earlier investigation found the config bug.\n\nApply the same fix to the other file.";
		const handoff = { included: 2, omitted: 1, tokens: 29 };
		const secondResult = await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-agent-history",
					inputId: "turn-2",
					prompt: preparedPrompt,
					handoff,
					agent: "Plan",
					eventSink: sink,
				}),
			),
		);

		expect(secondResult.status).toBe("completed");
		expect(secondResult.handoff).toEqual(handoff);
		expect(queryFactorySpy).toHaveBeenCalledTimes(2);
		const promptText = await readFirstPromptText(
			queryFactorySpy.mock.calls[1]?.[0],
		);

		expect(promptText).toBe(preparedPrompt);
		expect(promptText).not.toContain("[tool-call:");
		expect(promptText).not.toContain("[tool-result");

		await Effect.runPromise(instance.shutdownEffect());
	});

	it("restarts an idle query when the server requires a fresh native session", async () => {
		let releaseOldQuery: (() => void) | undefined;
		const oldQueryFinished = new Promise<void>((resolve) => {
			releaseOldQuery = resolve;
		});
		const oldQuery = createQueryFromGenerator(
			(async function* () {
				yield makeSuccessResult({ session_id: "sdk-session-1" });
				await oldQueryFinished;
			})(),
		);
		vi.mocked(oldQuery.close).mockImplementation(() => releaseOldQuery?.());
		const newQuery = createMockQuery([
			makeSuccessResult({ session_id: "sdk-session-2" } as Record<
				string,
				unknown
			>),
		]);
		queryFactorySpy = vi
			.fn()
			.mockReturnValueOnce(oldQuery)
			.mockReturnValueOnce(newQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});
		const sink = createMockEventSink();

		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-agent-no-history",
					inputId: "turn-1",
					agent: "Explore",
					eventSink: sink,
				}),
			),
		);
		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-agent-no-history",
					inputId: "turn-2",
					prompt: "Fresh agent prompt.",
					agent: "Explore",
					startFreshNativeSession: true,
					eventSink: sink,
				}),
			),
		);

		const promptText = await readFirstPromptText(
			queryFactorySpy.mock.calls[1]?.[0],
		);
		expect(promptText).toBe("Fresh agent prompt.");
		expect(queryFactorySpy).toHaveBeenCalledTimes(2);
		expect(oldQuery.close).toHaveBeenCalledOnce();
		expect(queryFactorySpy.mock.calls[1]?.[0]?.options).toBeDefined();
		expect(queryFactorySpy.mock.calls[1]?.[0]?.options?.resume).toBeUndefined();

		await Effect.runPromise(instance.shutdownEffect());
	});

	it("rejects a Claude agent change while the current turn is active", async () => {
		const result = makeSuccessResult({ session_id: "sdk-session-1" } as Record<
			string,
			unknown
		>);
		let releaseResult: (() => void) | undefined;
		const resultReady = new Promise<void>((resolve) => {
			releaseResult = resolve;
		});
		const gen = (async function* () {
			await resultReady;
			yield result;
		})();
		const query = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;
		queryFactorySpy = vi.fn(() => query);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});
		const sink = createMockEventSink();
		const firstPromise = Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-active-agent",
					inputId: "turn-1",
					agent: "Explore",
					eventSink: sink,
				}),
			),
		);
		await vi.waitFor(() => expect(queryFactorySpy).toHaveBeenCalledOnce());

		const secondResult = await Effect.runPromise(
			instance
				.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: "session-active-agent",
						inputId: "turn-2",
						agent: "Plan",
						eventSink: sink,
					}),
				)
				.pipe(Effect.result),
		);

		releaseResult?.();
		await firstPromise;
		await Effect.runPromise(instance.shutdownEffect());
		expect(secondResult).toMatchObject({
			_tag: "Failure",
			failure: {
				cause: {
					code: "provider_error",
					message: expect.stringMatching(
						/Cannot switch Claude agent while a turn is active/,
					),
				},
			},
		});
		expect(queryFactorySpy).toHaveBeenCalledTimes(1);
	});

	it("resume uses the server-resolved SDK session", async () => {
		const resultMsg = makeSuccessResult();
		const mockQuery = createMockQuery([resultMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const input = makeBaseSendTurnInput({
			sessionId: "session-resume",
			resumeSessionId: "prev-sdk-session-123",
			nativeThread: {
				configDir: configuredClaudeConfigDir("/claude/resume"),
				resumeSessionId: "legacy-native-thread-session",
				projectId: "test-project",
				firstSequence: 12,
				deliveredThrough: 40,
			},
		});

		await Effect.runPromise(instance.sendTurnEffect(input));

		const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect((callArgs["options"] as Record<string, unknown>)["resume"]).toBe(
			"prev-sdk-session-123",
		);
	});

	it("abort signal propagates to SDK options", async () => {
		const resultMsg = makeSuccessResult();
		const mockQuery = createMockQuery([resultMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const abortController = new AbortController();
		const input = makeBaseSendTurnInput({
			sessionId: "session-abort",
			abortSignal: abortController.signal,
		});

		await Effect.runPromise(instance.sendTurnEffect(input));

		const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect(
			(callArgs["options"] as Record<string, unknown>)["abortController"],
		).toBeDefined();
		expect(
			(callArgs["options"] as Record<string, unknown>)["abortController"],
		).toBeInstanceOf(AbortController);
	});

	it.each([
		"queued",
		"handed",
		"retune",
		"detach",
	] as const)("recalls only the queued input while the active run finishes, phase=%s", async (phase) => {
		const handed = phase === "handed";
		let releaseBoundary = () => {};
		const boundary = new Promise<void>((resolve) => {
			releaseBoundary = resolve;
		});
		let secondHanded = false;
		let releaseLifecycle = () => {};
		const lifecycle = new Promise<void>((resolve) => {
			releaseLifecycle = resolve;
		});
		const firstId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const secondId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const firstSink = createMockEventSink();
		const secondSink = createMockEventSink();
		let query: Query | undefined;
		const started: string[] = [];
		const instance = makeTestClaudeProviderInstance({
			queryFactory: ({ prompt }) => {
				if (typeof prompt === "string") throw new Error("Expected stream");
				const inputs = prompt[Symbol.asyncIterator]();
				query = createQueryFromGenerator(
					(async function* (): AsyncGenerator<SDKMessage> {
						const first = await inputs.next();
						if (first.done) return;
						started.push(firstId);
						yield {
							type: "command_lifecycle",
							state: "started",
							command_uuid: firstId,
							uuid: firstId,
							session_id: "sdk-recall",
						};
						await boundary;
						if (!handed)
							yield makeSuccessResult({ user_message_uuid: firstId });
						const second = await inputs.next();
						if (second.done) return;
						secondHanded = true;
						await lifecycle;
						started.push(secondId);
						yield {
							type: "command_lifecycle",
							state: "started",
							command_uuid: secondId,
							uuid: secondId,
							session_id: "sdk-recall",
						};
						yield makeSuccessResult({
							user_message_uuids: [firstId, secondId],
						});
					})(),
				);
				return query;
			},
		});
		const first = makeBaseSendTurnInput({
			inputId: firstId,
			runId: "first-run",
			eventSink: firstSink,
		});
		expect(
			(await Effect.runPromise(instance.sendTurnEffect(first))).status,
		).toBe("accepted");
		const ctx = getClaudeRuntimeSessionForTest<ClaudeSessionContext>(
			instance,
			first.sessionId,
		);
		if (!ctx || !query) throw new Error("Missing live SDK context");
		const enqueue = vi.spyOn(ctx.promptQueue, "enqueue");
		const controller = new AbortController();
		let resultStatus: string | undefined;
		const second = Effect.runFork(
			instance
				.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: first.sessionId,
						inputId: secondId,
						runId: "second-run",
						abortSignal: controller.signal,
						eventSink: secondSink,
						...(phase === "retune" ? { variant: "high" } : {}),
					}),
				)
				.pipe(
					Effect.tap((result) =>
						Effect.sync(() => {
							resultStatus = result.status;
						}),
					),
				),
		);
		if (phase === "retune") {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(enqueue).not.toHaveBeenCalled();
		} else await vi.waitFor(() => expect(enqueue).toHaveBeenCalled());
		if (handed) {
			releaseBoundary();
			await vi.waitFor(() => expect(secondHanded).toBe(true));
		}
		if (phase === "detach") await Effect.runPromise(Fiber.interrupt(second));
		else controller.abort();
		try {
			if (phase !== "detach")
				await vi.waitFor(() =>
					expect(resultStatus).toBe(
						handed
							? "indeterminate"
							: phase === "retune"
								? "interrupted"
								: "cancelled",
					),
				);
			expect(query.close).not.toHaveBeenCalled();
			expect(query.interrupt).not.toHaveBeenCalled();
			expect(
				vi
					.mocked(firstSink.push)
					.mock.calls.filter(([event]) => event.type === "turn.interrupted"),
			).toHaveLength(0);
			releaseBoundary();
			releaseLifecycle();
			await vi.waitFor(() =>
				expect(
					[
						...vi.mocked(firstSink.push).mock.calls,
						...vi.mocked(secondSink.push).mock.calls,
					].filter(([event]) => event.type === "turn.completed"),
					// Detachment leaves B live after A's result. The later exact cohort
					// result retains A's owner too; projection ignores its duplicate end.
				).toHaveLength(phase === "detach" ? 3 : 1),
			);
			await vi.waitFor(() =>
				expect(started).toEqual(
					handed || phase === "detach" ? [firstId, secondId] : [firstId],
				),
			);
			expect(
				vi
					.mocked(secondSink.push)
					.mock.calls.filter(([event]) => event.type === "run.started"),
			).toHaveLength(handed || phase === "detach" ? 1 : 0);
		} finally {
			releaseBoundary();
			releaseLifecycle();
			await Effect.runPromise(Fiber.interrupt(second));
			await Effect.runPromise(ctx.promptQueue.close());
		}
	});

	it("waits for an intake acknowledgement already being committed when recall arrives", async () => {
		let releaseStart = () => {};
		const started = new Promise<void>((resolve) => {
			releaseStart = resolve;
		});
		let startPersisting = false;
		const sink = createMockEventSink();
		sink.push = vi.fn((event) =>
			event.type === "run.started"
				? Effect.promise(() => {
						startPersisting = true;
						return started;
					})
				: Effect.void,
		);
		const controller = new AbortController();
		const inputId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		let query: Query | undefined;
		const instance = makeTestClaudeProviderInstance({
			queryFactory: ({ prompt }) => {
				if (typeof prompt === "string") throw new Error("Expected stream");
				const inputs = prompt[Symbol.asyncIterator]();
				query = createQueryFromGenerator(
					(async function* (): AsyncGenerator<SDKMessage> {
						await inputs.next();
						yield {
							type: "command_lifecycle",
							state: "started",
							command_uuid: inputId,
							uuid: inputId,
							session_id: "sdk-start-recall",
						};
						yield makeSuccessResult({ user_message_uuid: inputId });
					})(),
				);
				return query;
			},
		});
		let resultStatus: string | undefined;
		const send = Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					inputId,
					runId: "start-run",
					eventSink: sink,
					abortSignal: controller.signal,
				}),
			),
		).then((result) => {
			resultStatus = result.status;
		});
		await vi.waitFor(() => expect(startPersisting).toBe(true));
		controller.abort();
		try {
			await new Promise<void>((resolve) => setTimeout(resolve, 25));
			expect(resultStatus).toBeUndefined();
			releaseStart();
			await send;
			expect(resultStatus).toBe("accepted");
			expect(query?.interrupt).not.toHaveBeenCalled();
			expect(query?.close).not.toHaveBeenCalled();
			expect(
				vi
					.mocked(sink.push)
					.mock.calls.filter(([event]) => event.type === "run.started"),
			).toHaveLength(1);
		} finally {
			releaseStart();
			await send;
		}
	});

	it("recalls an input aborted during setup and admits a later model change", async () => {
		let releaseSetup = () => {};
		const setup = new Promise<void>((resolve) => {
			releaseSetup = resolve;
		});
		const prepareQuery = vi.fn(() => setup);
		const controller = new AbortController();
		const firstId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const secondId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const handed: string[] = [];
		let query: Query | undefined;
		const instance = makeTestClaudeProviderInstance({
			runnerFactory: (deps, emit) =>
				makeClaudeSessionRunner({ ...deps, prepareQuery }, emit),
			queryFactory: ({ prompt }) => {
				if (typeof prompt === "string") throw new Error("Expected stream");
				const inputs = prompt[Symbol.asyncIterator]();
				query = createQueryFromGenerator(
					(async function* (): AsyncGenerator<SDKMessage> {
						const next = await inputs.next();
						if (next.done || !next.value.uuid) return;
						handed.push(next.value.uuid);
						yield {
							type: "command_lifecycle",
							state: "started",
							command_uuid: next.value.uuid,
							uuid: next.value.uuid,
							session_id: "sdk-setup-recall",
						};
						yield makeSuccessResult({ user_message_uuid: next.value.uuid });
					})(),
				);
				return query;
			},
		});
		const first = Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					inputId: firstId,
					runId: "first-run",
					abortSignal: controller.signal,
				}),
			),
		);
		await vi.waitFor(() => expect(prepareQuery).toHaveBeenCalled());
		controller.abort();
		releaseSetup();
		expect((await first).status).toBe("cancelled");
		let secondStatus: string | undefined;
		const second = Effect.runFork(
			instance
				.sendTurnEffect(
					makeBaseSendTurnInput({
						inputId: secondId,
						runId: "second-run",
						variant: "high",
					}),
				)
				.pipe(
					Effect.tap((result) =>
						Effect.sync(() => {
							secondStatus = result.status;
						}),
					),
				),
		);
		try {
			await vi.waitFor(() => expect(secondStatus).toBe("accepted"));
			expect(handed).toEqual([secondId]);
			expect(query?.interrupt).not.toHaveBeenCalled();
			expect(query?.close).not.toHaveBeenCalled();
		} finally {
			await Effect.runPromise(Fiber.interrupt(second));
		}
	});

	it("forwards SendTurnInput.variant as SDK options.effort", async () => {
		const resultMsg = makeSuccessResult();
		const mockQuery = createMockQuery([resultMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const input = makeBaseSendTurnInput({
			sessionId: "session-effort",
			variant: "high",
		});

		await Effect.runPromise(instance.sendTurnEffect(input));

		const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect((callArgs["options"] as Record<string, unknown>)["effort"]).toBe(
			"high",
		);
	});

	it("fails invalid JSON-shaped SDK options before calling query", async () => {
		queryFactorySpy = vi.fn(() => createMockQuery([makeSuccessResult()]));

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const result = await Effect.runPromise(
			instance
				.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: "session-invalid-options",
						variant: "turbo",
					}),
				)
				.pipe(Effect.result),
		);

		expect(result._tag).toBe("Failure");
		if (result._tag === "Failure") {
			expect(result.failure.message).toContain(
				"Claude SDK options decode failed",
			);
		}
		expect(queryFactorySpy).not.toHaveBeenCalled();
	});

	it("omits SDK options.effort when no variant is supplied", async () => {
		const resultMsg = makeSuccessResult();
		const mockQuery = createMockQuery([resultMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const input = makeBaseSendTurnInput({
			sessionId: "session-default-effort",
		});

		await Effect.runPromise(instance.sendTurnEffect(input));

		const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect(
			(callArgs["options"] as Record<string, unknown>)["effort"],
		).toBeUndefined();
	});

	it("does not pass direct Anthropic API credentials from the daemon's environment into Claude Code", async () => {
		const originalApiKey = process.env["ANTHROPIC_API_KEY"];
		const originalAuthToken = process.env["ANTHROPIC_AUTH_TOKEN"];
		const originalBaseUrl = process.env["ANTHROPIC_BASE_URL"];
		process.env["ANTHROPIC_API_KEY"] = "bad-key-from-opencode";
		process.env["ANTHROPIC_AUTH_TOKEN"] = "bad-token-from-opencode";
		process.env["ANTHROPIC_BASE_URL"] =
			"http://127.0.0.1:4096/api/provider/anthropic/v1";
		try {
			const resultMsg = makeSuccessResult();
			const mockQuery = createMockQuery([resultMsg]);
			queryFactorySpy = vi.fn(() => mockQuery);

			const instance = makeTestClaudeProviderInstance({
				queryFactory: queryFactorySpy,
			});

			await Effect.runPromise(
				instance.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: "session-local-claude-auth",
					}),
				),
			);

			const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
				string,
				unknown
			>;
			const env = (callArgs["options"] as Record<string, unknown>)["env"] as
				| Record<string, string | undefined>
				| undefined;
			expect(env).toBeDefined();
			expect(env?.["ANTHROPIC_API_KEY"]).toBeUndefined();
			expect(env?.["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
			expect(env?.["ANTHROPIC_BASE_URL"]).toBeUndefined();
			expect(env?.["CLAUDE_AGENT_SDK_CLIENT_APP"]).toBe("conduit");
		} finally {
			if (originalApiKey === undefined) {
				delete process.env["ANTHROPIC_API_KEY"];
			} else {
				process.env["ANTHROPIC_API_KEY"] = originalApiKey;
			}
			if (originalAuthToken === undefined) {
				delete process.env["ANTHROPIC_AUTH_TOKEN"];
			} else {
				process.env["ANTHROPIC_AUTH_TOKEN"] = originalAuthToken;
			}
			if (originalBaseUrl === undefined) {
				delete process.env["ANTHROPIC_BASE_URL"];
			} else {
				process.env["ANTHROPIC_BASE_URL"] = originalBaseUrl;
			}
		}
	});

	it("uses the [1m] SDK model suffix for Sonnet when contextWindow is 1m", async () => {
		const resultMsg = makeSuccessResult();
		const mockQuery = createMockQuery([resultMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-sonnet-1m",
					model: { providerId: "claude", modelId: "claude-sonnet-4-6" },
					contextWindow: "1m",
				}),
			),
		);

		const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect((callArgs["options"] as Record<string, unknown>)["model"]).toBe(
			"claude-sonnet-4-6[1m]",
		);
	});

	it("stores requested, outbound, and expected model ids before init is translated", async () => {
		let releaseInit: (() => void) | undefined;
		const initReady = new Promise<void>((resolve) => {
			releaseInit = resolve;
		});
		const initMessage = {
			type: "system",
			subtype: "init",
			model: "claude-sonnet-5[1m]",
			session_id: "sdk-oracle-session",
		} as unknown as SDKMessage;
		const query = createQueryFromGenerator(
			(async function* () {
				await initReady;
				yield initMessage;
				yield makeSuccessResult() as SDKMessage;
			})(),
		);
		const capabilitiesService = makeCapabilitiesService([
			{
				id: "sonnet",
				name: "Sonnet",
				providerId: "claude",
				resolvedModel: "claude-sonnet-5",
			},
		]);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: vi.fn(() => query),
			capabilitiesService,
		});

		const resultPromise = Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-oracle-before-init",
					model: { providerId: "claude", modelId: "sonnet" },
					contextWindow: "1m",
				}),
			),
		);

		await waitForAssertion(() => {
			const ctx = getClaudeRuntimeSessionForTest<ClaudeSessionContext>(
				instance,
				"session-oracle-before-init",
			);
			expect(ctx).toMatchObject({
				currentModel: "sonnet",
				currentApiModelId: "sonnet[1m]",
				expectedApiModelId: "claude-sonnet-5[1m]",
			});
		});
		expect(capabilitiesService.get).toHaveBeenCalledWith("/tmp/ws");

		releaseInit?.();
		await resultPromise;
	});

	it("suppresses the expected model for a named agent", async () => {
		const capabilitiesService = makeCapabilitiesService([
			{
				id: "sonnet",
				name: "Sonnet",
				providerId: "claude",
				resolvedModel: "claude-sonnet-5",
			},
		]);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: vi.fn(() => createMockQuery([makeSuccessResult()])),
			capabilitiesService,
		});

		await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-agent-oracle",
					model: { providerId: "claude", modelId: "sonnet" },
					agent: "reviewer",
				}),
			),
		);

		const ctx = getClaudeRuntimeSessionForTest<ClaudeSessionContext>(
			instance,
			"session-agent-oracle",
		);
		expect(capabilitiesService.get).not.toHaveBeenCalled();
		expect(ctx?.currentModel).toBe("sonnet");
		expect(ctx?.currentApiModelId).toBe("sonnet");
		expect(ctx?.expectedApiModelId).toBeUndefined();
	});

	it("degrades capability lookup failure without failing a modeled turn", async () => {
		const capabilitiesService = makeCapabilitiesService(
			[],
			new Error("catalog unavailable"),
		);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: vi.fn(() => createMockQuery([makeSuccessResult()])),
			capabilitiesService,
		});

		const result = await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-oracle-degraded",
					model: { providerId: "claude", modelId: "sonnet" },
				}),
			),
		);

		const ctx = getClaudeRuntimeSessionForTest<ClaudeSessionContext>(
			instance,
			"session-oracle-degraded",
		);
		expect(result.status).toBe("completed");
		expect(capabilitiesService.get).toHaveBeenCalledWith("/tmp/ws");
		expect(ctx?.currentModel).toBe("sonnet");
		expect(ctx?.currentApiModelId).toBe("sonnet");
		expect(ctx?.expectedApiModelId).toBeUndefined();
	});

	it("uses the base SDK model id when contextWindow is 200k or absent", async () => {
		for (const [sessionId, contextWindow] of [
			["session-sonnet-200k", "200k"],
			["session-sonnet-default", undefined],
		] as const) {
			const resultMsg = makeSuccessResult();
			const mockQuery = createMockQuery([resultMsg]);
			queryFactorySpy = vi.fn(() => mockQuery);

			const instance = makeTestClaudeProviderInstance({
				queryFactory: queryFactorySpy,
			});

			await Effect.runPromise(
				instance.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId,
						model: { providerId: "claude", modelId: "claude-sonnet-4-6" },
						...(contextWindow ? { contextWindow } : {}),
					}),
				),
			);

			const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
				string,
				unknown
			>;
			expect((callArgs["options"] as Record<string, unknown>)["model"]).toBe(
				"claude-sonnet-4-6",
			);
		}
	});

	it("does not apply the [1m] suffix to models without a selectable 1M option", async () => {
		for (const modelId of [
			"claude-opus-4-8",
			"claude-opus-4-7",
			"claude-haiku-4-5",
		]) {
			const resultMsg = makeSuccessResult();
			const mockQuery = createMockQuery([resultMsg]);
			queryFactorySpy = vi.fn(() => mockQuery);

			const instance = makeTestClaudeProviderInstance({
				queryFactory: queryFactorySpy,
			});

			await Effect.runPromise(
				instance.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: `session-${modelId}`,
						model: { providerId: "claude", modelId },
						contextWindow: "1m",
					}),
				),
			);

			const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
				string,
				unknown
			>;
			expect((callArgs["options"] as Record<string, unknown>)["model"]).toBe(
				modelId,
			);
		}
	});

	it("calls query.setModel when contextWindow changes mid-session", async () => {
		const result1 = makeSuccessResult({ session_id: "sdk-session-1" } as Record<
			string,
			unknown
		>);
		const result2 = makeSuccessResult({
			session_id: "sdk-session-1",
			total_cost_usd: 0.1,
		} as Record<string, unknown>);
		const result3 = makeSuccessResult({
			session_id: "sdk-session-1",
			total_cost_usd: 0.2,
		} as Record<string, unknown>);

		let resolveSecond: (() => void) | undefined;
		let resolveThird: (() => void) | undefined;
		const secondReady = new Promise<void>((r) => {
			resolveSecond = r;
		});
		const thirdReady = new Promise<void>((r) => {
			resolveThird = r;
		});
		const gen = (async function* () {
			yield result1;
			await secondReady;
			yield result2;
			await thirdReady;
			yield result3;
		})();

		const setModel = vi.fn(async () => {});
		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel,
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
			capabilitiesService: makeCapabilitiesService([
				{
					id: "claude-sonnet-4-6",
					name: "Sonnet 4.6",
					providerId: "claude",
					resolvedModel: "claude-sonnet-4-6",
				},
			]),
		});
		const sink = createMockEventSink();

		const turn1 = await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-context-switch",
					inputId: "turn-1",
					eventSink: sink,
					model: { providerId: "claude", modelId: "claude-sonnet-4-6" },
					contextWindow: "200k",
				}),
			),
		);
		expect(turn1.status).toBe("completed");
		expect(setModel).not.toHaveBeenCalled();
		expect(
			getClaudeRuntimeSessionForTest<ClaudeSessionContext>(
				instance,
				"session-context-switch",
			),
		).toMatchObject({
			currentModel: "claude-sonnet-4-6",
			currentApiModelId: "claude-sonnet-4-6",
			expectedApiModelId: "claude-sonnet-4-6",
		});

		const turn2Promise = Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-context-switch",
					inputId: "turn-2",
					eventSink: sink,
					model: { providerId: "claude", modelId: "claude-sonnet-4-6" },
					contextWindow: "1m",
				}),
			),
		);
		await waitForAssertion(() => {
			expect(setModel).toHaveBeenCalledWith("claude-sonnet-4-6[1m]");
			expect(
				getClaudeRuntimeSessionForTest<ClaudeSessionContext>(
					instance,
					"session-context-switch",
				),
			).toMatchObject({
				currentModel: "claude-sonnet-4-6",
				currentApiModelId: "claude-sonnet-4-6[1m]",
				expectedApiModelId: "claude-sonnet-4-6[1m]",
			});
		});
		resolveSecond?.();
		const turn2 = await turn2Promise;
		expect(turn2.status).toBe("completed");

		const turn3Promise = Effect.runPromise(
			instance.sendTurnEffect(
				makeRawBaseSendTurnInput({
					sessionId: "session-context-switch",
					inputId: "turn-3",
					eventSink: sink,
					contextWindow: "200k",
				}),
			),
		);
		resolveThird?.();
		const turn3 = await turn3Promise;
		expect(turn3.status).toBe("completed");

		expect(setModel).toHaveBeenNthCalledWith(1, "claude-sonnet-4-6[1m]");
		expect(setModel).toHaveBeenNthCalledWith(2, "claude-sonnet-4-6");
		expect(
			getClaudeRuntimeSessionForTest<ClaudeSessionContext>(
				instance,
				"session-context-switch",
			),
		).toMatchObject({
			currentModel: "claude-sonnet-4-6",
			currentApiModelId: "claude-sonnet-4-6",
			expectedApiModelId: "claude-sonnet-4-6",
		});
	});

	it("stream consumer translates all messages through event sink", async () => {
		const systemMsg = {
			type: "system" as const,
			subtype: "init" as const,
			uuid: "00000000-0000-0000-0000-000000000101",
			model: "claude-sonnet-4",
			apiKeySource: "none",
			claude_code_version: "1.0.0",
			cwd: workspace,
			tools: [],
			mcp_servers: [],
			permissionMode: "default",
			slash_commands: [],
			output_style: "default",
			skills: [],
			plugins: [],
			session_id: "sdk-session-1",
		} as unknown as SDKMessage;

		const assistantMsg = {
			type: "assistant" as const,
			uuid: "asst-uuid-1",
			message: { role: "assistant", content: [] },
			parent_tool_use_id: null,
			session_id: "sdk-session-1",
		} as unknown as SDKMessage;

		const resultMsg = makeSuccessResult();

		const mockQuery = createMockQuery([systemMsg, assistantMsg, resultMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input = makeBaseSendTurnInput({
			sessionId: "session-translate",
			eventSink: sink,
		});

		await Effect.runPromise(instance.sendTurnEffect(input));

		// The sink should have received events for the translated messages.
		// System init -> session.status, result -> turn.completed
		expect(sink.push).toHaveBeenCalled();
		const pushCalls = (sink.push as ReturnType<typeof vi.fn>).mock
			.calls as Array<[CanonicalEvent]>;
		const eventTypes = pushCalls.map((call) => call[0].type);
		// At minimum: session.status from system/init, turn.completed from result
		expect(eventTypes).toContain("session.status");
		expect(eventTypes).toContain("turn.completed");
	});

	it("stream consumer handles errors and resolves with error status", async () => {
		// biome-ignore lint/correctness/useYield: intentionally throws before yielding
		const gen = (async function* () {
			throw new Error("SDK stream explosion");
		})();
		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input = makeBaseSendTurnInput({
			sessionId: "session-error",
			runId: "pre-intake-reservation",
			eventSink: sink,
		});

		const result = await Effect.runPromise(instance.sendTurnEffect(input));

		expect(result.status).toBe("error");
		// translateError should have fired a turn.error event
		const pushCalls = (sink.push as ReturnType<typeof vi.fn>).mock
			.calls as Array<[CanonicalEvent]>;
		const errorEvents = pushCalls.filter(
			(call) => call[0].type === "turn.error",
		);
		expect(errorEvents.length).toBeGreaterThanOrEqual(1);
		expect(errorEvents.map(([event]) => event)).toEqual([
			expect.objectContaining({ runId: input.runId }),
		]);
	});

	it("resolves with error status when event sink writes fail during stream translation", async () => {
		const streamMessage = {
			type: "stream_event",
			event: {
				type: "message_start",
				message: { id: "assistant-sink-failure" },
			},
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000210",
			session_id: "sdk-session-1",
		} as unknown as SDKMessage;
		const mockQuery = createMockQuery([streamMessage]);
		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		(sink.push as ReturnType<typeof vi.fn>).mockImplementation(() =>
			Effect.fail(new Error("sink write failed")),
		);
		const input = makeBaseSendTurnInput({
			sessionId: "session-sink-write-failure",
			eventSink: sink,
		});

		const result = await Effect.runPromise(
			instance.sendTurnEffect(input).pipe(
				Effect.timeoutOrElse({
					duration: "500 millis",
					orElse: () =>
						Effect.fail(
							(() =>
								new Error(
									"sendTurnEffect did not settle after sink failure",
								))(),
						),
				}),
			),
		);

		expect(result.status).toBe("error");
		expect(result.error?.message).toContain("sink write failed");
	});

	it("skips malformed SDK stream messages instead of killing the stream", async () => {
		// Captured live 2026-07-15: one unknown keepalive message failing
		// decode killed the whole long-lived stream consumer, so the send
		// died with "SDK stream ended without result". Vocabulary drift in a
		// single message must not take down the session; the failure is
		// logged (with truncated payload) and the message skipped.
		const hugeProviderPayload = "x".repeat(20_000);
		const malformedMessage = {
			type: "system",
			subtype: "init",
			session_id: "sdk-session-1",
			hugeProviderPayload,
		} as unknown as SDKMessage;
		const mockQuery = createMockQuery([malformedMessage, makeSuccessResult()]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const result = await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					sessionId: "session-malformed-provider-data",
					eventSink: sink,
				}),
			),
		);

		// The malformed message is skipped; the turn completes from the
		// messages that do decode.
		expect(result.status).toBe("completed");

		const pushCalls = (sink.push as ReturnType<typeof vi.fn>).mock
			.calls as Array<[CanonicalEvent]>;
		expect(pushCalls.map((call) => call[0].type)).not.toContain("turn.error");
	});

	it("rejects a malformed caller input id before calling query", async () => {
		queryFactorySpy = vi.fn(() => createMockQuery([makeSuccessResult()]));
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});
		const result = await Effect.runPromise(
			instance
				.sendTurnEffect(
					makeBaseSendTurnInput({
						sessionId: "session-invalid-user-message",
						inputId: 42 as unknown as string,
					}),
				)
				.pipe(Effect.result),
		);

		expect(result._tag).toBe("Failure");
		if (result._tag === "Failure") {
			expect(result.failure.message).toContain(
				"Claude SDK user message decode failed",
			);
		}
		expect(queryFactorySpy).not.toHaveBeenCalled();
	});

	it("SDK error result yields TurnResult with status error and error details", async () => {
		const errorResult = makeErrorResult();
		const mockQuery = createMockQuery([errorResult]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input = makeBaseSendTurnInput({
			sessionId: "session-error-result",
			eventSink: sink,
		});

		const result = await Effect.runPromise(instance.sendTurnEffect(input));

		expect(result.status).toBe("error");
		expect(result.error).toBeDefined();
		expect(result.error?.code).toBe("provider_error");
		expect(result.error?.message).toBe("Something went wrong");
		expect(result.cost).toBe(0.01);
		expect(result.tokens.input).toBe(50);
		expect(result.tokens.output).toBe(10);
		expect(result.durationMs).toBe(500);
	});

	// Test 7: Concurrent sendTurn() for same session is serialized

	it("concurrent sendTurn() for same session creates only one query()", async () => {
		// Use a delayed query so both sendTurn() calls overlap
		let resolveReady: (() => void) | undefined;
		const ready = new Promise<void>((r) => {
			resolveReady = r;
		});

		const result1 = makeSuccessResult({ user_message_uuid: "turn-1" });
		const result2 = makeSuccessResult({
			total_cost_usd: 0.07,
			user_message_uuid: "turn-2",
		} as Record<string, unknown>);

		const gen = (async function* () {
			yield result1;
			await ready;
			yield result2;
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input1 = makeBaseSendTurnInput({
			sessionId: "session-concurrent",
			inputId: "turn-1",
			prompt: "First",
			eventSink: sink,
		});
		const input2 = makeBaseSendTurnInput({
			sessionId: "session-concurrent",
			inputId: "turn-2",
			prompt: "Second",
			eventSink: sink,
		});

		// Fire both concurrently
		const p1 = Effect.runPromise(instance.sendTurnEffect(input1));
		const p2 = Effect.runPromise(instance.sendTurnEffect(input2));

		// First turn resolves immediately (result1 is yielded right away)
		const r1 = await p1;
		expect(r1.status).toBe("completed");

		// Unblock second result
		resolveReady?.();
		const r2 = await p2;
		expect(r2.status).toBe("completed");

		// Only one query() should have been created
		expect(queryFactorySpy).toHaveBeenCalledTimes(1);
	});

	it("does not leave concurrent callers blocked when session setup fails", async () => {
		let instance!: ClaudeProviderInstance;
		let secondPromise: Promise<unknown> | undefined;

		const input1 = makeBaseSendTurnInput({
			sessionId: "session-concurrent-setup-fail",
			inputId: "turn-1",
			prompt: "First",
		});
		const input2 = makeBaseSendTurnInput({
			sessionId: "session-concurrent-setup-fail",
			inputId: "turn-2",
			prompt: "Second",
		});

		queryFactorySpy = vi.fn(() => {
			secondPromise ??= Effect.runPromise(
				instance.sendTurnEffect(input2).pipe(Effect.result),
			);
			throw new Error("query setup failed");
		});
		instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const first = await Effect.runPromise(
			instance.sendTurnEffect(input1).pipe(Effect.result),
		);
		expect(first._tag).toBe("Failure");

		const second = await secondPromise;
		expect(second).toMatchObject({ _tag: "Failure" });
	});

	// Test 8: sendTurn() without persistence (eventSink only)

	it("sendTurn() works with eventSink as only required dep", async () => {
		const resultMsg = makeSuccessResult();
		const mockQuery = createMockQuery([resultMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input = makeBaseSendTurnInput({
			sessionId: "session-minimal",
			eventSink: sink,
		});

		const result = await Effect.runPromise(instance.sendTurnEffect(input));

		expect(result.status).toBe("completed");
		expect(result.providerStateUpdates).toBeDefined();
		expect(result.providerStateUpdates.length).toBeGreaterThan(0);
	});

	it("rejects when SDK stream ends without result message", async () => {
		// Query that yields a non-result message then closes
		const systemMsg = {
			type: "system" as const,
			subtype: "init" as const,
			uuid: "00000000-0000-0000-0000-000000000102",
			model: "claude-sonnet-4",
			apiKeySource: "none",
			claude_code_version: "1.0.0",
			cwd: workspace,
			tools: [],
			mcp_servers: [],
			permissionMode: "default",
			slash_commands: [],
			output_style: "default",
			skills: [],
			plugins: [],
			session_id: "sdk-session-1",
		} as unknown as SDKMessage;

		const mockQuery = createMockQuery([systemMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const input = makeBaseSendTurnInput({
			sessionId: "session-no-result",
		});

		await expect(
			Effect.runPromise(instance.sendTurnEffect(input)),
		).rejects.toThrow("SDK stream ended without result");
	});

	it("passes canUseTool callback to SDK query options", async () => {
		const resultMsg = makeSuccessResult();
		const mockQuery = createMockQuery([resultMsg]);
		queryFactorySpy = vi.fn(() => mockQuery);

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input = makeBaseSendTurnInput({
			sessionId: "session-canuse",
			eventSink: sink,
		});

		await Effect.runPromise(instance.sendTurnEffect(input));

		const callArgs = queryFactorySpy.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		const options = callArgs["options"] as Record<string, unknown>;
		expect(options["canUseTool"]).toBeDefined();
		expect(typeof options["canUseTool"]).toBe("function");
	});

	it("second turn resolves with correct TurnResult (not first turn's)", async () => {
		const result1 = makeSuccessResult({
			total_cost_usd: 0.05,
			usage: {
				input_tokens: 100,
				output_tokens: 50,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			},
		} as Record<string, unknown>);
		const result2 = makeSuccessResult({
			total_cost_usd: 0.12,
			usage: {
				input_tokens: 200,
				output_tokens: 80,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			},
		} as Record<string, unknown>);

		let resolveSecond: (() => void) | undefined;
		const secondReady = new Promise<void>((r) => {
			resolveSecond = r;
		});
		const gen = (async function* () {
			yield result1;
			await secondReady;
			yield result2;
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();

		// First turn
		const input1 = makeBaseSendTurnInput({
			sessionId: "session-multi-result",
			inputId: "turn-1",
			prompt: "First",
			eventSink: sink,
		});
		const r1 = await Effect.runPromise(instance.sendTurnEffect(input1));
		expect(r1.status).toBe("completed");
		expect(r1.cost).toBe(0.05);
		expect(r1.tokens.input).toBe(100);
		expect(r1.tokens.output).toBe(50);

		// Second turn
		const input2 = makeBaseSendTurnInput({
			sessionId: "session-multi-result",
			inputId: "turn-2",
			prompt: "Second",
			eventSink: sink,
		});
		const turn2Promise = Effect.runPromise(instance.sendTurnEffect(input2));
		resolveSecond?.();
		const r2 = await turn2Promise;

		expect(r2.status).toBe("completed");
		expect(r2.cost).toBe(0.12);
		expect(r2.tokens.input).toBe(200);
		expect(r2.tokens.output).toBe(80);
	});

	it("interruptTurn during second turn resolves second turn's deferred", async () => {
		const result1 = makeSuccessResult();

		// The SDK reports the interrupted terminal after acknowledging Stop.
		let resolveSecond: (() => void) | undefined;
		const secondReady = new Promise<void>((r) => {
			resolveSecond = r;
		});
		let markSecondRead = () => {};
		const secondRead = new Promise<void>((resolve) => {
			markSecondRead = resolve;
		});
		let promptIterator: AsyncIterator<SDKUserMessage> | undefined;

		const gen = (async function* () {
			const input = promptIterator;
			if (!input) throw new Error("Missing SDK prompt iterator");
			await input.next();
			yield result1;
			await input.next();
			markSecondRead();
			await secondReady;
			yield makeErrorResult({ errors: ["Interrupted"] });
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {
				// Simulate the SDK terminal after interrupt acknowledgement.
				resolveSecond?.();
			}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(
			({
				prompt,
			}: Parameters<
				NonNullable<ClaudeProviderInstanceDeps["queryFactory"]>
			>[0]) => {
				promptIterator = prompt[Symbol.asyncIterator]();
				return mockQuery;
			},
		);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();

		// First turn completes normally
		const input1 = makeBaseSendTurnInput({
			sessionId: "session-interrupt-2nd",
			inputId: "turn-1",
			prompt: "First",
			eventSink: sink,
		});
		const r1 = await Effect.runPromise(instance.sendTurnEffect(input1));
		expect(r1.status).toBe("completed");

		// Second turn - enqueue, then interrupt
		const input2 = makeBaseSendTurnInput({
			sessionId: "session-interrupt-2nd",
			inputId: "turn-2",
			prompt: "Second",
			eventSink: sink,
		});
		const turn2Promise = Effect.runPromise(instance.sendTurnEffect(input2));

		// Interrupt the second turn
		await secondRead;
		await Effect.runPromise(
			instance.interruptTurnEffect("session-interrupt-2nd"),
		);

		// The terminal result settles the second turn.
		const turn2Result = await turn2Promise;
		expect(turn2Result).toMatchObject({
			status: "interrupted",
			cost: 0.01,
			tokens: { input: 50, output: 10 },
			durationMs: 500,
		});
	});

	it("enqueueTurn updates eventSink on context (latest sink wins)", async () => {
		const result1 = makeSuccessResult();
		const result2 = makeSuccessResult({
			total_cost_usd: 0.08,
		} as Record<string, unknown>);

		let resolveSecond: (() => void) | undefined;
		const secondReady = new Promise<void>((r) => {
			resolveSecond = r;
		});

		const gen = (async function* () {
			yield result1;
			await secondReady;
			yield result2;
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sinkA = createMockEventSink();
		const sinkB = createMockEventSink();

		// First turn with sinkA
		const input1 = makeBaseSendTurnInput({
			sessionId: "session-sink-swap",
			inputId: "turn-1",
			prompt: "First",
			eventSink: sinkA,
		});
		await Effect.runPromise(instance.sendTurnEffect(input1));
		const sinkAPush = sinkA.push as ReturnType<typeof vi.fn>;
		const sinkBPush = sinkB.push as ReturnType<typeof vi.fn>;
		const sinkACallCountAfterFirstTurn = sinkAPush.mock.calls.length;

		// Second turn with sinkB
		const input2 = makeBaseSendTurnInput({
			sessionId: "session-sink-swap",
			inputId: "turn-2",
			prompt: "Second",
			eventSink: sinkB,
		});
		const turn2Promise = Effect.runPromise(instance.sendTurnEffect(input2));
		resolveSecond?.();
		await turn2Promise;

		// sinkA should have received events during the first turn.
		expect(sinkAPush).toHaveBeenCalled();
		expect(sinkAPush).toHaveBeenCalledTimes(sinkACallCountAfterFirstTurn);
		expect(
			sinkBPush.mock.calls.some(([event]) => {
				return (event as CanonicalEvent).type === "turn.completed";
			}),
		).toBe(true);

		// The second turn reused the same SDK query, so enqueueTurn updated the
		// context instead of constructing a new translator.
		expect(queryFactorySpy).toHaveBeenCalledTimes(1);
	});

	it("concurrent sendTurn for different sessions creates separate queries", async () => {
		const result1 = makeSuccessResult({ session_id: "sdk-a" } as Record<
			string,
			unknown
		>);
		const result2 = makeSuccessResult({ session_id: "sdk-b" } as Record<
			string,
			unknown
		>);

		const mockQueryA = createMockQuery([result1]);
		const mockQueryB = createMockQuery([result2]);

		let callCount = 0;
		queryFactorySpy = vi.fn(() => {
			callCount++;
			return callCount === 1 ? mockQueryA : mockQueryB;
		});

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sinkA = createMockEventSink();
		const sinkB = createMockEventSink();

		const inputA = makeBaseSendTurnInput({
			sessionId: "session-alpha",
			inputId: "turn-a",
			prompt: "Hello from A",
			eventSink: sinkA,
		});
		const inputB = makeBaseSendTurnInput({
			sessionId: "session-beta",
			inputId: "turn-b",
			prompt: "Hello from B",
			eventSink: sinkB,
		});

		// Fire both concurrently for different sessions
		const [rA, rB] = await Promise.all([
			Effect.runPromise(instance.sendTurnEffect(inputA)),
			Effect.runPromise(instance.sendTurnEffect(inputB)),
		]);

		expect(rA.status).toBe("completed");
		expect(rB.status).toBe("completed");

		// queryFactory called twice — one per session
		expect(queryFactorySpy).toHaveBeenCalledTimes(2);
	});

	it("translateError throwing does not prevent resolveErrorTurn", async () => {
		// biome-ignore lint/correctness/useYield: intentionally throws before yielding
		const gen = (async function* () {
			throw new Error("SDK kaboom");
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		// Create a sink whose push throws on turn.error, simulating a broken
		// translateError path (since translateError calls sink.push).
		const sink = createMockEventSink();
		(sink.push as ReturnType<typeof vi.fn>).mockImplementation(() =>
			Effect.fail(new Error("sink is broken")),
		);

		const input = makeBaseSendTurnInput({
			sessionId: "session-translate-err-throws",
			eventSink: sink,
		});

		// Despite translateError's internal push failing, the turn should still
		// resolve with error status via resolveErrorTurn.
		const result = await Effect.runPromise(instance.sendTurnEffect(input));
		expect(result.status).toBe("error");
		expect(result.error).toBeDefined();
		expect(result.error?.message).toBe("SDK kaboom");
	});

	it("stream consumer handles partial message before error", async () => {
		// Yield a text_delta stream event, then throw
		const textDeltaMsg = {
			type: "stream_event" as const,
			event: {
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			},
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000103",
			session_id: "sdk-session-1",
		} as unknown as SDKMessage;

		const textDeltaContent = {
			type: "stream_event" as const,
			event: {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Hello partial" },
			},
			parent_tool_use_id: null,
			uuid: "00000000-0000-0000-0000-000000000104",
			session_id: "sdk-session-1",
		} as unknown as SDKMessage;

		const gen = (async function* () {
			yield textDeltaMsg;
			yield textDeltaContent;
			throw new Error("stream died mid-message");
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input = makeBaseSendTurnInput({
			sessionId: "session-partial-then-error",
			eventSink: sink,
		});

		const result = await Effect.runPromise(instance.sendTurnEffect(input));

		// Turn should resolve with error status
		expect(result.status).toBe("error");
		expect(result.error).toBeDefined();
		expect(result.error?.message).toBe("stream died mid-message");

		// The sink should have received the text delta events BEFORE the error
		const pushCalls = (sink.push as ReturnType<typeof vi.fn>).mock
			.calls as Array<[CanonicalEvent]>;
		const eventTypes = pushCalls.map((call) => call[0].type);

		// Text blocks no longer emit tool.started — content streams via delta directly.
		// Should have text.delta from the partial message content.
		expect(eventTypes).toContain("text.delta");
		// And also the error event
		expect(eventTypes).toContain("turn.error");
	});

	it("sendTurn evicts stopped session and uses the server-resolved resume cursor", async () => {
		const result1 = makeSuccessResult();
		const result2 = makeSuccessResult({ total_cost_usd: 0.09 } as Record<
			string,
			unknown
		>);

		const queryA = createMockQuery([result1]);
		const queryB = createMockQuery([result2]);

		let callCount = 0;
		queryFactorySpy = vi.fn(() => {
			callCount++;
			return callCount === 1 ? queryA : queryB;
		});

		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();

		// First turn creates session
		const input1 = makeBaseSendTurnInput({
			sessionId: "session-evict",
			inputId: "turn-1",
			prompt: "First",
			eventSink: sink,
		});
		const r1 = await Effect.runPromise(instance.sendTurnEffect(input1));
		expect(r1.status).toBe("completed");

		// Manually mark the session as stopped (simulating interruptTurn, etc.)
		const ctx = getClaudeRuntimeSessionForTest<
			ClaudeSessionContext & {
				stopped: boolean;
				resumeSessionId: string | undefined;
			}
		>(instance, "session-evict");
		expect(ctx).toBeDefined();
		(ctx as { resumeSessionId: string }).resumeSessionId =
			"sdk-resume-after-stop";
		(ctx as { stopped: boolean }).stopped = true;

		// Second turn after a stop should evict + create a new query
		const input2 = makeBaseSendTurnInput({
			sessionId: "session-evict",
			inputId: "turn-2",
			prompt: "Second",
			resumeSessionId: "server-resolved-resume",
			eventSink: sink,
		});
		const r2 = await Effect.runPromise(instance.sendTurnEffect(input2));

		expect(r2.status).toBe("completed");
		expect(r2.cost).toBe(0.09);
		// Two queries: one for the initial session, one for the re-creation
		expect(queryFactorySpy).toHaveBeenCalledTimes(2);
		expect(
			(queryFactorySpy.mock.calls[1]?.[0]?.options as Record<string, unknown>)[
				"resume"
			],
		).toBe("server-resolved-resume");
	});

	it("keeps resumeSessionId when an unrelated error mentions an expired session", async () => {
		// biome-ignore lint/correctness/useYield: intentionally throws before yielding
		const gen = (async function* () {
			throw new Error("Invalid session: session has expired or been deleted");
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input = makeBaseSendTurnInput({
			sessionId: "session-stale-resume",
			eventSink: sink,
			resumeSessionId: "stale-sdk-session-xyz",
			nativeThread: {
				resumeSessionId: "stale-sdk-session-xyz",
				projectId: "test-project",
				firstSequence: 3,
				deliveredThrough: 8,
			},
		});

		const result = await Effect.runPromise(instance.sendTurnEffect(input));

		expect(result.status).toBe("error");

		// Generic session errors are not the CLI's stale-resume diagnostic.
		const ctx = getClaudeRuntimeSessionForTest<
			ClaudeSessionContext & { resumeSessionId: string | undefined }
		>(instance, "session-stale-resume");
		expect(ctx).toBeDefined();
		expect(ctx?.resumeSessionId).toBe("stale-sdk-session-xyz");
	});

	it.each([
		"Session not found",
		"Claude Code process exited with code 1\nStderr output:\nTool session not found",
		"stderr: No conversation found with session ID: dead-sdk-session-abc",
	])("keeps resumeSessionId for unrelated stderr: %s", async (message) => {
		// biome-ignore lint/correctness/useYield: intentionally throws before yielding
		const gen = (async function* () {
			throw new Error(message);
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input = makeBaseSendTurnInput({
			sessionId: "session-not-found-resume",
			eventSink: sink,
			resumeSessionId: "dead-sdk-session-abc",
			nativeThread: {
				resumeSessionId: "dead-sdk-session-abc",
				projectId: "test-project",
				firstSequence: 3,
				deliveredThrough: 8,
			},
		});

		const result = await Effect.runPromise(instance.sendTurnEffect(input));

		expect(result.status).toBe("error");

		const ctx = getClaudeRuntimeSessionForTest<
			ClaudeSessionContext & { resumeSessionId: string | undefined }
		>(instance, "session-not-found-resume");
		expect(ctx).toBeDefined();
		expect(ctx?.resumeSessionId).toBe("dead-sdk-session-abc");
	});

	// Both SDK result errors and iterator failures must distinguish startup from
	// a query that has already emitted init. Only startup rejection may retry.
	it.each([
		[false, false],
		[false, true],
		[true, false],
		[true, true],
	])("classifies stale resume only before init, initialized=%s result=%s", async (initialized, asResult) => {
		const message = "No conversation found with session ID: stale-sdk-session";
		const gen = (async function* (): AsyncGenerator<SDKMessage> {
			if (initialized)
				yield {
					type: "system",
					subtype: "init",
					session_id: "stale-sdk-session",
					uuid: "00000000-0000-0000-0000-000000000001",
					cwd: workspace,
					apiKeySource: "none",
					claude_code_version: "test",
					tools: [],
					mcp_servers: [],
					model: "claude-sonnet-4-5",
					permissionMode: "default",
					slash_commands: [],
					output_style: "default",
					skills: [],
					plugins: [],
				};
			if (asResult) yield makeErrorResult({ errors: [message] });
			else throw new Error(message);
		})();
		const instance = makeTestClaudeProviderInstance({
			queryFactory: () => createQueryFromGenerator(gen),
		});
		const sink = createMockEventSink();
		const result = await Effect.runPromise(
			instance.sendTurnEffect(
				makeBaseSendTurnInput({
					resumeSessionId: "stale-sdk-session",
					handoff: {
						included: 1,
						omitted: 0,
						firstMessageIncluded: false,
						tokens: 10,
					},
					eventSink: sink,
				}),
			),
		);
		expect(result.status).toBe("error");
		if (initialized) {
			expect(result).not.toHaveProperty("nativeResumeRejected");
			expect(sink.push).toHaveBeenCalledWith(
				expect.objectContaining({ type: "turn.error" }),
			);
		} else {
			expect(result).toHaveProperty("nativeResumeRejected", true);
			expect(sink.push).not.toHaveBeenCalledWith(
				expect.objectContaining({ type: "turn.error" }),
			);
		}
	});

	it("keeps permission and question replies bound during a native-resume fallback", async () => {
		const permissions: unknown[] = [];
		const queryFactory = ({
			options,
		}: Parameters<
			NonNullable<ClaudeProviderInstanceDeps["queryFactory"]>
		>[0]) =>
			createQueryFromGenerator(
				(async function* (): AsyncGenerator<SDKMessage> {
					if (options?.resume)
						throw new Error(
							`No conversation found with session ID: ${options.resume}`,
						);
					if (!options?.canUseTool) throw new Error("Missing canUseTool");
					const signal = new AbortController().signal;
					permissions.push(
						await options.canUseTool(
							"Bash",
							{ command: "pwd" },
							{
								signal,
								toolUseID: "fallback-tool",
								requestId: "fallback-permission",
							},
						),
					);
					permissions.push(
						await options.canUseTool(
							"AskUserQuestion",
							{
								questions: [
									{
										question: "Continue?",
										header: "Next",
										options: [{ label: "Yes", description: "Continue" }],
									},
								],
							},
							{
								signal,
								toolUseID: "fallback-question",
								requestId: "fallback-question",
							},
						),
					);
					yield makeSuccessResult();
				})(),
			);
		const instance = makeTestClaudeProviderInstance({
			queryFactory,
		});
		const sink = createMockEventSink();
		sink.requestQuestion = vi.fn(() => Effect.succeed({ "0": "Yes" }));
		const input = makeBaseSendTurnInput({
			inputId: "resume-command",
			commandAttempt: 1,
			eventSink: sink,
		});
		const rejected = await Effect.runPromise(
			instance.sendTurnEffect({
				...input,
				resumeSessionId: "stale-sdk-session",
				handoff: {
					included: 1,
					omitted: 0,
					firstMessageIncluded: false,
					tokens: 10,
				},
			}),
		);
		expect(rejected.status).toBe("error");
		const fallbackPromise = Effect.runPromise(
			instance.sendTurnEffect({
				...input,
				startFreshNativeSession: true,
				nativeResumeFallback: true,
			}),
		);
		await waitForAssertion(() =>
			expect(sink.requestPermission).toHaveBeenCalledOnce(),
		);
		await Effect.runPromise(
			instance.resolvePermissionEffect(
				input.sessionId,
				"fallback-permission",
				"once",
			),
		);
		await waitForAssertion(() =>
			expect(sink.requestQuestion).toHaveBeenCalledOnce(),
		);
		await Effect.runPromise(
			instance.resolveQuestionEffect(input.sessionId, "fallback-question", {
				"0": "Yes",
			}),
		);
		const fallback = await fallbackPromise;
		expect(fallback.status).toBe("completed");
		expect(sink.requestPermission).toHaveBeenCalledOnce();
		expect(sink.requestQuestion).toHaveBeenCalledOnce();
		expect(permissions).toEqual([
			{ behavior: "allow", updatedInput: { command: "pwd" } },
			{
				behavior: "allow",
				updatedInput: {
					questions: expect.any(Array),
					answers: { "Continue?": "Yes" },
				},
			},
		]);
	}, 5000);

	it("does NOT clear resumeSessionId for unrelated errors", async () => {
		// biome-ignore lint/correctness/useYield: intentionally throws before yielding
		const gen = (async function* () {
			throw new Error("Network timeout");
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input = makeBaseSendTurnInput({
			sessionId: "session-unrelated-err",
			eventSink: sink,
			resumeSessionId: "valid-sdk-session-123",
			nativeThread: {
				resumeSessionId: "valid-sdk-session-123",
				projectId: "test-project",
				firstSequence: 3,
				deliveredThrough: 8,
			},
		});

		const result = await Effect.runPromise(instance.sendTurnEffect(input));

		expect(result.status).toBe("error");

		// The resume cursor should still be set — this error is not a stale session
		const ctx = getClaudeRuntimeSessionForTest<
			ClaudeSessionContext & { resumeSessionId: string | undefined }
		>(instance, "session-unrelated-err");
		expect(ctx).toBeDefined();
		expect(ctx?.resumeSessionId).toBe("valid-sdk-session-123");
	});

	it("does NOT clear resumeSessionId when it was not set", async () => {
		// biome-ignore lint/correctness/useYield: intentionally throws before yielding
		const gen = (async function* () {
			throw new Error("Invalid session: something");
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		// No native thread has been saved.
		const input = makeBaseSendTurnInput({
			sessionId: "session-no-cursor",
			eventSink: sink,
		});

		const result = await Effect.runPromise(instance.sendTurnEffect(input));

		expect(result.status).toBe("error");

		// ctx.resumeSessionId was never set, so it should still be undefined
		const ctx = getClaudeRuntimeSessionForTest<
			ClaudeSessionContext & { resumeSessionId: string | undefined }
		>(instance, "session-no-cursor");
		expect(ctx).toBeDefined();
		expect(ctx?.resumeSessionId).toBeUndefined();
	});

	it("SDK throws after first result but before second turn enqueues", async () => {
		const result1 = makeSuccessResult();

		const gen = (async function* () {
			// First turn completes normally
			yield result1;
			// Then the SDK throws before the second message is consumed
			throw new Error("SDK crashed between turns");
		})();

		const mockQuery = Object.assign(gen, {
			interrupt: vi.fn(async () => {}),
			close: vi.fn(),
			setModel: vi.fn(async () => {}),
			setPermissionMode: vi.fn(async () => {}),
			streamInput: vi.fn(async () => {}),
			setMaxThinkingTokens: vi.fn(async () => {}),
			applyFlagSettings: vi.fn(async () => {}),
			initializationResult: vi.fn(async () => ({})),
			supportedCommands: vi.fn(async () => []),
			supportedModels: vi.fn(async () => []),
			supportedAgents: vi.fn(async () => []),
			mcpServerStatus: vi.fn(async () => []),
			getContextUsage: vi.fn(async () => ({})),
			reloadPlugins: vi.fn(async () => ({})),
			accountInfo: vi.fn(async () => ({})),
			rewindFiles: vi.fn(async () => ({ canRewind: false })),
			seedReadState: vi.fn(async () => {}),
			reconnectMcpServer: vi.fn(async () => {}),
			toggleMcpServer: vi.fn(async () => {}),
			setMcpServers: vi.fn(async () => ({})),
			stopTask: vi.fn(async () => {}),
			next: gen.next.bind(gen),
			return: gen.return.bind(gen),
			throw: gen.throw.bind(gen),
			[Symbol.asyncIterator]: () => gen,
		}) as unknown as Query;

		queryFactorySpy = vi.fn(() => mockQuery);
		const instance = makeTestClaudeProviderInstance({
			queryFactory: queryFactorySpy,
		});

		const sink = createMockEventSink();
		const input1 = makeBaseSendTurnInput({
			sessionId: "session-crash-between",
			inputId: "turn-1",
			prompt: "First",
			eventSink: sink,
		});

		// First turn should resolve successfully (result1 is yielded)
		const r1 = await Effect.runPromise(instance.sendTurnEffect(input1));
		expect(r1.status).toBe("completed");
		expect(r1.cost).toBe(0.05);

		// Now enqueue a second turn. The generator already threw, so the stream
		// consumer's catch path should handle it. The second turn's deferred
		// will be resolved with error status by resolveErrorTurn, OR the stream
		// may have already finished (error caught before enqueue). In that case,
		// the session may no longer be "live" and a new query could be created.
		// Either way, the provider instance should not hang or throw unhandled.
		const input2 = makeBaseSendTurnInput({
			sessionId: "session-crash-between",
			inputId: "turn-2",
			prompt: "Second",
			eventSink: sink,
		});

		// The second turn might resolve with error (if the stream consumer's
		// error path picks it up) or might reject (if the session was already
		// cleaned up). We just ensure it doesn't hang.
		try {
			const r2 = await Effect.runPromise(instance.sendTurnEffect(input2));
			// If it resolves, it should indicate an error status
			expect(["error", "completed"]).toContain(r2.status);
		} catch (err) {
			// If it rejects, that's also acceptable — the SDK crashed
			expect(err).toBeInstanceOf(Error);
		}
	});
});
