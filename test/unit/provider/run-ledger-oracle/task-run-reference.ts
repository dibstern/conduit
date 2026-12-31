import type { Evidence } from "../../../../src/lib/provider/run-ledger/run-ledger-model.js";

// conduit-test-hyx7k.16 (8.3): what one Task Run should show, folded from the facts it was given in
// the order they arrived. The ledger under test keeps no facts: it decides as each one arrives.

type TaskKey = Extract<Evidence, { kind: "task_event" }>["key"];
type ListEntry = Extract<Evidence, { kind: "tasks_snapshot" }>["tasks"][number];
type RunEvent = Extract<Evidence, { kind: "task_event" }>["event"];

export interface RunFact {
	/** When the ledger received it: the provider dates no pause. */
	readonly at: number;
	/** From the run's own runner, not retired, at any query; otherwise only an outcome counts. */
	readonly own: boolean;
	/** The run its start's parent task named when the start came. */
	readonly parent?: TaskKey | undefined;
	readonly says:
		| RunEvent
		| ({ readonly tag: "listed" } & ListEntry)
		/** hyx7k.7: a person's Stop reached it while it was open. */
		| { readonly tag: "stopping" }
		/** The ledger's own verdict. */
		| {
				readonly tag: "lost";
				readonly reason:
					| "off list"
					| "process ended"
					| "Run ended"
					| "stop unconfirmed"
					/** hyx7k.8: its process went because Conduit asked it to. */
					| "runner exited idle"
					| "Conduit ended the process";
				/** hyx7k.8: the query it was on when its process went. */
				readonly query?: string;
				/**
				 * hyx7k.15: a Stop's end reached what waited for it, so it is stopped, which is final. So is
				 * one a person had stopped, unless nothing confirmed that in time (hyx7k.7).
				 */
				readonly stopped?: boolean;
				/** hyx7k.9: nobody asked its process to go: the agent is owed word of it, as work or not. */
				readonly owed?: { readonly work: boolean };
		  };
}

export interface TaskRunRec {
	readonly key: TaskKey;
	readonly runnerId: string;
	readonly openedAt: number;
	/** 3.4: how many issues came before it. */
	readonly issued: number;
	readonly facts: RunFact[];
	checking?: { readonly at: number; readonly opened: number };
	/** hyx7k.7: when its Stop goes unconfirmed. */
	stopBy?: { readonly at: number; readonly opened: number };
	/** hyx7k.9: its session ended, so the agent is owed nothing. */
	forgotten?: boolean;
}

interface Said {
	readonly taskType?: string;
	readonly subagentType?: string;
	readonly description?: string;
	readonly ambient?: boolean;
}

export function foldTaskRun({ facts }: TaskRunRec) {
	const own = facts.filter((fact) => fact.own).map(({ says }) => says);
	const described = own.map(
		(says): Said =>
			says.tag === "lost" || says.tag === "stopping" ? {} : says,
	);
	const last = <Name extends keyof Said>(name: Name) =>
		described
			.map((said) => said[name])
			.filter((value) => value !== undefined)
			.at(-1);
	const said = facts.map(({ says }) => says);
	const lost = said.find((says) => says.tag === "lost");
	const end = lost?.stopped
		? undefined
		: said.find((says) => says.tag === "ended");
	const open = end === undefined && lost === undefined;
	// hyx7k.7: only an open run is asked to stop, so whatever ended it came after.
	const asked = said.some((says) => says.tag === "stopping");
	return {
		open,
		stopping: open && asked,
		outcome:
			// Codex reports a command it terminated as failed.
			(asked && end?.outcome === "failed"
				? ("stopped" as const)
				: end?.outcome) ??
			(lost && (lost.stopped ? ("stopped" as const) : ("lost" as const))),
		reason: end === undefined ? lost?.reason : undefined,
		query: lost?.query,
		/** F7: a real outcome says what became of it, so nothing is owed. */
		owed: end === undefined ? lost?.owed : undefined,
		taskType: last("taskType") ?? "",
		subagentType: last("subagentType"),
		description: last("description") ?? "",
		ambient: last("ambient") ?? false,
		backgrounded: own.some(
			(says) =>
				says.tag === "listed" ||
				((says.tag === "started" || says.tag === "updated") &&
					says.backgrounded === true),
		),
		toolCallId: own
			.flatMap((says) => (says.tag === "started" ? [says.toolCallId] : []))
			.find((id) => id !== undefined),
		/** hyx7k.12: the directory its first start to name one ran in. */
		cwd: own
			.flatMap((says) => (says.tag === "started" ? [says.cwd] : []))
			.find((cwd) => cwd !== undefined),
		/** hyx7k.15: what a start first said waits for it. */
		awaitedBy: own
			.flatMap((says) => (says.tag === "started" ? [says.awaitedBy] : []))
			.find((waiter) => waiter !== undefined),
		parent: facts.find(({ parent }) => parent !== undefined)?.parent,
		...pauses(facts),
	};
}

/**
 * The time paused: the provider's latest total, plus each pause after it from one frame's arrival
 * to the next's. Only an open run pauses, and whatever closes it ends its pause.
 */
function pauses(facts: readonly RunFact[]) {
	let total: number | undefined;
	let since: number | undefined;
	let open = true;
	for (const { at, own, says } of facts) {
		const closes = says.tag === "ended" || says.tag === "lost";
		const resumes = says.tag === "updated" && says.paused === false;
		if (since !== undefined && (closes || resumes)) {
			total = (total ?? 0) + at - since;
			since = undefined;
		}
		if (closes) open = false;
		if (open && says.tag === "updated" && says.paused) since ??= at;
		if (own && "pausedMs" in says) total = says.pausedMs ?? total;
	}
	return { pausedMs: total, pausedAt: since };
}
