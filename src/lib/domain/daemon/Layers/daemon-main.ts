// Daemon entry exports: the static-dir resolver, the daemon handle and lifecycle errors.

import { Data } from "effect";
import { OpenCodeUnavailableError } from "../Services/opencode-smart-default.js";

export { resolveDefaultStaticDir } from "../Services/daemon-static-dir.js";
export { OpenCodeUnavailableError };

export {
	DaemonHandleTag,
	type EffectDaemonHandle,
} from "../Services/daemon-handle.js";

export class DaemonLifecycleContextUnavailableError extends Data.TaggedError(
	"DaemonLifecycleContextUnavailableError",
)<{
	readonly operation: string;
}> {
	override get message(): string {
		return "Daemon lifecycle context is not available before the daemon Layer has started";
	}
}
