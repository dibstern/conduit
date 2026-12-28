import { Effect, Layer, Option } from "effect";
import type { DaemonTurns } from "../../src/lib/domain/daemon/Services/daemon-turns.js";
import {
	attachProviderTurnsLive,
	type ProviderTurnParts,
	type ProviderTurnServiceTag,
	ProviderTurns,
	ProviderTurnsLive,
} from "../../src/lib/domain/project-services/Services/provider-turn-service.js";
import {
	SessionEventBusLive,
	SessionEventBusTag,
} from "../../src/lib/domain/project-services/Services/session-event-bus.js";
import { DaemonTurnsOrOwn } from "./daemon-turns.js";

/** The daemon's turn service when the test provides one; otherwise its own. */
export const ProviderTurnsOrOwn = Layer.unwrap(
	Effect.map(Effect.serviceOption(ProviderTurns), (shared) =>
		Option.isSome(shared)
			? Layer.succeed(ProviderTurns, shared.value)
			: ProviderTurnsLive,
	),
);

/** The test's session event bus when it provides one; otherwise its own. */
const SessionEventBusOrOwn = Layer.unwrap(
	Effect.map(Effect.serviceOption(SessionEventBusTag), (shared) =>
		Option.isSome(shared)
			? Layer.succeed(SessionEventBusTag, shared.value)
			: SessionEventBusLive,
	),
);

/** A project's turn service over the daemon's turns, or the test's own when it has no daemon. */
export const ProviderTurnServiceLive: Layer.Layer<
	ProviderTurnServiceTag,
	never,
	Exclude<ProviderTurnParts, DaemonTurns | SessionEventBusTag>
> = attachProviderTurnsLive.pipe(
	Layer.provide(ProviderTurnsOrOwn),
	Layer.provide(DaemonTurnsOrOwn),
	Layer.provide(SessionEventBusOrOwn),
);
