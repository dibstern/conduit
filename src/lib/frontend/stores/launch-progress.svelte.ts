// A new-worktree launch's Git steps, streamed by draft before the session
// exists. The draft's pane reads them; nothing here renders.

import { Effect, Fiber, Stream } from "effect";
import { SvelteMap } from "svelte/reactivity";
import type { LaunchProgress } from "../../contracts/launch-progress.js";
import { getRuntime, runTransportEffect } from "../transport/runtime.js";
import { WsRpcClients } from "../transport/shared-client.js";
import { supervise } from "../transport/supervise.js";

/** Each draft's latest launch, kept until that draft launches again. */
export const launchProgress = new SvelteMap<string, LaunchProgress>();

type Watch = { live: boolean; fiber?: Fiber.Fiber<void, never> };
const watches = new Map<string, Watch>();

/** The final frame rides the control socket and can trail CreateSession's answer. */
const FINAL_FRAME_GRACE_MS = 5_000;

/** Show a frame unless it is older; true once the launch has finished. */
const showNewer = (draftId: string, progress: LaunchProgress) => {
	const shown = launchProgress.get(draftId);
	if (shown && shown.sequence >= progress.sequence) return false;
	launchProgress.set(draftId, progress);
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
 * a clean slate until it finishes. Call the returned release once the session
 * exists or CreateSession fails: the watch then ends shortly even if no final
 * frame arrives. A new watch for the same draft replaces the old one.
 */
export function watchLaunchProgress(
	draftId: string,
	launchId: string,
): () => void {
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
								if (watch.live && showNewer(draftId, progress))
									end(draftId, watch);
							}),
					),
				),
			),
		);
	});
	return () => {
		setTimeout(() => end(draftId, watch), FINAL_FRAME_GRACE_MS);
	};
}
