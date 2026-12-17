// Each keep-awake child owns a scope attached to the daemon's layer scope.
// DaemonSettings owns whether keep-awake is on and which command it runs; this
// layer owns only the running child, which follows settings inside their
// update lock: a new command is tried before the save, on and off act after it.

import {
	Context,
	Effect,
	Exit,
	Layer,
	Option,
	type PlatformError,
	Ref,
	Result,
	Scope,
	Semaphore,
	Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
	formatKeepAwakeCommand,
	type KeepAwakeOptions,
	resolveKeepAwakeCommand,
} from "../../../daemon/keep-awake.js";
import * as Failure from "../../../effect/failure-classification.js";
import { formatErrorDetail } from "../../../errors.js";
import {
	type DaemonSettings,
	type Follow,
	type Prepare,
	SettingsRejected,
} from "../Services/daemon-settings.js";

type CommandSettings = Pick<
	DaemonSettings,
	"keepAwakeCommand" | "keepAwakeArgs"
>;
type KeepAwakeSettings = CommandSettings & Pick<DaemonSettings, "keepAwake">;

interface KeepAwakeService {
	/** Starts the settings' command, then stops the old child, which stays if the start fails. */
	activate: (
		settings: CommandSettings,
	) => Effect.Effect<void, PlatformError.PlatformError>;
	deactivate: () => Effect.Effect<void>;
	/** The command line the settings run, or null when the platform has none. */
	commandLine: (settings: CommandSettings) => string | null;
	isActive: () => Effect.Effect<boolean>;
}

export class KeepAwakeTag extends Context.Service<
	KeepAwakeTag,
	KeepAwakeService
>()("KeepAwake") {}

interface Child {
	readonly scope: Scope.Closeable;
	readonly process: ChildProcessSpawner.ChildProcessHandle;
}

interface KeepAwakeState {
	readonly spawner: Context.Service.Shape<
		typeof ChildProcessSpawner.ChildProcessSpawner
	>;
	readonly scope: Scope.Scope;
	readonly lock: Semaphore.Semaphore;
	readonly current: Ref.Ref<Option.Option<Child>>;
}

type ResolvedCommand = ReturnType<typeof resolveKeepAwakeCommand>;

// Quotes parts with spaces so the browser can split the string back into the same argv.
const formatCommand = (command: NonNullable<ResolvedCommand>) =>
	formatKeepAwakeCommand([command.command, ...command.args]);

const isActive = ({ current }: KeepAwakeState) =>
	Ref.get(current).pipe(
		Effect.flatMap(
			Option.match({
				onNone: () => Effect.succeed(false),
				onSome: (child) => child.process.isRunning,
			}),
		),
		Effect.catch(() => Effect.succeed(false)),
	);

const stop = ({ current }: KeepAwakeState) =>
	Effect.gen(function* () {
		const child = yield* Ref.getAndSet(current, Option.none());
		if (Option.isSome(child)) yield* Scope.close(child.value.scope, Exit.void);
	});

/** Logs and clears a child that exited while it was still the current one. */
const reportExit = (
	state: KeepAwakeState,
	child: ChildProcessSpawner.ChildProcessHandle,
	commandLine: string,
	exit: Exit.Exit<ChildProcessSpawner.ExitCode, unknown>,
) =>
	Effect.gen(function* () {
		const active = yield* Ref.get(state.current);
		// Intentional stop/replacement cleared this child before killing it.
		if (Option.isNone(active) || active.value.process !== child) return;
		if (Exit.isSuccess(exit)) {
			yield* Effect.logWarning(
				`Keep-awake command exited unexpectedly: ${commandLine} (exit ${exit.value})`,
			);
		} else {
			yield* Effect.logWarning(
				`Keep-awake command exited unexpectedly: ${commandLine}`,
				exit.cause,
			);
		}
		yield* stop(state);
	}).pipe(Effect.uninterruptible, state.lock.withPermits(1));

/** Observes from the layer scope, so cleanup can close the child scope without interrupting the observer. */
const watchExit = (
	state: KeepAwakeState,
	child: ChildProcessSpawner.ChildProcessHandle,
	commandLine: string,
) =>
	child.exitCode.pipe(
		Effect.exit,
		Effect.flatMap((exit) =>
			Exit.isFailure(exit) && Failure.isInterrupted(exit.cause)
				? Effect.void
				: reportExit(state, child, commandLine, exit),
		),
		Effect.interruptible,
		Effect.forkIn(state.scope),
	);

