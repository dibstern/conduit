// Daemon paths and startup seeds shared with layer construction.
//
// Pattern:
//   DaemonStateTag → Ref.Ref<DaemonState>
//   makeDaemonStateLive(overrides?) → Layer providing the Tag

import { Context, Effect, Layer, Ref } from "effect";
import type { DaemonConfig } from "../../../daemon/config-persistence.js";
import { DEFAULT_CONFIG_DIR } from "../../../env.js";

/** Project entry stored in daemon config. */
export type DaemonProject = DaemonConfig["projects"][number];

/** Provider instance configuration persisted in daemon.json. */
export type DaemonInstanceConfig = NonNullable<
	DaemonConfig["instances"]
>[number];

/** Daemon paths and project/instance seeds consumed at layer construction. */
export interface DaemonState {
	projects: DaemonProject[];
	instances: DaemonInstanceConfig[];
	configDir: string;
	socketPath: string;
}

/** Sensible defaults for a fresh daemon with no config. */
export function emptyDaemonState(): DaemonState {
	const configDir = DEFAULT_CONFIG_DIR;
	return {
		projects: [],
		instances: [],
		configDir,
		socketPath: `${configDir}/relay.sock`,
	};
}

/** Tag for the mutable DaemonState Ref in the Effect Context. */
export class DaemonStateTag extends Context.Service<
	DaemonStateTag,
	Ref.Ref<DaemonState>
>()("DaemonState") {}

/**
 * Create a Layer providing DaemonStateTag backed by a Ref.
 *
 * @param overrides - Partial overrides merged on top of `emptyDaemonState()`.
 *   Pass nothing for sensible defaults; pass fields to seed from config.
 */
export const makeDaemonStateLive = (
	overrides?: Partial<DaemonState>,
): Layer.Layer<DaemonStateTag> =>
	Layer.effect(
		DaemonStateTag,
		Effect.gen(function* () {
			const initial: DaemonState = {
				...emptyDaemonState(),
				...overrides,
			};
			return yield* Ref.make(initial);
		}),
	);
