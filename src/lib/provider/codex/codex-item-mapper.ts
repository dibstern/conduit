import { createHash } from "node:crypto";
import type { ToolRefs } from "../../contracts/browser.js";
import type {
	ProviderRuntimeEvent,
	ProviderRuntimeEventPayloadMap,
	ProviderRuntimeEventType,
} from "../../contracts/providers/provider-runtime-event.js";
import type {
	CanonicalToolInput,
	ToolFileChange,
} from "../../contracts/stored-event.js";
import { conduitToolRefs } from "../conduit-tools.js";
import type { TurnTokens } from "../types.js";
import type {
	FileChangeItemSchema,
	KnownNotification,
	ThreadItemSchema,
	TokenUsageBreakdownSchema,
} from "./app-server/protocol.js";

type ToolPart = {
	readonly kind: "tool";
	readonly id: string;
	/** A tool open across a steer keeps reporting to the message it started in. */
	readonly messageId: string;
	readonly itemId: string;
	readonly toolName: string;
	readonly input: CanonicalToolInput;
	readonly result: unknown;
	readonly fileChanges?: readonly ToolFileChange[];
	/** The page or preview an html tool's result names. */
	readonly refs?: ToolRefs;
	readonly metadata: Record<string, unknown>;
	/** Runs beside its turn, as a collab agent does (ADR-0017 3). */
	readonly background?: true;
	/** How the item ended, read once its status settles (ADR-0017). */
	readonly outcome: ToolOutcome;
	readonly output: string;
	readonly lastOutputAt?: number;
	readonly closed: boolean;
};

type ToolOutcome = ProviderRuntimeEventPayloadMap["tool.completed"]["outcome"];

const outcomeOf = (failed: boolean): ToolOutcome =>
	failed ? "failed" : "succeeded";

type ContentPart =
	| {
			readonly kind: "text";
			readonly id: string;
			readonly messageId: string;
			readonly itemId: string;
			readonly text: string;
			readonly closed: boolean;
	  }
	| {
			readonly kind: "thinking";
			readonly id: string;
			readonly messageId: string;
			readonly itemId: string;
			/** Codex streams summaries and raw reasoning as separately indexed parts. */
			readonly stream: "summary" | "content";
			readonly index: number;
			readonly text: string;
			readonly closed: boolean;
	  }
	| ToolPart;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** An item that failed its schema keeps only its tool result's text: an image's data URL is never stored. */
const withoutImages = (raw: unknown) =>
	isRecord(raw) && Array.isArray(raw["contentItems"])
		? {
				...raw,
				contentItems: raw["contentItems"].filter(
					(content) => isRecord(content) && content["type"] === "inputText",
				),
			}
		: raw;

const rawArguments = (args: unknown): Record<string, unknown> =>
	isRecord(args) ? args : { arguments: args };

/** Bound output by UTF-8 bytes, without cutting a multibyte character. */
function outputTail(output: string): string {
	const bytes = Buffer.from(output);
	let start = Math.max(0, bytes.length - 64 * 1024);
	while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
	return bytes.subarray(start).toString("utf8");
}

function toolForItem(
	item: typeof ThreadItemSchema.Type,
	output: string,
	sessionId: string,
): Pick<
	ToolPart,
	| "toolName"
	| "input"
	| "result"
	| "fileChanges"
	| "refs"
	| "metadata"
	| "background"
	| "outcome"
