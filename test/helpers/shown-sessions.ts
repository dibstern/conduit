import { Effect, Stream } from "effect";
import type { RootMessage } from "../../src/lib/contracts/root-tasks.js";
import type { ShellEnvelope } from "../../src/lib/contracts/ws-rpc.js";
import {
	activeTasks,
	applyListedRoots,
	applyRootEnvelope,
	type HeldRoot,
	keepListedRoots,
	type ListedRoots,
	runsOf,
	sessionIndicator,
} from "../../src/lib/root-tasks.js";
import type { SessionInfo } from "../../src/lib/shared-types.js";
import type { ProcessBrowser } from "./process-harness.js";

/** The session's root as the session list last sent it, from a browser's recorded frames. */
export const listedRoot = (
	frames: readonly { readonly message: Record<string, unknown> }[],
	sessionId: string,
): HeldRoot | undefined => {
	const roots = frames.reduce<ListedRoots>(
		(held, { message }) =>
			message["type"] === "shell" && message["_tag"] === "roots"
				? applyListedRoots(held, message["roots"] as RootMessage[])
				: held,
		new Map(),
	);
	return rootHolding(roots, sessionId);
};

/** The session's root as its own stream first sends it, open and ended runs both. */
export const readRoot = async (
	{ rpc }: Pick<ProcessBrowser, "rpc">,
	sessionId: string,
): Promise<HeldRoot | undefined> => {
	const [envelope] = await Effect.runPromise(
		rpc
			.SubscribeRootTasks({ sessionId })
			.pipe(Stream.take(1), Stream.runCollect, Effect.timeout("5 seconds")),
	);
	return envelope && applyRootEnvelope(undefined, envelope);
};

const rootHolding = (roots: ListedRoots, sessionId: string) =>
	[...roots.values()].find(({ statuses }) => sessionId in statuses);

/**
 * What a browser that opened none of them shows for each session: its row joined with its root's
 * message by the shared module. Returns the sessions whose joined state the envelope moved.
 */
export function shownSessions() {
	let roots: ListedRoots = new Map();
	const rows = new Map<string, SessionInfo>();
	const last = new Map<string, string>();
	const shown = (id: string) => {
		const row = rows.get(id);
		const held = rootHolding(roots, id);
		const tasks = activeTasks(runsOf(held, id)).map((run) => ({
			...run,
			id: run.key.taskId,
		}));
		return {
			...row,
			id,
			...(row && { attention: sessionIndicator(row, held) }),
			/** The root message's word for the session; absent until one names it. */
			background: held?.statuses[id],
			tasks: tasks.filter(({ checking }) => !checking),
			checkingTasks: tasks.filter(({ checking }) => checking),
		};
	};
	return (envelope: ShellEnvelope) => {
		switch (envelope._tag) {
			case "snapshot":
				for (const row of envelope.rows) rows.set(row.id, row);
				break;
			case "upsert":
				rows.set(envelope.item.id, envelope.item);
				break;
			case "remove":
				rows.delete(envelope.id);
				roots = keepListedRoots(roots, (rootId) => rootId !== envelope.id);
				break;
			case "roots":
				roots = applyListedRoots(roots, envelope.roots);
				break;
			default:
				return [];
		}
		const ids = new Set([
			...rows.keys(),
			...[...roots.values()].flatMap(({ statuses }) => Object.keys(statuses)),
		]);
		return [...ids].map(shown).filter((session) => {
			const next = JSON.stringify(session);
			const moved = last.get(session.id) !== next;
			last.set(session.id, next);
			return moved;
		});
	};
}
