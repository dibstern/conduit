// A new-worktree launch's Git steps, streamed by draft before the session
// exists and kept under the session once it does, so its launch rail can
// still show them. Nothing here renders.

import { Effect, Fiber, Stream } from "effect";
import { SvelteMap } from "svelte/reactivity";
import type { LaunchProgress } from "../../contracts/launch-progress.js";
import { getRuntime, runTransportEffect } from "../transport/runtime.js";
import { WsRpcClients } from "../transport/shared-client.js";
import { supervise } from "../transport/supervise.js";

/** Each draft's latest launch, kept until that draft launches again, and each launched session's. */
export const launchProgress = new SvelteMap<string, LaunchProgress>();

type Watch = {
	live: boolean;
	fiber?: Fiber.Fiber<void, never>;
	sessionId?: string;
};
const watches = new Map<string, Watch>();

/** A refused create can still trail a frame over the control socket. */
const FINAL_FRAME_GRACE_MS = 5_000;

/** Show a frame unless it is older; true once the launch has finished. */
const showNewer = (draftId: string, watch: Watch, progress: LaunchProgress) => {
	const shown = launchProgress.get(draftId);
	if (shown && shown.sequence >= progress.sequence) return false;
	launchProgress.set(draftId, progress);
	if (watch.sessionId) launchProgress.set(watch.sessionId, progress);
	return progress.phase !== "running";
};

const end = (draftId: string, watch: Watch | undefined) => {
	if (!watch?.live) return;
	watch.live = false;
	if (watches.get(draftId) === watch) watches.delete(draftId);
	if (watch.fiber)
		void runTransportEffect(Fiber.interrupt(watch.fiber)).catch(
			() => undefined,
		);
};

/**
 * Follow one launch attempt, named by the launchId sent on CreateSession, from
 * a clean slate until it finishes. Call the returned release with the session
 * once it exists, which keeps the watch until the preparing session's final
 * frame, and bare once CreateSession answers: with no session made, the watch
 * then ends shortly even if no final frame arrives. A new watch for the same
 * draft replaces the old one.
 */
export function watchLaunchProgress(
	draftId: string,
	launchId: string,
): (sessionId?: string) => void {
	end(draftId, watches.get(draftId));
	launchProgress.delete(draftId);
	const watch: Watch = { live: true };
	watches.set(draftId, watch);
	void getRuntime().then((runtime) => {
		if (!watch.live) return;
		watch.fiber = runtime.runFork(
			Effect.flatMap(WsRpcClients, (clients) =>
				Effect.flatMap(clients.forProject(""), ({ subscriptions }) =>
					Stream.runForEach(
						supervise(
							Stream.suspend(() => subscriptions.launchProgress(launchId)),
							() => undefined,
						),
						(progress) =>
							Effect.sync(() => {
								if (watch.live && showNewer(draftId, watch, progress))
									end(draftId, watch);
							}),
					),
				),
			),
		);
	});
	return (sessionId) => {
		if (!sessionId) {
			if (!watch.sessionId)
				setTimeout(() => end(draftId, watch), FINAL_FRAME_GRACE_MS);
			return;
		}
		watch.sessionId = sessionId;
		// The final frame often lands first, so the session takes what is shown.
		const shown = launchProgress.get(draftId);
		if (shown) launchProgress.set(sessionId, shown);
	};
}