const start = (state: KeepAwakeState, command: NonNullable<ResolvedCommand>) =>
	Effect.gen(function* () {
		const { command: executable, args } = command;
		const commandLine = formatCommand(command);
		const childScope = yield* Scope.fork(state.scope, "sequential");
		const result = yield* state.spawner
			.spawn(
				ChildProcess.make(executable, args, {
					stdin: Stream.empty,
					stdout: "inherit",
					stderr: "inherit",
				}),
			)
			.pipe(Scope.provide(childScope), Effect.result);
		if (Result.isFailure(result)) {
			yield* Scope.close(childScope, Exit.void);
			return yield* Effect.fail(result.failure);
		}
		const child = result.success;
		// Kill the group even if its leader exited or ignores SIGTERM.
		// This finalizer runs before the executor's own release waits for exit.
		yield* Scope.addFinalizer(
			childScope,
			child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore),
		);
		yield* Ref.set(
			state.current,
			Option.some({ scope: childScope, process: child }),
		);
		yield* watchExit(state, child, commandLine);
	});

// Each change finishes resource acquisition/registration even if an RPC is interrupted.
const activate = (state: KeepAwakeState, command: ResolvedCommand) =>
	Effect.gen(function* () {
		if (command === null) {
			yield* Effect.logWarning("No keep-awake command available");
			return yield* stop(state);
		}
		const previous = yield* Ref.get(state.current);
		// Keep the previous child until the candidate starts.
		yield* start(state, command);
		if (Option.isSome(previous))
			yield* Scope.close(previous.value.scope, Exit.void);
	}).pipe(Effect.uninterruptible, state.lock.withPermits(1));

const deactivate = (state: KeepAwakeState) =>
	stop(state).pipe(Effect.uninterruptible, state.lock.withPermits(1));

/** Runs or stops keep-awake to match `settings`; a command that cannot start is logged. */
const follow = (keepAwake: KeepAwakeService, settings: KeepAwakeSettings) =>
	settings.keepAwake
		? keepAwake
				.activate(settings)
				.pipe(
					Effect.catch((cause) =>
						Effect.logWarning("Could not start keep-awake", cause),
					),
				)
		: keepAwake.deactivate();

/** Starts keep-awake when the daemon's initial settings have it on; `platform` stands in for the host in tests. */
export const KeepAwakeLive = (
	initial: KeepAwakeSettings,
	platform?: Pick<KeepAwakeOptions, "_platform" | "_whichSync">,
) =>
	Layer.effect(
		KeepAwakeTag,
		Effect.gen(function* () {
			const state: KeepAwakeState = {
				spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
				scope: yield* Effect.scope,
				lock: yield* Semaphore.make(1),
				current: yield* Ref.make(Option.none<Child>()),
			};
			yield* Effect.addFinalizer(() => deactivate(state));
			// On Linux this runs `which`, so look the platform's command up once.
			const platformDefault = resolveKeepAwakeCommand(platform);
			const resolve = (settings: CommandSettings) =>
				settings.keepAwakeCommand?.trim()
					? resolveKeepAwakeCommand({
							command: settings.keepAwakeCommand,
							args: settings.keepAwakeArgs,
						})
					: platformDefault;

			const service: KeepAwakeService = {
				activate: (settings) => activate(state, resolve(settings)),
				deactivate: () => deactivate(state),
				commandLine: (settings) => {
					const command = resolve(settings);
					return command && formatCommand(command);
				},
				isActive: () => isActive(state),
			};
			yield* follow(service, initial);
			return service;
		}),
	);

/** Tries a new command on a running keep-awake before the change commits. */
export const keepAwakeCommandPrepare = Effect.gen(function* () {
	const keepAwake = yield* KeepAwakeTag;
	return {
		name: "keep-awake-command",
		fields: ["keepAwakeCommand", "keepAwakeArgs"],
		// Off, or turned on or off by the same update: keepAwakeFollow starts what settings name.
		when: (next, prev) => prev.keepAwake && next.keepAwake,
		run: (next, prev) =>
			keepAwake.activate(next).pipe(
				Effect.as(next),
				Effect.mapError((cause) => {
					const previous = keepAwake.commandLine(prev);
					return new SettingsRejected({
						fields: ["keepAwakeCommand", "keepAwakeArgs"],
						message: `Keep-awake command \`${next.keepAwakeCommand ?? ""}\` could not start: ${formatErrorDetail(cause)}. ${previous === null ? "Keep-awake has no working command." : `Keep-awake still uses \`${previous}\`.`} Check that the command is installed and on PATH, or enter a different command.`,
					});
				}),
			),
		applied: (next) =>
			`Keep-awake now runs \`${formatKeepAwakeCommand([next.keepAwakeCommand ?? "", ...(next.keepAwakeArgs ?? [])])}\``,
	} satisfies Prepare;
});

/** Turning keep-awake on or off acts once the change is saved, so a failed save leaves the child as it was. */
export const keepAwakeFollow = Effect.gen(function* () {
	const keepAwake = yield* KeepAwakeTag;
	return {
		fields: ["keepAwake"],
		run: (next) => follow(keepAwake, next),
	} satisfies Follow;
});
