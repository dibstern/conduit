// Each keep-awake child owns a scope attached to the daemon's layer scope.

import {
	Context,
	Effect,
	Exit,
	Layer,
	Option,
	Ref,
	Result,
	Scope,
	Semaphore,
	Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
	type KeepAwakeOptions,
	resolveKeepAwakeCommand,
} from "../../../daemon/keep-awake.js";
import * as Failure from "../../../effect/failure-classification.js";

interface KeepAwakeService {
	activate: () => Effect.Effect<void>;
	deactivate: () => Effect.Effect<void>;
	setCommand: (command: string, args: readonly string[]) => Effect.Effect<void>;
	getCommand: () => Effect.Effect<string | null>;
	isActive: () => Effect.Effect<boolean>;
	isSupported: () => Effect.Effect<boolean>;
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
	readonly enabled: Ref.Ref<boolean>;
	readonly resolved: Ref.Ref<ReturnType<typeof resolvedCommand>>;
	readonly current: Ref.Ref<Option.Option<Child>>;
}

const resolvedCommand = (options?: KeepAwakeOptions) =>
	Option.fromNullishOr(resolveKeepAwakeCommand(options));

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

const start = (state: KeepAwakeState) =>
	Effect.gen(function* () {
		const command = yield* Ref.get(state.resolved);
		if (Option.isNone(command)) {
			yield* Effect.logWarning("No keep-awake command available");
			return;
		}
		const { command: executable, args } = command.value;
		const commandLine = [executable, ...args].join(" ");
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
			yield* Effect.logWarning(
				`Could not start keep-awake command: ${commandLine}`,
				result.failure,
			);
			return;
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
const activate = (state: KeepAwakeState) =>
	Effect.gen(function* () {
		yield* Ref.set(state.enabled, true);
		if (yield* isActive(state)) return;
		yield* stop(state);
		yield* start(state);
	}).pipe(Effect.uninterruptible, state.lock.withPermits(1));

const deactivate = (state: KeepAwakeState) =>
	Effect.gen(function* () {
		yield* Ref.set(state.enabled, false);
		yield* stop(state);
	}).pipe(Effect.uninterruptible, state.lock.withPermits(1));

const setCommand = (
	state: KeepAwakeState,
	command: string,
	args: readonly string[],
) =>
	Effect.gen(function* () {
		yield* Ref.set(
			state.resolved,
			resolvedCommand({ command, args: [...args] }),
		);
		yield* stop(state);
		if (yield* Ref.get(state.enabled)) yield* start(state);
	}).pipe(Effect.uninterruptible, state.lock.withPermits(1));

/** Quotes parts with spaces so the browser can split the string back into the same argv. */
const getCommand = ({ resolved }: KeepAwakeState) =>
	Ref.get(resolved).pipe(
		Effect.map(
			Option.match({
				onNone: () => null,
				onSome: ({ command, args }) =>
					[command, ...args]
						.map((part) => (/\s/.test(part) ? `'${part}'` : part))
						.join(" "),
			}),
		),
	);

export const KeepAwakeLive = (
	config?: KeepAwakeOptions & { enabled?: boolean },
) =>
	Layer.effect(
		KeepAwakeTag,
		Effect.gen(function* () {
			const state: KeepAwakeState = {
				spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
				scope: yield* Effect.scope,
				lock: yield* Semaphore.make(1),
				enabled: yield* Ref.make(false),
				resolved: yield* Ref.make(resolvedCommand(config)),
				current: yield* Ref.make(Option.none<Child>()),
			};
			yield* Effect.addFinalizer(() => deactivate(state));
			if (config?.enabled) yield* activate(state);

			return {
				activate: () => activate(state),
				deactivate: () => deactivate(state),
				setCommand: (command, args) => setCommand(state, command, args),
				getCommand: () => getCommand(state),
				isActive: () => isActive(state),
				isSupported: () =>
					Ref.get(state.resolved).pipe(Effect.map(Option.isSome)),
			} satisfies KeepAwakeService;
		}),
	);