> {
	const generic = (raw: unknown) => ({
		toolName: item.type,
		input: { tool: "Unknown", name: item.type, raw: { item: raw } } as const,
		result: raw,
		metadata: {},
		outcome: "succeeded" as const,
	});
	if ("raw" in item) return generic(withoutImages(item.raw));
	const failed =
		"status" in item &&
		(item.status === "failed" || item.status === "declined");
	const outcome = outcomeOf(failed);
	switch (item.type) {
		case "commandExecution": {
			const finalOutput = item.aggregatedOutput ?? output;
			const exitCode = item.exitCode ?? null;
			return {
				toolName: "Bash",
				input: {
					tool: "Bash",
					command: item.command,
					workingDirectory: item.cwd,
				},
				result: finalOutput,
				metadata: {
					output: outputTail(finalOutput),
					exitCode,
					// Joins the row to the terminal the Run Ledger lists (82tn.45).
					...(item.processId ? { providerTaskId: item.processId } : {}),
				},
				outcome: outcomeOf(failed || (exitCode !== null && exitCode !== 0)),
			};
		}
		case "fileChange":
			return {
				toolName: "Patch",
				input: {
					tool: "Patch",
					patch: item.changes.map(({ diff }) => diff).join("\n"),
					filePaths: item.changes.map(({ path }) => path),
				},
				result: item.changes,
				fileChanges: item.status === "completed" ? codexFileChanges(item) : [],
				metadata: output ? { output } : {},
				outcome,
			};
		case "mcpToolCall": {
			const name = `mcp__${item.server}__${item.tool}`;
			return {
				toolName: name,
				input: { tool: "Unknown", name, raw: rawArguments(item.arguments) },
				result: item.error ?? item.result ?? null,
				metadata: {},
				outcome: outcomeOf(failed || item.error != null),
			};
		}
		case "dynamicToolCall": {
			// conduit's own tools, under their declared names. Only the text
			// content survives decoding, so an image's data URL is never stored.
			const result = (item.contentItems ?? [])
				.flatMap((content) => ("text" in content ? [content.text] : []))
				.join("\n");
			return {
				toolName: item.tool,
				input: {
					tool: "Unknown",
					name: item.tool,
					raw: rawArguments(item.arguments),
				},
				result,
				...(item.success === true ? conduitToolRefs(item.tool, result) : {}),
				metadata: {},
				outcome: outcomeOf(failed || item.success === false),
			};
		}
		case "webSearch":
			return {
				toolName: "WebSearch",
				input: { tool: "WebSearch", query: item.query },
				result: item.results ?? null,
				metadata: {},
				outcome,
			};
		case "imageView":
			return {
				toolName: "Read",
				input: { tool: "Read", filePath: item.path },
				result: null,
				metadata: {},
				outcome,
			};
		case "collabAgentToolCall":
			return {
				toolName: "Task",
				input: {
					tool: "Task",
					description:
						item.prompt?.split("\n")[0]?.slice(0, 100) || "Codex subagent",
					prompt: item.prompt ?? "",
					subagentType: "Codex",
				},
				result: Object.values(item.agentsStates)
					.map(({ message }) => message)
					.filter(Boolean)
					.join("\n"),
				metadata: {
					...(item.receiverThreadIds[0]
						? {
								childSessionId: codexSubagentSessionId(
									sessionId,
									item.receiverThreadIds[0],
								),
							}
						: {}),
					...(item.model ? { subagentModel: item.model } : {}),
				},
				background: true,
				outcome,
			};
		default:
			return generic(item);
	}
}

function codexFileChanges(
	item: typeof FileChangeItemSchema.Type,
): readonly ToolFileChange[] {
	return item.changes.flatMap(({ path, kind, diff }): ToolFileChange[] => {
		switch (kind?.type) {
			case "add":
				return [{ path, kind: "add", before: "", after: diff }];
			case "delete":
				return [{ path, kind: "delete", before: diff, after: "" }];
			case "update":
			case undefined:
				return [
					kind?.move_path
						? { path: kind.move_path, oldPath: path, kind: "move", patch: diff }
						: { path, kind: "update", patch: diff },
				];
			default:
				return [];
		}
	});
}

export function codexSubagentSessionId(
	parentSessionId: string,
	threadId: string,
): string {
	return `codex-subagent-${createHash("sha256").update(`${parentSessionId}\0${threadId}`).digest("hex").slice(0, 24)}`;
}

function toolCompletion(
	part: ToolPart,
): ProviderRuntimeEventPayloadMap["tool.completed"] {
	return {
		messageId: part.messageId,
		partId: part.id,
		input: part.input,
		result: part.result,
		...(part.fileChanges ? { fileChanges: part.fileChanges } : {}),
		...(part.refs ? { refs: part.refs } : {}),
		metadata: part.metadata,
		outcome: part.outcome,
	};
}

export interface CodexItemState {
	readonly sessionId: string;
	readonly runId?: string | undefined;
	readonly turnId: string;
	readonly messageId: string;
	/** The user message the current reply answers: the turn's prompt until Codex echoes a steer. */
	readonly parentId?: string | undefined;
	readonly providerId: string;
	readonly threadId: string;
	readonly nativeTurnId?: string | undefined;
	readonly now: number;
	readonly sequence: number;
	readonly parts: readonly ContentPart[];
	readonly tokens: TurnTokens;
	readonly tokenUsageBaseline?:
		| typeof TokenUsageBreakdownSchema.Type
		| undefined;
	readonly tokenUsageTotal?: typeof TokenUsageBreakdownSchema.Type | undefined;
	readonly contextTokens?: number | undefined;
}

