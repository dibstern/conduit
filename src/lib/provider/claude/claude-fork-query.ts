import { randomUUID } from "node:crypto";
import { ClaudeResumeRefused } from "../event-sink-errors.js";
import {
	type ClaudeGoalStatus,
	isGoalClearCommand,
	type ReadClaudeGoalStatus,
	readClaudeGoalStatus,
} from "./claude-goal-tracker.js";
import type {
	ClaudePreWarmSessionInput,
	Query,
	SDKMessage,
	SDKUserMessage,
} from "./types.js";

type Observe = (message: SDKMessage) => void;

const LOCAL_GOAL_CLEAR_OUTPUT =
	/^<local-command-stdout>(?:Goal cleared: [\s\S]+|No goal set)\s*<\/local-command-stdout>$/;

/** The SDK input and output gate for an inherited goal, outside turn admission. */
export function makeClaudeForkQuery(
	createQuery: (prompt: AsyncIterable<SDKUserMessage>) => Query,
	prompt: AsyncIterable<SDKUserMessage>,
	input: ClaudePreWarmSessionInput,
	readGoalStatus: ReadClaudeGoalStatus = readClaudeGoalStatus,
	onNativeSessionId?: (nativeSessionId: string) => void,
): Query {
	let releaseDecision!: (clear: boolean) => void;
	const decision = new Promise<boolean>((resolve) => {
		releaseDecision = resolve;
	});
	let releaseInput!: (admit: boolean) => void;
	const admitted = new Promise<boolean>((resolve) => {
		releaseInput = resolve;
	});
	const refuseInput = () => {
		releaseDecision(false);
		releaseInput(false);
	};
	const query = createQuery(
		forkInputs(input.sessionId, decision, admitted, prompt),
	);
	const iterator = query[Symbol.asyncIterator]();
	const observe: Observe = (message) => {
		if ("session_id" in message && typeof message.session_id === "string")
			onNativeSessionId?.(message.session_id);
	};
	const ready = (async () => {
		await query.initializationResult();
		const status = await readForkGoalStatus(readGoalStatus, input);
		const clear = status !== undefined && !status.met;
		releaseDecision(clear);
		if (clear) await confirmGoalClear(iterator, observe);
		releaseInput(true);
	})();
	// SDK input and readiness can be observed in either order.
	void ready.catch(refuseInput);
	return new Proxy(
		query,
		forkQueryHandler(
			ready,
			forkMessages(ready, iterator, observe),
			refuseInput,
		),
	);
}

/** The SDK input: the hidden goal clear when decided, then the prompt once admitted. */
async function* forkInputs(
	sessionId: string,
	decision: Promise<boolean>,
	admitted: Promise<boolean>,
	prompt: AsyncIterable<SDKUserMessage>,
): AsyncGenerator<SDKUserMessage> {
	if (await decision) {
		yield {
			type: "user",
			message: { role: "user", content: "/goal clear" },
			parent_tool_use_id: null,
			session_id: sessionId,
			uuid: randomUUID(),
		};
	}
	if (!(await admitted)) return;
	yield* prompt;
}

async function readForkGoalStatus(
	readGoalStatus: ReadClaudeGoalStatus,
	input: ClaudePreWarmSessionInput,
): Promise<ClaudeGoalStatus | undefined> {
	try {
		return await readGoalStatus({
			workspaceRoot: input.workspaceRoot,
			sdkSessionId: input.sessionId,
			configDir: input.configDir,
		});
	} catch {
		throw new ClaudeResumeRefused({
			reason: "fork_transcript_unavailable",
			message: "Claude fork transcript was unavailable before its first input",
		});
	}
}

/** Consume Claude's reply to the hidden /goal clear, refusing the fork unless
 *  only its local command answered and no turn ran. */
async function confirmGoalClear(
	iterator: AsyncIterator<SDKMessage>,
	observe: Observe,
): Promise<void> {
	let recognised = false;
	let unsupported = false;
	while (true) {
		const next = await iterator.next();
		if (next.done)
			throw new ClaudeResumeRefused({
				reason: "goal_clear_unsupported",
				message: "Claude ended before confirming its hidden goal clear",
			});
		const message = next.value;
		observe(message);
		if (message.type === "assistant") {
			const localClear = isLocalGoalClearReply(message);
			recognised ||= localClear;
			unsupported ||= !localClear;
		}
		if (message.type === "result")
			return assertGoalCleared(message, recognised && !unsupported);
	}
}

function isLocalGoalClearReply(
	message: Extract<SDKMessage, { type: "assistant" }>,
): boolean {
	const source =
		"local_command_source" in message
			? message.local_command_source
			: undefined;
	return (
		message.message.model === "<synthetic>" &&
		isGoalClearCommand(
			"local_command_run" in message ? message.local_command_run : undefined,
		) &&
		typeof source === "string" &&
		LOCAL_GOAL_CLEAR_OUTPUT.test(source)
	);
}

function assertGoalCleared(
	result: Extract<SDKMessage, { type: "result" }>,
	recognised: boolean,
): void {
	if (
		result.subtype !== "success" &&
		result.errors.some((error) =>
			error.includes("Resume rejected by --resume-drops-turn:"),
		)
	)
		throw new ClaudeResumeRefused({
			reason: "resume_drops_turn",
			message: result.errors.join("\n"),
		});
	if (!recognised || result.subtype !== "success" || result.num_turns !== 0)
		throw new ClaudeResumeRefused({
			reason: "goal_clear_unsupported",
			message: "Claude did not recognise its hidden /goal clear command",
		});
}

/** Claude's messages after the fork is ready, observed for its native id. */
async function* forkMessages(
	ready: Promise<void>,
	iterator: AsyncIterator<SDKMessage>,
	observe: Observe,
): AsyncGenerator<SDKMessage, void, unknown> {
	await ready;
	while (true) {
		const next = await iterator.next();
		if (next.done) return;
		observe(next.value);
		yield next.value;
	}
}

/** The query, gated on readiness: closing it also ends the SDK input. */
function forkQueryHandler(
	ready: Promise<void>,
	messages: AsyncGenerator<SDKMessage, void, unknown>,
	refuseInput: () => void,
): ProxyHandler<Query> {
	return {
		get(target, key) {
			if (key === "close")
				return () => {
					refuseInput();
					return target.close();
				};
			if (key === Symbol.asyncIterator) return () => messages;
			if (key === "initializationResult")
				return async () => {
					await ready;
					return target.initializationResult();
				};
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	};
}
