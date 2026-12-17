import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { AttachmentSourceSchema } from "../../contracts/attachment-ref.js";
import type {
	ProviderRuntimeEvent,
	ProviderRuntimeRawSource,
} from "../../contracts/providers/provider-runtime-event.js";
import type { MessageSnapshotPayload } from "../../contracts/stored-event.js";
import type { Message } from "../../instance/sdk-types.js";
import type { AttachmentStore } from "../../persistence/attachment-store.js";
import { isRecord } from "../../utils.js";
import { conduitToolRefs } from "../conduit-tools.js";
import { mapToolName } from "./event-translator.js";
import { normalizeToolInput } from "./normalize-tool-input.js";
import { openCodeToolFileChanges } from "./opencode-tool-file-changes.js";

/** SSE and REST report the same summary; its identity owns the outcome. */
export function completedCompactionEvent(
	sessionId: string,
	message: {
		readonly id?: string;
		readonly role?: string;
		readonly summary?: unknown;
		readonly time?: { readonly completed?: number };
		readonly error?: unknown;
	},
	rawSource: ProviderRuntimeRawSource,
): ProviderRuntimeEvent | undefined {
	if (
		!message.id ||
		message.role !== "assistant" ||
		message.summary !== true ||
		typeof message.time?.completed !== "number" ||
		message.error != null
	)
		return undefined;
	return {
		eventId: `evt_opencode_compaction_${sessionId}_${message.id}`,
		type: "session.compaction",
		providerId: "opencode",
		sessionId,
		providerRefs: {
			providerSessionId: sessionId,
			providerMessageId: message.id,
		},
		rawSource,
		createdAt: message.time.completed,
		data: { sessionId, state: "completed", detail: "Context compacted" },
	};
}

/** OpenCode reads a text file into the prompt as a synthetic Read-tool preamble,
 *  then the decoded contents, then the file part, which is the attachment.
 *  Shown, the echo repeats the file as the user's own words. Other synthetic
 *  text (task results, compaction follow-ups) stays: it can be a whole message. */
export type FileReadEcho = "preamble" | "contents";

export function fileReadEcho(
	part: {
		readonly type?: string;
		readonly synthetic?: unknown;
		readonly text?: unknown;
	},
	previous: FileReadEcho | undefined,
): FileReadEcho | undefined {
	if (
		part.type !== "text" ||
		part.synthetic !== true ||
		typeof part.text !== "string"
	)
		return undefined;
	if (part.text.startsWith("Called the Read tool with the following input: "))
		return "preamble";
	return previous === "preamble" ? "contents" : undefined;
}

export function isSettled(message: Message | undefined): boolean {
	if (!message) return false;
	return message.role === "user"
		? (message.parts?.length ?? 0) > 0
		: message.time?.completed != null;
}

/** Resolve provider-native file URLs before SSE or REST translation. */
export function openCodeAttachmentSource(
	part: { readonly url?: unknown; readonly source?: unknown },
	attachments: Pick<AttachmentStore, "put">,
) {
	return Effect.gen(function* () {
		if (typeof part.url === "string" && part.url.startsWith("data:"))
			return yield* attachments.put(part.url);
		return yield* Schema.decodeUnknownEffect(AttachmentSourceSchema)(
			typeof part.url === "string" ? { url: part.url } : part.source,
		);
	});
}

/** Stable across REST object key order, while keeping part order significant. */
function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) => {
		if (item === null || typeof item !== "object" || Array.isArray(item))
			return item;
		return Object.fromEntries(
			Object.entries(item).sort(([left], [right]) => left.localeCompare(right)),
		);
	});
}

export function snapshotPayload(message: Message): MessageSnapshotPayload {
	// OpenCode's compaction part requests a summary; only the canonical outcome
	// is a transcript notice. Keeping this marker would create a second notice.
	let echo: FileReadEcho | undefined;
	const parts = (message.parts ?? [])
		.filter((part) => {
			echo = fileReadEcho(part, echo);
			return part.type !== "compaction" && echo === undefined;
		})
		.map((part) => {
			if (part.type !== "tool" || !isRecord(part["state"])) return part;
			// A tool's file attachments carry their bytes as data URLs, which are never stored.
			const { attachments: _attachments, ...state } = part["state"];
			const tool =
				typeof part["tool"] === "string" ? mapToolName(part["tool"]) : "";
			const input = normalizeToolInput(tool, state["input"]);
			const completed = state["status"] === "completed";
			const metadata = isRecord(state["metadata"])
				? state["metadata"]
				: undefined;
			const fileChanges = completed
				? openCodeToolFileChanges(input, metadata)
				: [];
			const { refs } = completed ? conduitToolRefs(tool, state["output"]) : {};
			return {
				...part,
				state: {
					...state,
					input,
					...(fileChanges.length > 0 ? { fileChanges } : {}),
					...(refs ? { metadata: { ...metadata, refs } } : {}),
				},
			};
		});
	// The digest predates the outcome, which only restates the status, so an
	// unchanged message keeps its digest and is not re-imported.
	const digest = createHash("sha256")
		.update(stableJson({ ...message, parts }))
		.digest("hex");
	return {
		messageId: message.id,
		digest,
		message: { ...message, parts: parts.map(withToolOutcome) },
	};
}

/** A settled tool part hands over its closed Tool Outcome (ADR-0017). */
function withToolOutcome<P extends { readonly type: string }>(part: P): P {
	if (part.type !== "tool" || !("state" in part) || !isRecord(part.state))
		return part;
	const status = part.state["status"];
	const outcome =
		status === "completed"
			? "succeeded"
			: status === "error"
				? "failed"
				: undefined;
	return outcome ? { ...part, state: { ...part.state, outcome } } : part;
}

/** A changed REST message gets a new event; identical content collides by id. */
export function synthesizeSnapshotEvent(
	sessionId: string,
	message: Message,
	supersedesEventId?: string,
): ProviderRuntimeEvent {
	const data = {
		...snapshotPayload(message),
		...(supersedesEventId ? { supersedesEventId } : {}),
	};
	const eventDigest = createHash("sha256")
		.update(stableJson(data))
		.digest("hex");
	return {
		eventId: `evt_opencode_snapshot_${message.id}_${eventDigest}`,
		type: "message.snapshot",
		providerId: "opencode",
		sessionId,
		providerRefs: { providerMessageId: message.id },
		rawSource: { kind: "opencode.rest", endpoint: "session.messages" },
		createdAt: message.time?.completed ?? message.time?.created ?? Date.now(),
		data,
	};
}