/** Inputs carry the clock and identities, so replay has no I/O or hidden state. */
export function mapCodexItem(
	state: CodexItemState,
	notification: KnownNotification,
): readonly [CodexItemState, ProviderRuntimeEvent[]] {
	let next = { ...state, parts: [...state.parts] };
	const events: ProviderRuntimeEvent[] = [];
	const emit = <
		K extends Exclude<ProviderRuntimeEventType, "workspace.changed">,
	>(
		type: K,
		data: ProviderRuntimeEventPayloadMap[K],
		itemId?: string,
	) => {
		const [updated, event] = codexRuntimeEvent(next, type, data, itemId);
		next = { ...updated, parts: [...updated.parts] };
		events.push(event);
	};
	const text = (itemId: string, value: string, complete: boolean) => {
		// The id names the message, so text after a steer's echo starts a new part.
		const id = `${state.messageId}:text:${itemId}`;
		let index = next.parts.findIndex((part) => part.id === id);
		if (index < 0) {
			index = next.parts.length;
			next.parts.push({
				kind: "text",
				id,
				messageId: state.messageId,
				itemId,
				text: "",
				closed: false,
			});
		}
		const part = next.parts[index];
		if (!part || part.kind !== "text" || part.closed) return;
		const finalText = complete ? value : part.text + value;
		next.parts[index] = { ...part, text: finalText, closed: complete };
		if (finalText.startsWith(part.text)) {
			const suffix = finalText.slice(part.text.length);
			if (suffix)
				emit(
					"text.delta",
					{ messageId: state.messageId, partId: part.id, text: suffix },
					itemId,
				);
		} else {
			// A replacement cannot be represented by an append. Preserve all other
			// parts in the authoritative snapshot, as Cursor does for corrections.
			const message = codexMessageSnapshot(next);
			emit(
				"message.snapshot",
				{
					messageId: state.messageId,
					digest: createHash("sha256")
						.update(JSON.stringify(message))
						.digest("hex"),
					message,
				},
				itemId,
			);
		}
	};
	const thinking = (
		itemId: string,
		stream: "summary" | "content",
		streamIndex: number,
		value: string,
		complete: boolean,
	) => {
		const id = `${state.messageId}:${stream === "summary" ? "thinking" : "reasoning"}:${itemId}:${streamIndex}`;
		let index = next.parts.findIndex((part) => part.id === id);
		if (index < 0) {
			index = next.parts.length;
			next.parts.push({
				kind: "thinking",
				id,
				messageId: state.messageId,
				itemId,
				stream,
				index: streamIndex,
				text: "",
				closed: false,
			});
			emit(
				"thinking.start",
				{ messageId: state.messageId, partId: id },
				itemId,
			);
		}
		const part = next.parts[index];
		if (!part || part.kind !== "thinking" || part.closed) return;
		const finalText = complete ? value : part.text + value;
		next.parts[index] = { ...part, text: finalText, closed: complete };
		if (finalText.startsWith(part.text)) {
			const suffix = finalText.slice(part.text.length);
			if (suffix)
				emit(
					"thinking.delta",
					{ messageId: state.messageId, partId: part.id, text: suffix },
					itemId,
				);
		} else {
			const message = codexMessageSnapshot(next);
			emit(
				"message.snapshot",
				{
					messageId: state.messageId,
					digest: createHash("sha256")
						.update(JSON.stringify(message))
						.digest("hex"),
					message,
				},
				itemId,
			);
		}
		if (complete)
			emit(
				"thinking.end",
				{ messageId: state.messageId, partId: part.id },
				itemId,
			);
	};
	const closeItem = (itemId: string) => {
		for (let index = 0; index < next.parts.length; index++) {
			const part = next.parts[index];
			if (!part || part.itemId !== itemId || part.closed) continue;
			next.parts[index] = { ...part, closed: true };
			if (part.kind === "thinking")
				emit(
					"thinking.end",
					{ messageId: part.messageId, partId: part.id },
					itemId,
				);
			if (part.kind === "tool")
				emit("tool.completed", toolCompletion(part), itemId);
		}
	};
	switch (notification.method) {
		case "item/agentMessage/delta": {
			const { itemId, delta } = notification.params;
			text(itemId, delta, false);
			break;
		}
		case "item/plan/delta": {
			const { itemId, delta } = notification.params;
			text(itemId, delta, false);
			break;
		}
		case "item/commandExecution/outputDelta":
		case "item/fileChange/outputDelta": {
			const { itemId, delta } = notification.params;
			const index = next.parts.findIndex(
				(part) => part.kind === "tool" && part.itemId === itemId,
			);
			const part = next.parts[index];
			if (!part || part.kind !== "tool" || part.closed) break;
			const output = outputTail(part.output + delta);
			const publish =
				part.lastOutputAt === undefined || state.now - part.lastOutputAt >= 250;
			next.parts[index] = {
				...part,
				output,
				result: part.input.tool === "Bash" ? output : part.result,
				metadata: { ...part.metadata, output },
				...(publish ? { lastOutputAt: state.now } : {}),
			};
			if (publish)
				emit(
					"tool.running",
					{ messageId: part.messageId, partId: part.id, metadata: { output } },
					itemId,
				);
			break;
		}
		case "turn/plan/updated": {
			const { turnId, plan } = notification.params;
			const itemId = `plan:${turnId}`;
			const input: CanonicalToolInput = {
				tool: "Unknown",
				name: "TodoWrite",
				raw: {
					todos: plan.map(({ step, status }) => ({
						content: step,
						status: status === "inProgress" ? "in_progress" : status,
					})),
				},
			};
			const result = input.raw;
			// A plan updated after a steer's echo stays in the message it started in.
			const previous = next.parts.find(
				(part): part is ToolPart =>
					part.kind === "tool" && part.itemId === itemId,
			);
			const todo: ToolPart = {
				...(previous ?? {
					kind: "tool",
					id: `${state.messageId}:tool:${itemId}`,
					messageId: state.messageId,
					itemId,
					toolName: "TodoWrite",
					metadata: {},
					outcome: "succeeded",
					output: "",
					closed: true,
				}),
				input,
				result,
			};
			if (previous) next.parts[next.parts.indexOf(previous)] = todo;
			else {
				next.parts.push(todo);
				emit(
					"tool.started",
					{
						messageId: todo.messageId,
						partId: todo.id,
						callId: itemId,
						toolName: "TodoWrite",
						input,
					},
					itemId,
				);
			}
			// Updating the plan is synchronous. Each version is complete, so the
			// todo read model can publish it while the surrounding turn continues.
			emit(
				"tool.completed",
				{
					messageId: todo.messageId,
					partId: todo.id,
					input,
					result,
					outcome: "succeeded",
				},
				itemId,
			);
			break;
		}
		case "item/reasoning/summaryPartAdded": {
			const { itemId, summaryIndex } = notification.params;
			thinking(itemId, "summary", summaryIndex, "", false);
			break;
		}
		case "item/reasoning/summaryTextDelta": {
			const { itemId, summaryIndex, delta } = notification.params;
			thinking(itemId, "summary", summaryIndex, delta, false);
			break;
		}
		case "item/reasoning/textDelta": {
			const { itemId, contentIndex, delta } = notification.params;
			thinking(itemId, "content", contentIndex, delta, false);
			break;
		}
		case "item/started":
		case "item/completed": {
			const { item } = notification.params;
			const complete = notification.method === "item/completed";
			if (
				!("raw" in item) &&
				(item.type === "subAgentActivity" ||
					(item.type === "collabAgentToolCall" && item.tool !== "spawnAgent"))
			)
				break;
			// Conduit already stored the prompt when it admitted the input.
			if (item.type === "userMessage" && !("raw" in item)) break;
			if (
				(item.type === "agentMessage" || item.type === "plan") &&
				"text" in item
			) {
				if (complete) text(item.id, item.text, true);
				if (
					complete &&
					item.type === "agentMessage" &&
					item.delivery === "async" &&
					item.questions?.length &&
					!next.parts.some(
						(part) => part.kind === "tool" && part.itemId === item.id,
					)
				) {
					const questions = item.questions.map(({ title, options }) => ({
						question: title,
						header: "",
						options: (options ?? []).map((label) => ({ label })),
						multiSelect: false,
						custom: true,
					}));
					const part: ToolPart = {
						kind: "tool",
						id: `${state.messageId}:tool:${item.id}`,
						messageId: state.messageId,
						itemId: item.id,
						toolName: "AskUserQuestion",
						input: { tool: "AskUserQuestion", delivery: "async", questions },
						result: null,
						metadata: {},
						outcome: "succeeded",
						output: "",
						closed: true,
					};
					next.parts.push(part);
					emit(
						"tool.started",
						{
							messageId: state.messageId,
							partId: part.id,
							callId: item.id,
							toolName: part.toolName,
							input: part.input,
						},
						item.id,
					);
					emit("tool.completed", toolCompletion(part), item.id);
					emit(
						"question.asked",
						{
							id: item.id,
							sessionId: state.sessionId,
							toolUseId: item.id,
							providerId: state.providerId,
							delivery: "async",
							messageId: state.messageId,
							partId: part.id,
							questions,
						},
						item.id,
					);
				}
			} else if (item.type === "reasoning" && "summary" in item) {
				if (complete) {
					item.summary.forEach((value, index) => {
						thinking(item.id, "summary", index, value, true);
					});
					item.content.forEach((value, index) => {
						thinking(item.id, "content", index, value, true);
					});
					closeItem(item.id);
				}
			} else {
				let index = next.parts.findIndex(
					(part) => part.itemId === item.id && part.kind === "tool",
				);
				const previous = next.parts[index];
				const tool = toolForItem(
					item,
					previous?.kind === "tool" ? previous.output : "",
					state.sessionId,
				);
				if (index < 0) {
					index = next.parts.length;
					const id = `${state.messageId}:tool:${item.id}`;
					next.parts.push({
						kind: "tool",
						id,
						messageId: state.messageId,
						itemId: item.id,
						...tool,
						output: "",
						closed: false,
					});
					emit(
						"tool.started",
						{
							messageId: state.messageId,
							partId: id,
							callId: item.id,
							toolName: tool.toolName,
							input: tool.input,
							...(tool.background && { background: true }),
						},
						item.id,
					);
				}
				const part = next.parts[index];
				if (part?.kind !== "tool") break;
				if (!part.closed) next.parts[index] = { ...part, ...tool };
				if (tool.background || (!complete && tool.metadata["providerTaskId"])) {
					emit(
						"tool.running",
						{
							messageId: part.messageId,
							partId: part.id,
							input: tool.input,
							metadata: tool.metadata,
						},
						item.id,
					);
				} else if (complete) closeItem(item.id);
			}
			break;
		}
		case "thread/tokenUsage/updated": {
			const { total, last, modelContextWindow } =
				notification.params.tokenUsage;
			const before = next.tokenUsageBaseline;
			const input = Math.max(0, total.inputTokens - (before?.inputTokens ?? 0));
			const cacheRead = Math.max(
				0,
				total.cachedInputTokens - (before?.cachedInputTokens ?? 0),
			);
			const cacheWrite = Math.max(
				0,
				total.cacheWriteInputTokens - (before?.cacheWriteInputTokens ?? 0),
			);
			next = {
				...next,
				tokenUsageTotal: total,
				contextTokens: last.inputTokens,
				tokens: {
					input: Math.max(0, input - cacheRead - cacheWrite),
					output: Math.max(0, total.outputTokens - (before?.outputTokens ?? 0)),
					cacheRead,
					cacheWrite,
					reasoning: Math.max(
						0,
						total.reasoningOutputTokens - (before?.reasoningOutputTokens ?? 0),
					),
					...(modelContextWindow !== null
						? { contextWindow: modelContextWindow }
						: {}),
				},
			};
			break;
		}
	}
	return [next, events];
}

