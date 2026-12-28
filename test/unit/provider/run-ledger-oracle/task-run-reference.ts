import type { Evidence } from "../../../../src/lib/provider/run-ledger/run-ledger-model.js";

// conduit-test-hyx7k.16 (8.3): what one Task Run should show, computed from the facts it was
// given. The run keeps every distinct fact it accepted and this fold sorts them by position, so
// neither the order they were delivered in nor a replay can matter. The ledger under test keeps
// no facts: it decides field by field, as each arrives.

type TaskKey = Extract<Evidence, { kind: "task_event" }>["key"];
type ListEntry = Extract<Evidence, { kind: "tasks_snapshot" }>["tasks"][number];
type RunEvent = Extract<Evidence, { kind: "task_event" }>["event"];

export interface RunFact {
	/** Where the fact stands among its runner's; absent for another runner's, which has no place. */
	readonly position?: number;
	/** When the ledger received it: the provider dates no pause. */
	readonly at: number;
	/** The evidence named the run by its id and could have opened it, so the run opened by then. */
	readonly dates: boolean;
	readonly says: RunEvent | ({ readonly tag: "listed" } & ListEntry);
}

export interface TaskRunRec {
	readonly key: TaskKey;
	readonly runnerId: string;
	readonly openedAt: number;
	readonly facts: RunFact[];
	/** The ledger's own verdicts, layered over the facts. */
	lost?: { readonly reason: "off list" | "process ended"; readonly at: number };
	checking?: { readonly at: number; readonly opened: number };
}

interface Said {
	readonly taskType?: string;
	readonly subagentType?: string;
	readonly description?: string;
	readonly ambient?: boolean;
	readonly toolCallId?: string;
}

export function foldTaskRun(run: TaskRunRec) {
	const placed = run.facts
		.flatMap((fact) =>
			fact.position === undefined ? [] : [{ ...fact, position: fact.position }],
		)
		.sort((a, b) => a.position - b.position);
	const said = placed.map(({ says }): Said => says);
	const last = <Name extends keyof Said>(name: Name) =>
		said
			.map((facts) => facts[name])
			.filter((value) => value !== undefined)
			.at(-1);
	const end = run.facts.find(({ says }) => says.tag === "ended");
	const closedAt = run.lost?.at ?? end?.at;
	const background = placed.find(
		({ says }) =>
			says.tag === "listed" || (says.tag !== "ended" && says.backgrounded),
	);
	const child = placed.find(
		({ dates, says }) =>
			dates && says.tag === "started" && says.parentTaskId !== undefined,
	);
	return {
		opened: Math.min(
			...placed.filter(({ dates }) => dates).map(({ position }) => position),
		),
		/** The end's place while the end itself closed the run, not a lost verdict before it. */
		endedAt: run.lost === undefined ? end?.position : undefined,
		open: closedAt === undefined,
		outcome:
			end?.says.tag === "ended"
				? end.says.outcome
				: run.lost && ("lost" as const),
		reason: end === undefined ? run.lost?.reason : undefined,
		taskType: last("taskType") ?? "",
		subagentType: last("subagentType"),
		description: last("description") ?? "",
		ambient: last("ambient") ?? false,
		backgroundedAt: background?.position,
		toolCallId: said.find(({ toolCallId }) => toolCallId !== undefined)
			?.toolCallId,
		child:
			child?.says.tag === "started" && child.says.parentTaskId !== undefined
				? { taskId: child.says.parentTaskId, position: child.position }
				: undefined,
		...pauses(placed, closedAt),
	};
}

/**
 * The time paused: the provider's latest total, plus each pause after it from one frame's arrival
 * to the next's. A pause still open when the run closed ends there, unless the end gives a total.
 */
function pauses(placed: readonly RunFact[], closedAt: number | undefined) {
	let total = 0;
	let since: number | undefined;
	const until = (at: number) => {
		if (since !== undefined) total += Math.max(0, at - since);
		since = undefined;
	};
	for (const { at, says } of placed) {
		if (says.tag !== "updated") continue;
		if (says.pausedMs !== undefined) total = says.pausedMs;
		if (says.paused === true) since ??= at;
		else if (says.paused === false && says.pausedMs === undefined) until(at);
		else if (says.paused === false) since = undefined;
	}
	if (closedAt !== undefined) until(closedAt);
	const end = placed.find(({ says }) => says.tag === "ended")?.says;
	if (end?.tag === "ended" && end.pausedMs !== undefined) total = end.pausedMs;
	return { pausedMs: total, pausedAt: since };
}
