// Failure modes: the prompt reaches Claude before an inherited goal is cleared;
// Claude's reply to the hidden clear leaks to the consumer; an unconfirmed,
// turn-taking or rejected clear lets the fork run on; an unreadable transcript
// or a close leaves the SDK input waiting forever; the wrapper loses the
// query's own members or native session ids.
import { describe, expect, it, vi } from "vitest";
import { makeClaudeForkQuery } from "../../../../src/lib/provider/claude/claude-fork-query.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import type {
	ClaudePreWarmSessionInput,
	Query,
	SDKMessage,
	SDKUserMessage,
} from "../../../../src/lib/provider/claude/types.js";
import { partialFake } from "../../../helpers/partial-fake.js";

type GoalStatus = Awaited<
	ReturnType<NonNullable<Parameters<typeof makeClaudeForkQuery>[3]>>
>;

type Refusal = [
	name: string,
	messages: readonly SDKMessage[],
	reason: "goal_clear_unsupported" | "resume_drops_turn",
];

const sdk = (message: object): SDKMessage =>
	partialFake<SDKMessage>(message as never);

const input = partialFake<ClaudePreWarmSessionInput>({
	sessionId: "source-sdk",
	workspaceRoot: "/work",
	configDir: configuredClaudeConfigDir("/config"),
});

const userInput = (text: string): SDKUserMessage =>
	partialFake<SDKUserMessage>({
		type: "user",
		message: { role: "user", content: text },
	});

const clearReply = (overrides: object = {}) =>
	sdk({
		type: "assistant",
		session_id: "fork-sdk",
		message: { model: "<synthetic>", content: [] },
		local_command_run: { command: "goal", args: "clear" },
		local_command_source:
			"<local-command-stdout>Goal cleared: Ship it</local-command-stdout>",
		...overrides,
	});

const result = (overrides: object = {}) =>
	sdk({
		type: "result",
		subtype: "success",
		session_id: "fork-sdk",
		num_turns: 0,
		...overrides,
	});

const reply = sdk({
	type: "assistant",
	session_id: "fork-sdk",
	message: { model: "claude", content: [] },
});

function fork(
	messages: readonly SDKMessage[],
	readStatus: () => Promise<GoalStatus>,
) {
	const sent: string[] = [];
	const close = vi.fn();
	const nativeIds: string[] = [];
	let inputsDone: Promise<void> = Promise.resolve();
	const initialization = partialFake<
		Awaited<ReturnType<Query["initializationResult"]>>
	>({});
	const target = partialFake<Query>({
		initializationResult: vi.fn<Query["initializationResult"]>(
			async () => initialization,
		),
		close,
		interrupt: vi.fn<Query["interrupt"]>(async function (this: unknown) {
			expect(this).toBe(target);
		}),
		[Symbol.asyncIterator]: () =>
			(async function* () {
				yield* messages;
			})(),
	});
	const query = makeClaudeForkQuery(
		(inputs) => {
			inputsDone = (async () => {
				for await (const message of inputs)
					sent.push(String(message.message.content));
			})();
			return target;
		},
		(async function* () {
			yield userInput("hello");
		})(),
		input,
		readStatus,
		(id) => nativeIds.push(id),
	);
	const collect = async () => {
		const seen: SDKMessage[] = [];
		for await (const message of query) seen.push(message);
		return seen;
	};
	return {
		query,
		target,
		initialization,
		close,
		nativeIds,
		collect,
		sent: async () => {
			await inputsDone;
			return sent;
		},
	};
}

