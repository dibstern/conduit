// Every root's Task Runs as this browser holds them: the viewed session's, from its own
// SubscribeRootTasks stream, and each listed root's, from its connection's session list. Nothing
// else in the browser knows what a run's state is.

import { Effect, Fiber, Stream } from "effect";
import type { RootTaskRun } from "../../contracts/root-tasks.js";
import { applyRootEnvelope, type HeldRoot, runsOf } from "../../root-tasks.js";
import { getRuntime, runTransportEffect } from "../transport/runtime.js";
import { sessionSubscription } from "../transport/session-subscription.svelte.js";
import { WsRpcClients } from "../transport/shared-client.js";
import { supervise } from "../transport/supervise.js";
import {
	localId,
	machineFor,
	projectSockets,
	rootChange,
	sessionRef,
} from "./environment-session.svelte.js";

let opened = $state.raw<HeldRoot | undefined>();

const names = (root: HeldRoot, sessionId: string) =>
	root.rootId === sessionId || sessionId in root.statuses;

/**
 * The root of `sessionId`: the opened one once its stream has spoken, otherwise the session list's.
 * Every surface reads through here, so no two of them can show different copies.
 */
export function heldRoot(sessionId: string): HeldRoot | undefined {
	if (opened && names(opened, sessionId)) return opened;
	const ref = sessionRef(sessionId);
	const listed = (ref ? machineFor(ref) : sessionSubscription)?.roots;
	return (
		listed?.get(sessionId) ??
		[...(listed?.values() ?? [])].find((root) => names(root, sessionId))
	);
}

/** The runs of `sessionId` and everything under it, in the order they opened. */
export const sessionRuns = (sessionId: string): RootTaskRun[] =>
	runsOf(heldRoot(sessionId), sessionId);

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
 * What the old view's stream said goes with it, so nothing stale outlives its feed.
 */
export function viewRootTasks(project: string, sessionId: string | null): void {
	if (viewed?.project === project && viewed.sessionId === sessionId) return;
	opened = undefined;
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
				if (isCurrent())
					opened = applyRootEnvelope(opened, rootChange(sessionId, envelope));
			}),
		),
	);
}
