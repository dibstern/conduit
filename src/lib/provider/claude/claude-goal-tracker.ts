import { type FileHandle, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { SessionGoalChangedPayload } from "../../contracts/stored-event.js";
import { isRecord } from "../../utils.js";
import { ClaudeRuntimeError } from "../event-sink-errors.js";
import type { ClaudeConfigDir } from "./claude-sdk-env.js";
import type { SDKMessage } from "./types.js";

export interface ClaudeGoalStatus {
	readonly met: boolean;
	readonly sentinel?: boolean;
	readonly failed?: boolean;
	readonly condition?: string;
	readonly reason?: string;
	readonly judgeModel?: string;
}

export type ReadClaudeGoalStatus = (input: {
	readonly workspaceRoot: string;
	readonly sdkSessionId: string;
	readonly configDir: ClaudeConfigDir;
}) => Promise<ClaudeGoalStatus | undefined>;

type SessionGoal = NonNullable<SessionGoalChangedPayload["goal"]>;
type ActiveGoalMessage = Extract<SDKMessage, { type: "active_goal" }>;
type ActiveGoalValue = NonNullable<ActiveGoalMessage["value"]>;
type ConversationMessage = Extract<SDKMessage, { type: "assistant" | "user" }>;

const TRANSCRIPT_CHUNK_BYTES = 64 * 1024;

/** A local command record for `/goal clear`. */
export function isGoalClearCommand(command: unknown): boolean {
	return (
		isRecord(command) &&
		command["command"] === "goal" &&
		command["args"] === "clear"
	);
}

function isSyntheticGoalCleared(message: Record<string, unknown>): boolean {
	const content = message["content"];
	return (
		message["model"] === "<synthetic>" &&
		typeof content === "string" &&
		content.startsWith("Goal cleared: ")
	);
}

function isGoalClearCommandText(content: unknown): boolean {
	return (
		typeof content === "string" &&
		/<command-name>\s*\/goal\s*<\/command-name>/.test(content) &&
		/<command-args>\s*clear\s*<\/command-args>/.test(content)
	);
}

export function isGoalClearRecord(entry: unknown): boolean {
	if (!isRecord(entry)) return false;
	if (entry["type"] === "system" && entry["subtype"] === "local_command")
		return isGoalClearCommand(entry["commandRun"]);
	const message = entry["message"];
	if (!isRecord(message)) return false;
	if (entry["type"] === "assistant")
		return (
			isGoalClearCommand(entry["local_command_run"]) ||
			isSyntheticGoalCleared(message)
		);
	return entry["type"] === "user" && isGoalClearCommandText(message["content"]);
}

async function claudeTranscriptPath(
	input: Parameters<ReadClaudeGoalStatus>[0],
): Promise<string> {
	if (
		typeof input.configDir?.path !== "string" ||
		input.configDir.path.trim().length === 0
	)
		throw new ClaudeRuntimeError({
			message: "Claude config directory must be non-empty",
		});
	const cwd = await realpath(input.workspaceRoot);
	return join(
		input.configDir.path,
		"projects",
		cwd.replace(/[^a-zA-Z0-9]/g, "-"),
		`${input.sdkSessionId}.jsonl`,
	);
}

/** A file's lines, last first, read in bounded chunks from its end. */
async function* linesFromEnd(file: FileHandle): AsyncGenerator<string> {
	let end = (await file.stat()).size;
	let remainder: Buffer = Buffer.alloc(0);
	while (end > 0) {
		const start = Math.max(0, end - TRANSCRIPT_CHUNK_BYTES);
		const chunk = Buffer.alloc(end - start);
		const { bytesRead } = await file.read(chunk, 0, chunk.length, start);
		const data = Buffer.concat([chunk.subarray(0, bytesRead), remainder]);
		const firstLine = start === 0 ? 0 : data.indexOf(10) + 1;
		const partial = firstLine === 0 && start > 0;
		// Keep an incomplete first line as bytes, including split UTF-8 chars.
		remainder = partial ? data : data.subarray(0, firstLine);
		end = start;
		if (partial) continue;
		yield* data.subarray(firstLine).toString("utf8").split("\n").reverse();
	}
}

function goalStatusOfAttachment(
	attachment: Record<string, unknown>,
): ClaudeGoalStatus | undefined {
	const { met, sentinel, failed, condition, reason, judgeModel } = attachment;
	if (typeof met !== "boolean") return undefined;
	const judge = typeof judgeModel === "string" ? judgeModel.trim() : "";
	return {
		met,
		...(typeof sentinel === "boolean" ? { sentinel } : {}),
		...(typeof failed === "boolean" ? { failed } : {}),
		...(typeof condition === "string" ? { condition } : {}),
		...(typeof reason === "string" ? { reason } : {}),
		...(judge ? { judgeModel: judge } : {}),
	};
}

/** The goal fact a transcript line records, or undefined when it records none. */
function goalFactOfLine(
	line: string,
): { readonly status: ClaudeGoalStatus | undefined } | undefined {
	let entry: unknown;
	try {
		entry = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (isGoalClearRecord(entry))
		return { status: { met: true, sentinel: true } };
	if (!isRecord(entry) || !isRecord(entry["attachment"])) return undefined;
	const attachment = entry["attachment"];
	if (attachment["type"] !== "goal_status") return undefined;
	return { status: goalStatusOfAttachment(attachment) };
}

/** The goal evaluator writes attachments to the transcript, but does not
 *  forward them to the SDK. Search backwards in bounded reads because a goal
 *  can remain active across arbitrarily many later transcript records. */
export const readClaudeGoalStatus: ReadClaudeGoalStatus = async (input) => {
	const file = await open(await claudeTranscriptPath(input), "r");
	try {
		for await (const line of linesFromEnd(file)) {
			const fact = goalFactOfLine(line);
			if (fact) return fact.status;
		}
		return undefined;
	} finally {
		await file.close();
	}
};

const GOAL_FACT_FIELDS = [
	"condition",
	"iterations",
	"setAt",
	"tokensAtStart",
	"lastReason",
	"judgeModel",
] as const satisfies readonly (keyof SessionGoal)[];

function isSameGoal(a: SessionGoal | null, b: SessionGoal | null): boolean {
	return (
		a === b ||
		(a !== null &&
			b !== null &&
			GOAL_FACT_FIELDS.every((field) => a[field] === b[field]))
	);
}

function messageText(message: ConversationMessage): string {
	const content = message.message.content;
	return typeof content === "string"
		? content
		: content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("\n");
}

const GOAL_SET = "Goal set: ";

/** The CLI's synthetic reply to `/goal <condition>`. */
export const isGoalSetReply = (message: ConversationMessage): boolean =>
	messageText(message).startsWith(GOAL_SET);

/** "Goal active: <condition> (<n> turns)", then optionally its last check. */
function parseGoalActiveReply(text: string):
	| {
			readonly condition: string;
			readonly iterations: number;
			readonly lastReason?: string;
	  }
	| undefined {
	const [, condition, turns, detail] =
		/^Goal active: ([\s\S]+) \((\d+) turns\)(?:\n([\s\S]*))?$/.exec(text) ?? [];
	if (!condition || !turns) return undefined;
	return {
		condition,
		iterations: Number(turns),
		...(detail?.startsWith("Last check: ")
			? { lastReason: detail.slice("Last check: ".length) }
			: {}),
	};
}

/** A goal's start, kept from the same goal while it stays active. */
function goalStart(
	previous: SessionGoal | undefined,
	cumulativeTokens: number,
): Pick<SessionGoal, "setAt" | "tokensAtStart" | "judgeModel"> {
	if (!previous) return { setAt: Date.now(), tokensAtStart: cumulativeTokens };
	return {
		setAt: previous.setAt,
		tokensAtStart: previous.tokensAtStart,
		...(previous.judgeModel ? { judgeModel: previous.judgeModel } : {}),
	};
}

/** An active goal's judge: its own report, else the same goal's last one. */
function activeGoalJudgeModel(
	value: ActiveGoalValue,
	previous: SessionGoal | null,
): string | undefined {
	if ("judge_model" in value && typeof value.judge_model === "string")
		return value.judge_model.trim() || undefined;
	return previous?.condition === value.condition &&
		previous.setAt === value.set_at
		? previous.judgeModel
		: undefined;
}

export class ClaudeGoalTracker {
	private state: SessionGoalChangedPayload;
	private readonly observedFacts = new Set<string>();

	constructor(
		private readonly sessionId: string,
		initialState?: SessionGoalChangedPayload,
	) {
		// A stored reply's correlation is that reply's alone.
		const { replyTo: _replyTo, ...stored } = initialState ?? { goal: null };
		this.state = { ...stored, sessionId };
	}

	get facts(): SessionGoalChangedPayload {
		return this.state;
	}

	get goal(): SessionGoalChangedPayload["goal"] {
		return this.state.goal;
	}

	/** active_goal can clear before the terminal goal_status attachment. */
	get unsettledGoal(): SessionGoalChangedPayload["goal"] {
		return (
			this.goal ??
			(this.state.ended === undefined ? (this.state.endedGoal ?? null) : null)
		);
	}

	observe(
		message: SDKMessage,
		cumulativeTokens: number,
	): SessionGoalChangedPayload | undefined {
		if (isGoalClearRecord(message)) return this.clear(message.uuid);
		if (message.type === "active_goal") return this.observeActiveGoal(message);
		if (message.type !== "assistant" && message.type !== "user") return;
		if (message.parent_tool_use_id) return;
		const text = messageText(message);
		if (message.type === "user")
			return message.isSynthetic
				? this.observeStopHookFeedback(text, message.uuid)
				: undefined;
		if (message.message.model !== "<synthetic>") return;
		return this.observeGoalCommandReply(text, message.uuid, cumulativeTokens);
	}

	private observeActiveGoal(
		message: ActiveGoalMessage,
	): SessionGoalChangedPayload | undefined {
		const value = message.value;
		const previous = this.unsettledGoal;
		if (!value)
			return this.update(
				{
					sessionId: this.sessionId,
					goal: null,
					...(previous ? { endedGoal: previous } : {}),
				},
				message.uuid,
			);
		const judgeModel = activeGoalJudgeModel(value, previous);
		return this.update(
			{
				sessionId: this.sessionId,
				goal: {
					condition: value.condition,
					iterations: value.iterations,
					setAt: value.set_at,
					tokensAtStart: value.tokens_at_start,
					...(judgeModel ? { judgeModel } : {}),
					...(value.last_reason !== undefined
						? { lastReason: value.last_reason }
						: {}),
				},
			},
			message.uuid,
		);
	}

	/** A goal's stop hook reports each failed check as synthetic user input. */
	private observeStopHookFeedback(
		text: string,
		messageId: string | undefined,
	): SessionGoalChangedPayload | undefined {
		if (!this.goal) return;
		const prefix = `Stop hook feedback:\n[${this.goal.condition}]: `;
		if (!text.startsWith(prefix)) return;
		return this.update(
			{
				sessionId: this.sessionId,
				goal: {
					...this.goal,
					iterations: this.goal.iterations + 1,
					lastReason: text.slice(prefix.length),
				},
			},
			messageId,
		);
	}

	/** The synthetic reply to a /goal command. */
	private observeGoalCommandReply(
		text: string,
		messageId: string | undefined,
		cumulativeTokens: number,
	): SessionGoalChangedPayload | undefined {
		if (text.startsWith(GOAL_SET))
			return this.update(
				{
					sessionId: this.sessionId,
					goal: {
						condition: text.slice(GOAL_SET.length),
						iterations: 0,
						setAt: Date.now(),
						tokensAtStart: cumulativeTokens,
					},
				},
				messageId,
			);
		if (
			text.startsWith("Goal cleared: ") ||
			(text === "No goal set" && this.goal)
		)
			return this.clear(messageId);
		return this.observeGoalActiveReply(text, messageId, cumulativeTokens);
	}

	private observeGoalActiveReply(
		text: string,
		messageId: string | undefined,
		cumulativeTokens: number,
	): SessionGoalChangedPayload | undefined {
		const reply = parseGoalActiveReply(text);
		if (!reply) return undefined;
		const { condition, iterations, lastReason } = reply;
		return this.update(
			{
				sessionId: this.sessionId,
				goal: {
					condition,
					iterations,
					...goalStart(
						this.goal?.condition === condition ? this.goal : undefined,
						cumulativeTokens,
					),
					...(lastReason !== undefined ? { lastReason } : {}),
				},
			},
			messageId,
		);
	}

	settle(status: ClaudeGoalStatus): SessionGoalChangedPayload | undefined {
		const current = this.unsettledGoal;
		if (
			!current ||
			(status.condition !== undefined && status.condition !== current.condition)
		) {
			return undefined;
		}
		if (status.sentinel) return status.met ? this.clear() : undefined;
		return this.settleChecked(
			{
				...current,
				...(status.judgeModel ? { judgeModel: status.judgeModel } : {}),
			},
			status,
		);
	}

	/** Settle a goal on its judge's verdict. */
	private settleChecked(
		goal: SessionGoal,
		status: ClaudeGoalStatus,
	): SessionGoalChangedPayload | undefined {
		if (status.failed)
			return this.update({
				sessionId: this.sessionId,
				goal,
				pausedReason: status.reason ?? "Goal check failed",
			});
		if (!status.met)
			return status.judgeModel
				? this.update({ sessionId: this.sessionId, goal })
				: undefined;
		return this.update({
			sessionId: this.sessionId,
			goal: null,
			ended: "met",
			endedGoal: {
				...goal,
				iterations: goal.iterations + 1,
				...(status.reason !== undefined ? { lastReason: status.reason } : {}),
			},
			endedAt: Date.now(),
		});
	}

	pause(reason: string): SessionGoalChangedPayload | undefined {
		if (!this.goal) return undefined;
		return this.update({
			sessionId: this.sessionId,
			goal: this.goal,
			pausedReason: reason,
		});
	}

	/** A successful turn means the goal is running again, even when Claude
	 *  writes no new goal fact (e.g. it only waits on background work). */
	resume(): SessionGoalChangedPayload | undefined {
		if (!this.goal || this.state.pausedReason === undefined) return undefined;
		return this.update({ sessionId: this.sessionId, goal: this.goal });
	}

	private clear(messageId?: string): SessionGoalChangedPayload | undefined {
		const goal = this.unsettledGoal;
		return this.update(
			{
				sessionId: this.sessionId,
				goal: null,
				ended: "cleared",
				...(goal ? { endedGoal: goal } : {}),
				endedAt: Date.now(),
			},
			messageId,
		);
	}

	private update(
		next: SessionGoalChangedPayload,
		messageId?: string,
	): SessionGoalChangedPayload | undefined {
		if (messageId !== undefined) {
			if (this.observedFacts.has(messageId)) return undefined;
			this.observedFacts.add(messageId);
		}
		const current = this.state;
		if (
			isSameGoal(current.goal, next.goal) &&
			current.ended === next.ended &&
			current.pausedReason === next.pausedReason
		) {
			return undefined;
		}
		this.state = next;
		return next;
	}
}