export function settleCodexItems(
	state: CodexItemState,
): readonly [CodexItemState, ProviderRuntimeEvent[]] {
	let next = state;
	const events: ProviderRuntimeEvent[] = [];
	const parts: ContentPart[] = [];
	for (const part of state.parts) {
		// A tool stays open past its turn: its own completion ends it, else its Run's end or the
		// Run Ledger does (82tn.45, ADR-0017 4). Closing it here would let a later goal turn's
		// snapshot report it completed.
		if (part.kind === "tool") {
			parts.push(part);
			// A terminal still running past its turn is background (ADR-0017 3); its process id
			// lets the Run Ledger delist it if Codex never reports its end.
			if (
				!part.closed &&
				part.toolName === "Bash" &&
				part.metadata["providerTaskId"] !== undefined
			) {
				const [updated, event] = codexRuntimeEvent(
					next,
					"tool.running",
					{ messageId: part.messageId, partId: part.id, background: true },
					part.itemId,
				);
				next = updated;
				events.push(event);
			}
			continue;
		}
		parts.push({ ...part, closed: true });
		if (part.closed || part.kind === "text") continue;
		const [updated, event] = codexRuntimeEvent(
			next,
			"thinking.end",
			{ messageId: part.messageId, partId: part.id },
			part.itemId,
		);
		next = updated;
		events.push(event);
	}
	return [{ ...next, parts }, events];
}