describe("makeClaudeForkQuery", () => {
	it.each([
		["no goal", undefined],
		["a met goal", { met: true }],
	])("sends the prompt unchanged when the source has %s", async (_name, status) => {
		const run = fork([reply, sdk({ type: "keep_alive" })], async () => status);
		await expect(run.collect()).resolves.toEqual([
			reply,
			sdk({ type: "keep_alive" }),
		]);
		await expect(run.sent()).resolves.toEqual(["hello"]);
		expect(run.nativeIds).toEqual(["fork-sdk"]);
	});

	it.each([
		"<local-command-stdout>Goal cleared: Ship\nit </local-command-stdout>",
		"<local-command-stdout>No goal set</local-command-stdout>",
	])("clears an inherited active goal first, hiding Claude's reply to %s", async (source) => {
		const run = fork(
			[clearReply({ local_command_source: source }), result(), reply],
			async () => ({ met: false }),
		);
		await expect(run.collect()).resolves.toEqual([reply]);
		await expect(run.sent()).resolves.toEqual(["/goal clear", "hello"]);
		expect(run.nativeIds).toEqual(["fork-sdk", "fork-sdk", "fork-sdk"]);
	});

	it("addresses the hidden clear to the source session", async () => {
		const seen: SDKUserMessage[] = [];
		const query = makeClaudeForkQuery(
			(inputs) => {
				void (async () => {
					for await (const message of inputs) seen.push(message);
				})();
				return partialFake<Query>({
					initializationResult: async () => partialFake({}),
					[Symbol.asyncIterator]: () =>
						(async function* () {
							yield* [clearReply(), result()];
						})(),
				});
			},
			(async function* () {})(),
			input,
			async () => ({ met: false }),
		);
		await query.initializationResult();
		expect(seen[0]).toMatchObject({
			type: "user",
			message: { role: "user", content: "/goal clear" },
			parent_tool_use_id: null,
			session_id: "source-sdk",
			uuid: expect.any(String),
		});
	});

	it.each<Refusal>([
		["Claude ends first", [clearReply()], "goal_clear_unsupported"],
		["no reply confirms it", [result()], "goal_clear_unsupported"],
		[
			"another reply follows it",
			[clearReply(), reply, result()],
			"goal_clear_unsupported",
		],
		[
			"it takes a turn",
			[clearReply(), result({ num_turns: 1 })],
			"goal_clear_unsupported",
		],
		[
			"the result fails",
			[
				clearReply(),
				result({ subtype: "error_during_execution", errors: ["x"] }),
			],
			"goal_clear_unsupported",
		],
		[
			"resume drops the turn",
			[
				clearReply(),
				result({
					subtype: "error_during_execution",
					errors: ["a", "Resume rejected by --resume-drops-turn: b"],
				}),
			],
			"resume_drops_turn",
		],
		...(
			[
				["a real model", { message: { model: "claude", content: [] } }],
				["no command", { local_command_run: undefined }],
				[
					"another command",
					{ local_command_run: { command: "x", args: "clear" } },
				],
				["other args", { local_command_run: { command: "goal", args: "x" } }],
				["no output", { local_command_source: undefined }],
				[
					"other output",
					{
						local_command_source:
							"<local-command-stdout>Goal set: x</local-command-stdout>",
					},
				],
			] as const
		).map(
			([name, overrides]) =>
				[
					`the reply has ${name}`,
					[clearReply(overrides), result()],
					"goal_clear_unsupported",
				] satisfies Refusal,
		),
	])("refuses the fork and withholds the prompt when %s", async (_name, messages, reason) => {
		const run = fork(messages, async () => ({ met: false }));
		await expect(run.collect()).rejects.toMatchObject({
			_tag: "ClaudeResumeRefused",
			reason,
		});
		await expect(run.query.initializationResult()).rejects.toMatchObject({
			reason,
		});
		await expect(run.sent()).resolves.toEqual(["/goal clear"]);
	});

	it("reports every result error when resume drops the turn", async () => {
		const run = fork(
			[
				clearReply(),
				result({
					subtype: "error_during_execution",
					errors: ["a", "Resume rejected by --resume-drops-turn: b"],
				}),
			],
			async () => ({ met: false }),
		);
		await expect(run.collect()).rejects.toMatchObject({
			message: "a\nResume rejected by --resume-drops-turn: b",
		});
	});

	it("refuses an unreadable source transcript without sending anything", async () => {
		const run = fork([reply], async () => {
			throw new Error("ENOENT");
		});
		await expect(run.collect()).rejects.toMatchObject({
			reason: "fork_transcript_unavailable",
		});
		await expect(run.sent()).resolves.toEqual([]);
	});

	it("waits for readiness before Claude's initialization result", async () => {
		let release!: (status: GoalStatus) => void;
		let reading!: () => void;
		const statusRead = new Promise<void>((resolve) => {
			reading = resolve;
		});
		const run = fork([reply], () => {
			reading();
			return new Promise<GoalStatus>((resolve) => {
				release = resolve;
			});
		});
		await statusRead;
		const initialization = run.query.initializationResult();
		expect(run.target.initializationResult).toHaveBeenCalledOnce();
		release(undefined);
		await expect(initialization).resolves.toBe(run.initialization);
		expect(run.target.initializationResult).toHaveBeenCalledTimes(2);
	});

	it("closes Claude and ends its input when closed before readiness", async () => {
		const run = fork([reply], () => new Promise<GoalStatus>(() => {}));
		run.query.close();
		expect(run.close).toHaveBeenCalledOnce();
		await expect(run.sent()).resolves.toEqual([]);
	});

	it("keeps the query's other members bound to it", async () => {
		const run = fork([], async () => undefined);
		await run.query.interrupt();
		expect(run.target.interrupt).toHaveBeenCalledOnce();
		expect(Reflect.get(run.query, "missing")).toBeUndefined();
	});
});
