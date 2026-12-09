import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../../../../src/lib/logger.js";
import {
	type ProbeDeps,
	probeClaudeCapabilitiesEffect,
} from "../../../../src/lib/provider/claude/claude-capabilities-probe.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import { claudeSdk as fakeSdk } from "../../../helpers/fake-claude-process-sdk.js";
import { claudeSdk as replaySdk } from "../../../helpers/replay-claude-process-sdk.js";

const probeClaudeCapabilities = (deps: ProbeDeps) =>
	Effect.runPromise(probeClaudeCapabilitiesEffect(deps));

describe.each([
	["process", fakeSdk],
	["replay", replaySdk],
] as const)("%s SDK capability query", (_name, sdk) => {
	it("initializes and ends without consuming a user turn", async () => {
		const directory = mkdtempSync(join(tmpdir(), "claude-zero-turn-"));
		const proof = join(directory, "proof.ndjson");
		writeFileSync(proof, "");
		const failGate = join(directory, "fail-next-initialization");
		const holdGate = join(directory, "hold-next-initialization");
		writeFileSync(failGate, "fail once");
		writeFileSync(holdGate, "hold once");
		const next = vi.fn(() => {
			throw new Error("A zero-turn capability query consumed a user turn");
		});
		vi.stubEnv("CONDUIT_TEST_PROCESS_PROOF", proof);
		vi.stubEnv("CONDUIT_TEST_QUERY_INITIALIZATION_FAILURES", "1000000");
		vi.stubEnv(
			"CONDUIT_TEST_CLAUDE_OPTIONS_FILE",
			join(directory, "options.ndjson"),
		);
		try {
			const query = sdk.query({
				configDir: configuredClaudeConfigDir(directory),
				prompt: { [Symbol.asyncIterator]: () => ({ next }) },
				options: { maxTurns: 0, cwd: directory, settingSources: [] },
			});
			expect(await query.initializationResult()).toMatchObject({
				models: [],
				commands: [],
				agents: [],
				account: { subscriptionType: "max" },
			});
			expect(await query.next()).toMatchObject({
				done: false,
				value: { type: "system", subtype: "init", skills: [] },
			});
			expect(await query.next()).toMatchObject({ done: true });
			query.close();
			expect(next).not.toHaveBeenCalled();
			expect(existsSync(failGate)).toBe(true);
			expect(existsSync(holdGate)).toBe(true);
			expect(readFileSync(proof, "utf8")).toBe("");
		} finally {
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

describe("probeClaudeCapabilities", () => {
	const workspaceRoot = "/tmp/claude-workspace";
	const configDir = configuredClaudeConfigDir("/tmp/claude-account");

	function makeFakeQuery(opts: {
		initResult?: {
			models?: Array<{
				value: string;
				displayName: string;
				resolvedModel?: string;
				supportedEffortLevels?: string[];
			}>;
			account?: { subscriptionType?: string };
			commands?: Array<{
				name: string;
				description?: string;
				argumentHint?: string;
				builtin?: boolean;
			}>;
			agents?: Array<{
				name: string;
				description?: string;
				model?: string;
			}>;
		};
		throwOnInit?: Error;
		/** The stream's system init skills, or an error the stream throws. */
		initSkills?: readonly string[] | Error;
	}) {
		return vi.fn().mockReturnValue({
			initializationResult: vi.fn().mockImplementation(async () => {
				if (opts.throwOnInit) throw opts.throwOnInit;
				return opts.initResult ?? { models: [] };
			}),
			async *[Symbol.asyncIterator]() {
				if (opts.initSkills instanceof Error) throw opts.initSkills;
				yield {
					type: "system",
					subtype: "init",
					skills: opts.initSkills ?? [],
				};
			},
		});
	}

	it("returns models mapped to conduit ModelInfo on success", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{ value: "claude-opus-4-7", displayName: "Claude Opus 4.7" },
					{ value: "claude-sonnet-4-7", displayName: "Claude Sonnet 4.7" },
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(
			queryFactory.mock.calls[0]?.[0]?.options?.enableFileCheckpointing,
		).toBe(false);
		expect(result.models).toHaveLength(2);
		expect(result.models[0]).toMatchObject({
			id: "claude-opus-4-7",
			name: "Claude Opus 4.7",
			providerId: "claude",
		});
		expect(result.models[0]?.limit).toEqual({
			context: 1_000_000,
			output: 32_000,
		});
		expect(result.models[1]?.limit).toEqual({
			context: 200_000,
			output: 64_000,
		});
	});

	it("preserves resolvedModel when present and preserves its absence", async () => {
		const logger = createTestLogger();
		logger.warn = vi.fn();
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{
						value: "sonnet",
						displayName: "Sonnet",
						resolvedModel: "claude-sonnet-5",
					},
					{ value: "legacy", displayName: "Legacy" },
				],
				commands: [],
				agents: [],
				account: {},
			},
		});

		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
			logger,
		});

		expect(result.models[0]?.resolvedModel).toBe("claude-sonnet-5");
		expect(result.models[1]).not.toHaveProperty("resolvedModel");
		// This fixture's "legacy" id legitimately has no context-window row, so
		// scope the assertion to the drift this test is about.
		expect(logger.warn).not.toHaveBeenCalledWith(
			expect.stringContaining("subset decode"),
		);
	});

	it("maps SDK supportedEffortLevels into ModelInfo.variants", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{
						value: "claude-opus-4-7",
						displayName: "Claude Opus 4.7",
						supportedEffortLevels: ["low", "medium", "high", "max"],
					},
					{
						value: "claude-haiku-4-7",
						displayName: "Claude Haiku 4.7",
						supportedEffortLevels: [],
					},
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.variants).toEqual({
			low: {},
			medium: {},
			high: {},
			max: {},
		});
		expect(result.models[1]?.variants).toBeUndefined();
	});

	it("omits variants when SDK omits supportedEffortLevels", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "claude-opus-4-7", displayName: "Opus 4.7" }],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.variants).toBeUndefined();
	});

	it("captures subscriptionType from init.account", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "claude-sonnet-4-7", displayName: "Sonnet 4.7" }],
				account: { subscriptionType: "Max" },
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.subscriptionType).toBe("Max");
	});

	it("captures slash commands from init", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [],
				commands: [
					{
						name: "init",
						description: "Init Claude",
						argumentHint: "[path]",
					},
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.commands).toEqual([
			{
				name: "init",
				description: "Init Claude",
				args: "[path]",
				source: "sdk",
			},
		]);
	});

	it("distinguishes plugin skills from plugin commands and preserves builtins", async () => {
		const result = await probeClaudeCapabilities({
			workspaceRoot,
			configDir,
			queryFactory: makeFakeQuery({
				initResult: {
					models: [],
					commands: [
						{
							name: "my-plugin:my-skill",
							description: "Plugin skill",
							argumentHint: "[path]",
						},
						{ name: "my-plugin:my-command" },
						{ name: "compact", builtin: true },
					],
				},
				initSkills: ["my-plugin:my-skill", "compact"],
			}),
		});
		expect(result.commands).toEqual([
			{
				name: "my-plugin:my-skill",
				description: "Plugin skill",
				args: "[path]",
				source: "plugin-skill",
			},
			{ name: "my-plugin:my-command", source: "sdk" },
			{ name: "compact", source: "builtin" },
		]);
	});

	it("warns and keeps existing command sources when the init stream throws", async () => {
		const logger = createTestLogger();
		logger.warn = vi.fn();
		const result = await probeClaudeCapabilities({
			workspaceRoot,
			configDir,
			logger,
			queryFactory: makeFakeQuery({
				initResult: {
					models: [],
					commands: [
						{ name: "my-plugin:my-skill" },
						{ name: "my-plugin:my-command" },
					],
				},
				initSkills: new Error("stream closed early"),
			}),
		});
		expect(result.commands).toEqual([
			{ name: "my-plugin:my-skill", source: "sdk" },
			{ name: "my-plugin:my-command", source: "sdk" },
		]);
		expect(logger.warn).toHaveBeenCalledWith(
			expect.stringContaining("stream closed early"),
		);
	});

	it("keeps the init skills when closing the stream throws", async () => {
		const logger = createTestLogger();
		logger.warn = vi.fn();
		const result = await probeClaudeCapabilities({
			workspaceRoot,
			configDir,
			logger,
			queryFactory: () => ({
				initializationResult: async () => ({
					models: [],
					commands: [{ name: "my-plugin:my-skill" }],
				}),
				async *[Symbol.asyncIterator]() {
					try {
						yield {
							type: "system",
							subtype: "init",
							skills: ["my-plugin:my-skill"],
						};
					} finally {
						// biome-ignore lint/correctness/noUnsafeFinally: models an SDK stream whose close rejects
						throw new Error("close failed");
					}
				},
			}),
		});
		expect(result.commands).toEqual([
			{ name: "my-plugin:my-skill", source: "plugin-skill" },
		]);
		expect(logger.warn).toHaveBeenCalledWith(
			expect.stringContaining("close failed"),
		);
	});

	it("captures agents from init", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [],
				agents: [
					{ name: "code-reviewer", description: "Reviews code", model: "opus" },
					{ name: "test-runner", description: "Runs tests" },
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.agents).toEqual([
			{
				id: "code-reviewer",
				name: "code-reviewer",
				description: "Reviews code",
				model: "opus",
			},
			{ id: "test-runner", name: "test-runner", description: "Runs tests" },
		]);
	});

	it("returns empty commands and agents when init omits them", async () => {
		const queryFactory = makeFakeQuery({ initResult: { models: [] } });
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.commands).toEqual([]);
		expect(result.agents).toEqual([]);
	});

	it("leaves subscriptionType undefined when account is absent", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "claude-sonnet-4-7", displayName: "Sonnet 4.7" }],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.subscriptionType).toBeUndefined();
	});

	it("mirrors the built-in Claude context-window options per model slug", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{ value: "claude-fable-5-1", displayName: "Fable 5.1" },
					{ value: "claude-fable-5", displayName: "Fable 5" },
					{ value: "claude-opus-5", displayName: "Opus 5" },
					{ value: "claude-opus-4-8", displayName: "Opus 4.8" },
					{ value: "claude-opus-4-7", displayName: "Opus 4.7" },
					{ value: "claude-opus-4-6", displayName: "Opus 4.6" },
					{ value: "claude-opus-4-5", displayName: "Opus 4.5" },
					{ value: "claude-sonnet-5", displayName: "Sonnet 5" },
					{ value: "claude-sonnet-4-6", displayName: "Sonnet 4.6" },
					{ value: "claude-haiku-4-5", displayName: "Haiku 4.5" },
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		const optionsFor = (modelId: string) =>
			result.models.find((model) => model.id === modelId)?.contextWindowOptions;
		const default1mOptions = [
			{ value: "200k", label: "200k" },
			{ value: "1m", label: "1M", isDefault: true },
		];
		const default200kOptions = [
			{ value: "200k", label: "200k", isDefault: true },
			{ value: "1m", label: "1M" },
		];

		const fable1mOnly = [{ value: "1m", label: "1M", isDefault: true }];
		expect(optionsFor("claude-fable-5-1")).toEqual(fable1mOnly);
		expect(optionsFor("claude-fable-5")).toEqual(fable1mOnly);
		expect(optionsFor("claude-opus-5")).toEqual(default1mOptions);
		expect(optionsFor("claude-opus-4-6")).toEqual(default1mOptions);
		expect(optionsFor("claude-sonnet-5")).toEqual(default200kOptions);
		expect(optionsFor("claude-sonnet-4-6")).toEqual(default200kOptions);
		expect(optionsFor("claude-opus-4-8")).toBeUndefined();
		expect(optionsFor("claude-opus-4-7")).toBeUndefined();
		expect(optionsFor("claude-opus-4-5")).toBeUndefined();
		expect(optionsFor("claude-haiku-4-5")).toBeUndefined();
	});

	it("maps a suffixed catalog value to its context-window options without changing its id", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "opus[1m]", displayName: "Opus (1M context)" }],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]).toMatchObject({
			id: "opus[1m]",
			contextWindowOptions: [
				{ value: "200k", label: "200k" },
				{ value: "1m", label: "1M", isDefault: true },
			],
		});
	});

	it("drops the context-window qualifier from the name when a selector owns it", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{ value: "opus[1m]", displayName: "Opus (1M context)" },
					{ value: "sonnet", displayName: "Sonnet (200k context)" },
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		// The rail must not claim a window the selector beside it contradicts.
		expect(result.models[0]?.name).toBe("Opus");
		expect(result.models[1]?.name).toBe("Sonnet");
	});

	it("keeps a name's qualifier when no selector renders for that model", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{ value: "haiku", displayName: "Haiku (200k context)" },
					{ value: "default", displayName: "Default (recommended)" },
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		// Without a control owning the fact, the parenthetical is the user's
		// only signal — stripping it would delete information, not de-duplicate.
		expect(result.models[0]?.name).toBe("Haiku (200k context)");
		expect(result.models[1]?.name).toBe("Default (recommended)");
	});

	it("never renders an empty name if the qualifier is the whole label", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "opus[1m]", displayName: "(1M context)" }],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.name).toBe("(1M context)");
	});

	it("reads the context limit off the model the SDK actually resolved", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{
						value: "opus[1m]",
						displayName: "Opus (1M context)",
						resolvedModel: "claude-opus-5[1m]",
					},
					{
						// The CLI drops the suffix from a Fable id, which runs 1M
						// either way.
						value: "claude-fable-5-1[1m]",
						displayName: "Fable",
						resolvedModel: "claude-fable-5-1",
					},
					{
						value: "claude-sonnet-4-6",
						displayName: "Sonnet 4.6",
						resolvedModel: "claude-sonnet-4-6",
					},
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.limit?.context).toBe(1_000_000);
		expect(result.models[1]?.limit?.context).toBe(1_000_000);
		expect(result.models[2]?.limit?.context).toBe(200_000);
	});

	// Claude Code 2.1.325 runs these at 1M without [1m] (getContextUsage
	// reports rawMaxTokens 1000000); the older ones run 200K.
	it.each([
		["opus", "claude-opus-5-5", 1_000_000],
		["opus", undefined, 1_000_000],
		["claude-opus-4-7", undefined, 1_000_000],
		["claude-opus-4-6", undefined, 200_000],
		["sonnet", "claude-sonnet-5-5", 1_000_000],
		["claude-sonnet-5-20260101", undefined, 1_000_000],
		["claude-sonnet-4-6", undefined, 200_000],
		["haiku", "claude-haiku-5-5", 1_000_000],
		["haiku", "claude-haiku-4-5-20251001", 200_000],
	] as const)("reads %s (resolved %s) as natively %i", async (value, resolvedModel, context) => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{
						value,
						displayName: value,
						...(resolvedModel ? { resolvedModel } : {}),
					},
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.limit?.context).toBe(context);
	});

	it("falls back to the requested id for the context limit when resolvedModel is absent", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "opus[1m]", displayName: "Opus (1M context)" }],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.limit?.context).toBe(1_000_000);
	});

	it("warns when the catalog advertises a model the context-window table has no row for", async () => {
		const logger = createTestLogger();
		logger.warn = vi.fn();
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{ value: "claude-opus-9", displayName: "Opus 9" },
					// An explicitly-undefined row is a decision, not a gap.
					{ value: "haiku", displayName: "Haiku" },
				],
			},
		});
		await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
			logger,
		});
		const rowWarnings = (logger.warn as ReturnType<typeof vi.fn>).mock.calls
			.map(([message]) => String(message))
			.filter((message) => message.includes("context-window row"));
		expect(rowWarnings).toHaveLength(1);
		expect(rowWarnings[0]).toContain("claude-opus-9");
		expect(rowWarnings[0]).toContain("no [1m] suffix to infer from");
	});

	it("does not warn about a context-window row for the bare fable alias", async () => {
		const logger = createTestLogger();
		const warn = vi.fn();
		logger.warn = warn;
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{
						value: "fable",
						displayName: "Fable",
						resolvedModel: "claude-fable-5-1",
					},
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
			logger,
		});
		expect(result.models[0]?.id).toBe("fable");
		expect(result.models[0]?.contextWindowOptions).toBeUndefined();
		expect(
			warn.mock.calls.filter(([message]) =>
				String(message).includes("context-window row"),
			),
		).toEqual([]);
	});

	it("renders a 1M selector for an uncatalogued model the SDK advertises suffixed", async () => {
		const logger = createTestLogger();
		logger.warn = vi.fn();
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [
					{ value: "claude-opus-9[1m]", displayName: "Opus 9 (1M context)" },
				],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
			logger,
		});
		// A model the SDK ships tomorrow must not lose its selector entirely.
		expect(result.models[0]?.contextWindowOptions).toEqual([
			{ value: "200k", label: "200k" },
			{ value: "1m", label: "1M", isDefault: true },
		]);
		// ...and the derived selector still owns the fact, so the name sheds it.
		expect(result.models[0]?.name).toBe("Opus 9");
		expect(
			(logger.warn as ReturnType<typeof vi.fn>).mock.calls
				.map(([message]) => String(message))
				.filter((message) => message.includes("context-window row")),
		).toHaveLength(1);
	});

	it("does not expose context-window options for the default catalog value", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "default", displayName: "Default (recommended)" }],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.contextWindowOptions).toBeUndefined();
	});

	it("flips 1m default for premium subscriptions", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "claude-sonnet-4-6", displayName: "Sonnet 4.6" }],
				account: { subscriptionType: "max" },
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.contextWindowOptions).toEqual([
			{ value: "200k", label: "200k" },
			{ value: "1m", label: "1M", isDefault: true },
		]);
	});

	it("keeps 200k default for non-premium subscriptions", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "claude-sonnet-4-6", displayName: "Sonnet 4.6" }],
				account: { subscriptionType: "Pro" },
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.contextWindowOptions?.[0]).toMatchObject({
			value: "200k",
			isDefault: true,
		});
		expect(result.models[0]?.contextWindowOptions?.[1]).toMatchObject({
			value: "1m",
		});
		expect(
			result.models[0]?.contextWindowOptions?.[1]?.isDefault,
		).toBeUndefined();
	});

	it("keeps 200k default for Claude Pro", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "claude-sonnet-4-6", displayName: "Sonnet 4.6" }],
				account: { subscriptionType: "Claude Pro" },
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.contextWindowOptions?.[0]).toMatchObject({
			value: "200k",
			isDefault: true,
		});
		expect(
			result.models[0]?.contextWindowOptions?.[1]?.isDefault,
		).toBeUndefined();
	});

	it.each([
		"max",
		"maxplan",
		"max5",
		"max20",
		"enterprise",
		"team",
		"MAX",
		"Max Plan",
		"Claude Max",
		"Claude Enterprise",
	])("recognises %s as premium", async (sub) => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "claude-sonnet-4-6", displayName: "Sonnet 4.6" }],
				account: { subscriptionType: sub },
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		const onem = result.models[0]?.contextWindowOptions?.find(
			(o) => o.value === "1m",
		);
		expect(onem?.isDefault).toBe(true);
	});

	it("exposes 1M-default options for the live Claude Max opus catalog entry", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "opus[1m]", displayName: "Opus (1M context)" }],
				account: { subscriptionType: "Claude Max" },
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.contextWindowOptions).toEqual([
			{ value: "200k", label: "200k" },
			{ value: "1m", label: "1M", isDefault: true },
		]);
	});

	it("calls query() with runtime-equivalent workspace discovery options", async () => {
		const queryFactory = makeFakeQuery({ initResult: { models: [] } });
		await probeClaudeCapabilities({ queryFactory, workspaceRoot, configDir });
		expect(queryFactory).toHaveBeenCalledTimes(1);
		const callArg = queryFactory.mock.calls[0]?.[0] as {
			options: Record<string, unknown>;
		};
		expect(callArg.options["persistSession"]).toBe(false);
		expect(callArg.options["maxTurns"]).toBe(0);
		expect(callArg.options["cwd"]).toBe(workspaceRoot);
		expect(callArg.options["settingSources"]).toEqual([
			"user",
			"project",
			"local",
		]);
		expect(callArg.options["abortController"]).toBeInstanceOf(AbortController);
	});

	it("passes the resolved account and an asynchronous zero-turn prompt to the injected SDK", async () => {
		const queryFactory = makeFakeQuery({ initResult: { models: [] } });
		await probeClaudeCapabilities({ queryFactory, workspaceRoot, configDir });
		expect(queryFactory).toHaveBeenCalledExactlyOnceWith({
			configDir,
			prompt: expect.objectContaining({
				[Symbol.asyncIterator]: expect.any(Function),
			}),
			options: expect.objectContaining({ maxTurns: 0, cwd: workspaceRoot }),
		});
	});

	it("aborts the controller in finally on success", async () => {
		let capturedController: AbortController | undefined;
		const queryFactory = vi
			.fn()
			.mockImplementation(
				(arg: { options?: { abortController?: AbortController } }) => {
					capturedController = arg.options?.abortController;
					return {
						initializationResult: async () => ({ models: [] }),
					};
				},
			);
		await probeClaudeCapabilities({ queryFactory, workspaceRoot, configDir });
		expect(capturedController?.signal.aborted).toBe(true);
	});

	it("aborts the controller in finally on initializationResult() error", async () => {
		let capturedController: AbortController | undefined;
		const queryFactory = vi
			.fn()
			.mockImplementation(
				(arg: { options?: { abortController?: AbortController } }) => {
					capturedController = arg.options?.abortController;
					return {
						initializationResult: async () => {
							throw new Error("boom");
						},
					};
				},
			);
		await expect(
			probeClaudeCapabilities({ queryFactory, workspaceRoot, configDir }),
		).rejects.toThrow("boom");
		expect(capturedController?.signal.aborted).toBe(true);
	});

	it("returns empty models when init returns no models field", async () => {
		const queryFactory = makeFakeQuery({ initResult: {} });
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models).toEqual([]);
	});

	it("infers limits for known Haiku family", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "claude-haiku-4-7", displayName: "Haiku 4.7" }],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.limit).toEqual({
			context: 200_000,
			output: 8_192,
		});
	});

	it("omits limit when model id matches no known family", async () => {
		const queryFactory = makeFakeQuery({
			initResult: {
				models: [{ value: "mystery-model", displayName: "Mystery" }],
			},
		});
		const result = await probeClaudeCapabilities({
			queryFactory,
			workspaceRoot,
			configDir,
		});
		expect(result.models[0]?.limit).toBeUndefined();
	});

	describe("initializationResult decode-with-warn (observability)", () => {
		function loggerSpy() {
			const logger = createTestLogger();
			logger.warn = vi.fn();
			return logger;
		}

		it("does not warn when init matches the consumed SDK shape", async () => {
			const logger = loggerSpy();
			const queryFactory = makeFakeQuery({
				initResult: {
					models: [{ value: "claude-opus-4-8", displayName: "Opus 4.8" }],
					commands: [{ name: "init", description: "d", argumentHint: "h" }],
					agents: [{ name: "reviewer", description: "reviews" }],
					account: { subscriptionType: "Max" },
				},
			});
			const result = await probeClaudeCapabilities({
				queryFactory,
				workspaceRoot,
				configDir,
				logger,
			});
			expect(result.models).toHaveLength(1);
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it("warns but still returns catalogs when init drifts — never fail-closes", async () => {
			const logger = loggerSpy();
			// commands/agents/account absent → drift from the SDK's required shape
			const queryFactory = makeFakeQuery({
				initResult: { models: [] },
			});
			const result = await probeClaudeCapabilities({
				queryFactory,
				workspaceRoot,
				configDir,
				logger,
			});
			expect(result.commands).toEqual([]);
			expect(result.agents).toEqual([]);
			expect(logger.warn).toHaveBeenCalledTimes(1);
			expect(vi.mocked(logger.warn).mock.calls[0]?.[0]).toContain(
				"failed subset decode",
			);
		});
	});
});