/**
 * Codex echoes a steer at its next model call, so what follows the echo answers
 * the steer. It starts a new message under the steer, as a Claude or Cursor reply
 * does; left in the earlier reply, it would read above the steer it answers.
 * Open tools stay with the message they started in.
 */
export function startCodexSteerReply(
	state: CodexItemState,
	steerMessageId: string,
	replyMessageId: string,
): readonly [CodexItemState, ProviderRuntimeEvent[]] {
	let next = state;
	const events: ProviderRuntimeEvent[] = [];
	const parts = state.parts.map((part) => {
		if (part.kind === "tool" || part.closed) return part;
		if (part.kind === "thinking") {
			const [updated, event] = codexRuntimeEvent(
				next,
				"thinking.end",
				{ messageId: part.messageId, partId: part.id },
				part.itemId,
			);
			next = updated;
			events.push(event);
		}
		return { ...part, closed: true };
	});
	const [items, created] = codexRuntimeEvent(
		{ ...next, parts, messageId: replyMessageId, parentId: steerMessageId },
		"message.created",
		{
			sessionId: state.sessionId,
			messageId: replyMessageId,
			role: "assistant",
			parentID: steerMessageId,
		},
	);
	return [items, [...events, created]];
}

export function codexRuntimeEvent<
	K extends Exclude<ProviderRuntimeEventType, "workspace.changed">,
