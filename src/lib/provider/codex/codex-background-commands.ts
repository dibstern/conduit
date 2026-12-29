import type { ProviderRuntimeEventPayloadMap } from "../../contracts/providers/provider-runtime-event.js";
import type {
	CommandExecutionItemSchema,
	KnownNotification,
	ThreadBackgroundTerminalsListResponseSchema,
} from "./app-server/protocol.js";

type TaskRunEvidence = ProviderRuntimeEventPayloadMap["evidence.task_event"];

/** A main thread command Codex has started and not ended, as its own frames said. */
export interface UnfinishedCommand {
	readonly key: { readonly taskId: string; readonly runId: string };
	readonly turnId: string;
	readonly command: string;
	readonly cwd: string;
	/** Epoch ms when the runner read its start. */
	readonly startedAt: number;
	/** Its turn completed without it. Only then is it a Task Run. */
	readonly outlived: boolean;
}

/** A turn's end is the first frame to show that its unfinished commands run in the background. */
function outliveTurn(
	commands: Map<string, UnfinishedCommand>,
	turnId: string,
): TaskRunEvidence[] {
	return [...commands].flatMap(([itemId, command]) => {
		if (command.outlived || command.turnId !== turnId) return [];
		commands.set(itemId, { ...command, outlived: true });
		return {
			label: "",
			key: command.key,
			event: {
				tag: "started",
				taskType: "local_bash",
				description: command.command,
				backgrounded: true,
				ambient: false,
				toolCallId: itemId,
				cwd: command.cwd,
			},
		};
	});
}

function endCommand(
	commands: Map<string, UnfinishedCommand>,
	{ id, status, exitCode }: typeof CommandExecutionItemSchema.Type,
): TaskRunEvidence[] {
	const held = commands.get(id);
	commands.delete(id);
	if (!held?.outlived) return [];
	const outcome = status === "completed" && !exitCode ? "completed" : "failed";
	return [{ label: "", key: held.key, event: { tag: "ended", outcome } }];
}

/** Codex's list as tasks, each keyed as its command's frames key it. */
export const listedCommands = (
	commands: ReadonlyMap<string, UnfinishedCommand>,
	terminals: typeof ThreadBackgroundTerminalsListResponseSchema.Type.data,
	now: number,
) =>
	terminals.map(({ itemId, processId, command }) => ({
		key: { taskId: processId, runId: itemId },
		taskType: "local_bash",
		description: command,
		ambient: false,
		firstSeenAt: commands.get(itemId)?.startedAt ?? now,
	}));

/** The listed commands that are Task Runs: Codex also lists one whose turn still runs. */
export const outlivedCommands = (
	commands: ReadonlyMap<string, UnfinishedCommand>,
	listed: ReturnType<typeof listedCommands>,
) => listed.filter(({ key }) => commands.get(key.runId)?.outlived);

/**
 * 8.3 (hyx7k.12): the Task Run facts one main thread frame reports, by its command's process id and
 * item id. Codex lists a command while its turn still runs, so its list cannot say it is in the
 * background. A command that ends in its own turn never was, and reports nothing.
 */
export function readCommandFrame(
	commands: Map<string, UnfinishedCommand>,
	frame: KnownNotification,
	at: number,
): TaskRunEvidence[] {
	if (frame.method === "turn/completed")
		return outliveTurn(commands, frame.params.turn.id);
	if (frame.method !== "item/started" && frame.method !== "item/completed")
		return [];
	const { item, turnId } = frame.params;
	if (item.type !== "commandExecution" || "raw" in item) return [];
	if (frame.method === "item/completed") return endCommand(commands, item);
	if (item.processId && !commands.has(item.id))
		commands.set(item.id, {
			key: { taskId: item.processId, runId: item.id },
			turnId,
			command: item.command,
			cwd: item.cwd,
			startedAt: at,
			outlived: false,
		});
	return [];
}
