import type { Options as SDKOptions } from "@anthropic-ai/claude-agent-sdk";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { Data, Effect, Schema } from "effect";
import { claudeEffortOptions } from "../../../provider/claude/claude-query-options.js";
import { makeClaudeQueryProcesses } from "../../../provider/claude/claude-query-processes.js";
import {
	type ClaudeConfigDir,
	makeClaudeSdkEnv,
} from "../../../provider/claude/claude-sdk-env.js";

export type ClaudeOneShotQueryFactory = (params: {
	readonly prompt: string;
	readonly options?: SDKOptions;
}) => AsyncIterable<unknown>;

export class ClaudeOneShotFailure extends Data.TaggedError(
	"ClaudeOneShotFailure",
)<{
	readonly reason: "query" | "empty" | "schema";
	readonly cause?: unknown;
}> {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function extractTextContent(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];

	const texts: string[] = [];
	for (const block of content) {
		if (typeof block === "string") {
			texts.push(block);
			continue;
		}
		if (!isRecord(block)) continue;
		const text = block["text"];
		if (typeof text === "string") {
			texts.push(text);
		}
	}
	return texts;
}

function extractAssistantMessageText(
	message: Record<string, unknown>,
): string[] {
	const sdkMessage = message["message"];
	if (!isRecord(sdkMessage)) return [];
	return extractTextContent(sdkMessage["content"]);
}

function extractStreamEventText(event: unknown): string | undefined {
	if (!isRecord(event)) return undefined;
	if (event["type"] === "content_block_delta") {
		const delta = event["delta"];
		if (!isRecord(delta)) return undefined;
		const text = delta["text"];
		return typeof text === "string" ? text : undefined;
	}
	if (event["type"] === "content_block_start") {
		const contentBlock = event["content_block"];
		if (!isRecord(contentBlock)) return undefined;
		const text = contentBlock["text"];
		return typeof text === "string" ? text : undefined;
	}
	return undefined;
}

async function collectGeneratedText(
	query: AsyncIterable<unknown>,
): Promise<string | undefined> {
	const assistantTexts: string[] = [];
	const partialTexts: string[] = [];
	const resultTexts: string[] = [];

	for await (const message of query) {
		if (!isRecord(message)) continue;

		switch (message["type"]) {
			case "assistant":
				assistantTexts.push(...extractAssistantMessageText(message));
				break;
			case "stream_event": {
				const text = extractStreamEventText(message["event"]);
				if (text) partialTexts.push(text);
				break;
			}
			case "result": {
				const result = message["result"];
				const subtype = message["subtype"];
				if (
					message["is_error"] === true ||
					(typeof subtype === "string" && subtype.startsWith("error_"))
				) {
					const errors = message["errors"];
					const errorText = Array.isArray(errors)
						? errors
								.filter((error): error is string => typeof error === "string")
								.join("\n")
						: "";
					throw new ClaudeOneShotFailure({
						reason: "query",
						cause: new Error(
							errorText ||
								(typeof result === "string" ? result : "") ||
								`Claude returned ${String(subtype ?? "an error")}`,
						),
					});
				}
				if (typeof result === "string") resultTexts.push(result);
				break;
			}
		}
	}

	const assistantText = assistantTexts.join("\n").trim();
	if (assistantText) return assistantText;

	const resultText = resultTexts.join("\n").trim();
	if (resultText) return resultText;

	const partialText = partialTexts.join("").trim();
	return partialText || undefined;
}

/** Callers own their prompt, model, timeout and failure policy. */
export const makeClaudeOneShot = (options: {
	readonly configDir: ClaudeConfigDir;
	readonly accountEnv?: Readonly<Record<string, string>>;
	readonly cwd: string;
	readonly systemPrompt: string;
	readonly onStderr?: (data: string) => void;
	readonly queryFactory?: ClaudeOneShotQueryFactory;
	readonly isolation?: Pick<
		SDKOptions,
		"settingSources" | "strictMcpConfig" | "mcpServers"
	>;
}) => {
	const queryFactory = options.queryFactory ?? ((params) => sdkQuery(params));
	return {
		ask: <A, I>(
			prompt: string,
			schema: Schema.Codec<A, I>,
			model: string,
			effort = "",
		) =>
			Effect.gen(function* () {
				const abortController = new AbortController();
				const processes = makeClaudeQueryProcesses({
					killProcessGroup: true,
					stderr: options.onStderr,
				});
				const text = yield* Effect.tryPromise({
					try: () =>
						collectGeneratedText(
							queryFactory({
								prompt,
								options: {
									cwd: options.cwd,
									// Skip startup telemetry and update traffic for these short calls.
									env: {
										...makeClaudeSdkEnv(options),
										CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
									},
									model,
									...(effort ? {} : { thinking: { type: "disabled" } }),
									...claudeEffortOptions(effort),
									// Keep user hooks, CLAUDE.md and output styles out of this query.
									systemPrompt: options.systemPrompt,
									settings: {
										disableAllHooks: true,
										outputStyle: "default",
										claudeMdExcludes: ["**"],
									},
									settingsDelivery: "initialize",
									...options.isolation,
									persistSession: false,
									enableFileCheckpointing: false,
									maxTurns: 1,
									allowedTools: [],
									tools: [],
									abortController,
									spawnClaudeCodeProcess: processes.spawnClaudeCodeProcess,
									...(options.onStderr === undefined
										? {}
										: { stderr: options.onStderr }),
								},
							}),
						),
					catch: (cause) =>
						cause instanceof ClaudeOneShotFailure
							? cause
							: new ClaudeOneShotFailure({ reason: "query", cause }),
				}).pipe(
					Effect.ensuring(
						Effect.gen(function* () {
							if (!abortController.signal.aborted) abortController.abort();
							yield* Effect.tryPromise({
								try: processes.stop,
								catch: (cause) =>
									new ClaudeOneShotFailure({ reason: "query", cause }),
							}).pipe(Effect.orDie);
						}),
					),
				);
				if (!text) {
					return yield* new ClaudeOneShotFailure({ reason: "empty" });
				}
				return yield* Schema.decodeUnknownEffect(schema)(text).pipe(
					// Preserve plain-text replies; structured schemas decode JSON internally.
					Effect.catch(() =>
						Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text),
					),
					Effect.mapError(
						(cause) => new ClaudeOneShotFailure({ reason: "schema", cause }),
					),
				);
			}),
	};
};