>(
	state: CodexItemState,
	type: K,
	data: ProviderRuntimeEventPayloadMap[K],
	itemId?: string,
): readonly [CodexItemState, ProviderRuntimeEvent] {
	const sequence = state.sequence + 1;
	return [
		{ ...state, sequence },
		{
			eventId: `${state.messageId}:codex:${sequence}`,
			type,
			providerId: state.providerId,
			sessionId: state.sessionId,
			...(state.runId ? { runId: state.runId } : {}),
			turnId: state.turnId,
			providerRefs: {
				providerSessionId: state.threadId,
				providerMessageId: state.messageId,
				...(state.nativeTurnId ? { providerTurnId: state.nativeTurnId } : {}),
				...(itemId ? { providerToolUseId: itemId } : {}),
			},
			rawSource: { kind: "codex.app-server.translator" },
			createdAt: state.now,
			data,
		},
	];
}

/** A goal-held conduit turn can acquire several native IDs without text. */
export function recordCodexTurnRefs(state: CodexItemState, completed = false) {
	let next = state;
	const events: ProviderRuntimeEvent[] = [];
	for (const [messageId, role] of [
		[state.turnId, "user"],
		[state.messageId, "assistant"],
	] as const) {
		const [items, event] = codexRuntimeEvent(next, "message.created", {
			sessionId: state.sessionId,
			messageId,
			role,
			...(role === "assistant"
				? { parentID: state.parentId ?? state.turnId }
				: {}),
		});
		next = items;
		events.push({
			...event,
			providerRefs: { ...event.providerRefs, providerMessageId: messageId },
			metadata: {
				source: completed ? "codex.native-turn.completed" : "codex.native-turn",
			},
		});
	}
	return { items: next, events };
}

function codexMessageSnapshot(
	state: CodexItemState,
): ProviderRuntimeEventPayloadMap["message.snapshot"]["message"] {
	return {
		id: state.messageId,
		sessionID: state.sessionId,
		role: "assistant",
		parentID: state.parentId ?? state.turnId,
		parts: state.parts
			.filter((part) => part.messageId === state.messageId)
			.map((part) =>
				part.kind === "tool"
					? {
							id: part.id,
							type: "tool",
							tool: part.toolName,
							callID: part.itemId,
							state: {
								status: part.closed ? "completed" : "running",
								...(part.closed ? { outcome: part.outcome } : {}),
								input: part.input,
								...(part.fileChanges ? { fileChanges: part.fileChanges } : {}),
								output:
									typeof part.result === "string"
										? part.result
										: JSON.stringify(part.result),
								metadata: part.metadata,
							},
						}
					: { id: part.id, type: part.kind, text: part.text },
			),
	};
}
