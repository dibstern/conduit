import { Context, Effect, Layer } from "effect";
import type { DaemonLifecycleContext } from "../../../daemon/daemon-lifecycle.js";

export class DaemonLifecycleContextTag extends Context.Service<
	DaemonLifecycleContextTag,
	DaemonLifecycleContext
>()("DaemonLifecycleContext") {}

export const makeDaemonLifecycleContext = (
	socketPath: string,
): DaemonLifecycleContext => ({
	httpServer: null,
	upgradeServer: null,
	onboardingServer: null,
	mainPort: 0,
	onboardingPort: null,
	clientCount: 0,
	socketPath,
	router: null,
});

export const DaemonLifecycleContextLive = (socketPath: string) =>
	Layer.effect(
		DaemonLifecycleContextTag,
		Effect.sync(() => makeDaemonLifecycleContext(socketPath)),
	);
