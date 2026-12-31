import { Effect } from "effect";
import { DEFAULT_CONFIG_DIR } from "../../env.js";
import { declaredConduitTools } from "../conduit-tools.js";
import type {
	RunnerLaunch,
	RunnerLaunchCallbacks,
} from "../runner/runner-host.js";
import { makeCodexSessionRunner } from "./codex-runner-payload.js";

export const makeCodexRunnerLaunch = (
	callbacks: RunnerLaunchCallbacks,
): Effect.Effect<RunnerLaunch> => {
	let resumeSessionId: string | undefined;
	let environment: Readonly<Record<string, string | undefined>> = process.env;
	return Effect.succeed({
		// Stop tasks terminates a background terminal (82tn.32.28).
		capabilities: { stopsTasks: true },
		makeRunner: (config, emit) =>
			makeCodexSessionRunner(
				{
					workspaceRoot: config.workspaceRoot,
					daemonConfigDir: config.daemonConfigDir ?? DEFAULT_CONFIG_DIR,
					environment: () => environment,
					onAbandonedRun: (inputId) => callbacks.retireAfterCommand?.(inputId),
					queryStarted: callbacks.queryStarted,
					queryEnded: callbacks.queryEnded,
					tasks: callbacks.tasks,
					markServer: callbacks.markServer,
					// Read once, at the runner's start: only threads it starts declare the tools.
					conduitTools: declaredConduitTools(config),
					callConduitTool: callbacks.callConduitTool,
				},
				emit,
				callbacks.turnStateChanged,
			),
		upgradeState: () => ({ ...(resumeSessionId ? { resumeSessionId } : {}) }),
		acceptCommand: (command) => {
			if (command.type === "send-turn")
				environment = command.shellEnv ?? process.env;
		},
		executeEffect: (runner, command) =>
			Effect.gen(function* () {
				const result = yield* runner.executeNativeEffect(command);
				resumeSessionId =
					(yield* runner.getResumeSessionIdEffect?.(callbacks.sessionId) ??
						Effect.succeed(undefined)) ?? undefined;
				callbacks.stateChanged();
				return result;
			}),
	});
};
