import { dirname } from "node:path";
import { Context, Data, type Effect } from "effect";
import type { DaemonConfig } from "../../../daemon/config-persistence.js";
import { formatErrorDetail } from "../../../errors.js";

export type DaemonConfigSection = {
	readonly [K in keyof DaemonConfig]?: DaemonConfig[K] | undefined;
};

export class ConfigWriteError extends Data.TaggedError("ConfigWriteError")<{
	path: string;
	fields: readonly string[];
	cause: unknown;
}> {
	override get message(): string {
		return `Couldn't save daemon settings to ${this.path}: ${formatErrorDetail(this.cause)}. The save did not complete and the file was left as it was. Check that ${dirname(this.path)} is writable and that the file is valid daemon settings.`;
	}
}

export interface DaemonConfigFileShape {
	readonly save: (
		section: DaemonConfigSection,
	) => Effect.Effect<void, ConfigWriteError>;
}

export class DaemonConfigFile extends Context.Service<
	DaemonConfigFile,
	DaemonConfigFileShape
>()("DaemonConfigFile") {}
