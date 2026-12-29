// The viewed session's Task Runs (hyx7k.5), fed by its SubscribeRootTasks stream: the last root
// message, held as the shared module holds it. Nothing else in the browser knows what a run's state is.

import { Effect, Fiber, Stream } from "effect";
import type { RootTasksEnvelope } from "../../contracts/ws-rpc.js";
import { applyRootMessage, type HeldRoot } from "../../root-tasks.js";
import { getRuntime, runTransportEffect } from "../transport/runtime.js";
import { WsRpcClients } from "../transport/shared-client.js";
import { supervise } from "../transport/supervise.js";
import { localId, projectSockets } from "./environment-session.svelte.js";

let held = $state.raw<HeldRoot | undefined>();
export const rootTasks = {
	get held() {
		return held;
	},
};

/** What is held once `envelope` has been read; an empty snapshot is of a root that is gone. */
function afterEnvelope(
	before: HeldRoot | undefined,
	envelope: RootTasksEnvelope,
): HeldRoot | undefined {
	switch (envelope._tag) {
		case "snapshot":
			return envelope.rows.length === 0
				? undefined
				: envelope.rows.reduce<HeldRoot | undefined>(applyRootMessage, before);
		case "upsert":
			return applyRootMessage(before, envelope.item);
		case "remove":
			return undefined;
		default:
			return before;
	}
}

/** The root messages of `sessionId`, across disconnects. */
const rootMessages = (project: string, sessionId: string) =>
	Stream.unwrap(
		Effect.gen(function* () {
			const clients = yield* WsRpcClients;
			const { subscriptions } = yield* projectSockets(clients, project);
			return supervise(
				Stream.suspend(() =>
					subscriptions.rootTasks({ sessionId: localId(sessionId) }),
				),
				() => undefined,
			);
		}),
	);

let viewed: { project: string; sessionId: string | null } | null = null;
let generation = 0;
let fiber: Fiber.Fiber<void, never> | null = null;

/**
 * Follow the runtime root of `sessionId`, an explicit argument rather than the ambient selection.
 * What is held stays until the new view's first message, since a child session shares its root's
 * runs; `null` or another project lets go of it at once.
 */
export function viewRootTasks(project: string, sessionId: string | null): void {
	if (viewed?.project === project && viewed.sessionId === sessionId) return;
	if (sessionId === null || viewed?.project !== project) held = undefined;
	viewed = { project, sessionId };
	const current = ++generation;
	const old = fiber;
	fiber = null;
	void follow(project, sessionId, () => current === generation, old);
}

async function follow(
	project: string,
	sessionId: string | null,
	isCurrent: () => boolean,
	old: typeof fiber,
): Promise<void> {
	if (old)
		await runTransportEffect(Fiber.interrupt(old)).catch(() => undefined);
	if (sessionId === null) return;
	const runtime = await getRuntime();
	if (!isCurrent()) return;
	fiber = runtime.runFork(
		Stream.runForEach(rootMessages(project, sessionId), (envelope) =>
			Effect.sync(() => {
				if (isCurrent()) held = afterEnvelope(held, envelope);
			}),
		),
	);
}
