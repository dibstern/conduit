// Failure modes of the keep-awake layer: a command left running after
// deactivate; a command with spaces reads back as a different argv; a
// replacement leaves the old command running; a missing platform command
// throws instead of logging; an unspawnable one is swallowed instead of failing
// the change; a command that exits on its own is reported active or goes
// unlogged. Through DaemonSettings: a saved keep-awake does not start at
// startup; a command change while off starts a child; one update that turns
// keep-awake on and changes the command starts the old command, or starts the
// new one twice; a change while on leaves the old child; changes queued behind
// a slow start leave a child other than the last saved command running.

import { NodeChildProcessSpawner, NodeFileSystem } from "@effect/platform-node";
import { describe, it } from "@effect/vitest";
import {
	Context,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Logger,
	Path,
	Scope,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import {
	KeepAwakeLive,
	KeepAwakeTag,
	keepAwakeCommandPrepare,
	keepAwakeFollow,
} from "../../../src/lib/domain/daemon/Layers/keep-awake-layer.js";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import {
	DaemonSettings,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-settings.js";

const SLEEP = { keepAwakeCommand: "sleep", keepAwakeArgs: ["86400"] };
const OFF = {
	keepAwake: false,
	keepAwakeCommand: undefined,
	keepAwakeArgs: undefined,
};

type KeepAwake = Context.Service.Shape<typeof KeepAwakeTag>;
interface Spawned {
	readonly argv: readonly string[];
	readonly child: ChildProcessSpawner.ChildProcessHandle;
}

/** Builds `layer` under a logger the body can wait on and a spawner that keeps each child it spawns (running `firstSpawn` before the first), runs `body`, then closes it. */
const withSpawner = <A>(
	layer: Layer.Layer<A, never, ChildProcessSpawner.ChildProcessSpawner>,
	body: (
		context: Context.Context<A>,
		logged: (text: string) => Effect.Effect<string>,
		spawned: readonly Spawned[],
	) => Effect.Effect<void, unknown>,
	firstSpawn: Effect.Effect<void> = Effect.void,
) => {
	const spawned: Spawned[] = [];
	let first = true;
	const recording = Layer.effect(
		ChildProcessSpawner.ChildProcessSpawner,
		Effect.map(ChildProcessSpawner.ChildProcessSpawner, (node) =>
			ChildProcessSpawner.make((command) =>
				Effect.suspend(() => {
					if (!first) return Effect.void;
					first = false;
					return firstSpawn;
				}).pipe(
					Effect.andThen(node.spawn(command)),
					Effect.tap((child) =>
						Effect.sync(() =>
							spawned.push({
								argv:
									command._tag === "StandardCommand"
										? [command.command, ...command.args]
										: [],
								child,
							}),
						),
					),
				),
			),
		),
	);
	const messages: string[] = [];
	const waiters: Array<{ text: string; found: Deferred.Deferred<string> }> = [];
	const logger = Logger.make(({ message }) => {
		const text = (Array.isArray(message) ? message : [message])
			.map(String)
			.join(" ");
		messages.push(text);
		for (const waiter of waiters)
			if (text.includes(waiter.text))
				Deferred.doneUnsafe(waiter.found, Exit.succeed(text));
	});
	const logged = (text: string) =>
		Effect.gen(function* () {
			const found = yield* Deferred.make<string>();
			waiters.push({ text, found });
			const seen = messages.find((message) => message.includes(text));
			if (seen !== undefined) return seen;
			return yield* Deferred.await(found);
		});
	return Effect.gen(function* () {
		const scope = yield* Scope.make();
		const context = yield* Layer.buildWithScope(
			layer.pipe(
				Layer.provide(recording),
				Layer.provide(NodeChildProcessSpawner.layer),
				Layer.provide(NodeFileSystem.layer),
				Layer.provide(Path.layer),
			),
			scope,
		);
		yield* body(context, logged, spawned).pipe(
			Effect.ensuring(Scope.close(scope, Exit.void)),
		);
	}).pipe(Effect.provide(Logger.layer([logger])));
};

const withKeepAwake = (
	platform: Parameters<typeof KeepAwakeLive>[1],
	body: (
		service: KeepAwake,
		logged: (text: string) => Effect.Effect<string>,
		spawned: readonly Spawned[],
	) => Effect.Effect<void, unknown>,
) =>
	withSpawner(KeepAwakeLive(OFF, platform), (context, logged, spawned) =>
		body(Context.get(context, KeepAwakeTag), logged, spawned),
	);

/** The daemon's wiring: settings try a new command before saving, and turn keep-awake on and off after. */
const withSettings = (
	initial: Parameters<typeof makeDaemonConfigFromOptions>[0],
	body: (
		settings: Context.Service.Shape<typeof DaemonSettings>,
		service: KeepAwake,
		spawned: readonly Spawned[],
	) => Effect.Effect<void, unknown>,
	firstSpawn?: Effect.Effect<void>,
) => {
	const config = makeDaemonConfigFromOptions({ port: 0, ...initial });
	return withSpawner(
		Layer.unwrap(
			Effect.gen(function* () {
				return DaemonSettingsLive(
					config,
					[yield* keepAwakeCommandPrepare],
					[yield* keepAwakeFollow],
				);
			}),
		).pipe(
			Layer.provideMerge(KeepAwakeLive(config)),
			Layer.provide(
				Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
			),
		),
		(context, _logged, spawned) =>
			body(
				Context.get(context, DaemonSettings),
				Context.get(context, KeepAwakeTag),
				spawned,
			),
		firstSpawn,
	);
};

/** The argv of every child still running. */
const running = (spawned: readonly Spawned[]) =>
	Effect.gen(function* () {
		const argvs: string[][] = [];
		for (const { argv, child } of spawned)
			if (yield* child.isRunning) argvs.push([...argv]);
		return argvs;
	});

describe("KeepAwake layer", () => {
	it.live("stops on deactivate", () =>
		withKeepAwake(undefined, (service) =>
			Effect.gen(function* () {
				yield* service.activate(SLEEP);
				expect(yield* service.isActive()).toBe(true);
				yield* service.deactivate();
				expect(yield* service.isActive()).toBe(false);
			}),
		),
	);

	it.live("reads a command back with its spaced parts quoted", () =>
		withKeepAwake(undefined, (service) =>
			Effect.sync(() => {
				expect(service.commandLine(SLEEP)).toBe("sleep 86400");
				expect(
					service.commandLine({
						keepAwakeCommand: "/opt/my tools/stay",
						keepAwakeArgs: ["a b", "c"],
					}),
				).toBe("'/opt/my tools/stay' 'a b' c");
			}),
		),
	);

	it.live("a different command starts before the old one stops", () =>
		withKeepAwake(undefined, (service, _logged, spawned) =>
			Effect.gen(function* () {
				yield* service.activate(SLEEP);
				yield* service.activate({ ...SLEEP, keepAwakeArgs: ["86402"] });
				expect(yield* service.isActive()).toBe(true);
				expect(spawned.map(({ argv }) => argv)).toEqual([
					["sleep", "86400"],
					["sleep", "86402"],
				]);
				expect(yield* running(spawned)).toEqual([["sleep", "86402"]]);
			}),
		),
	);

	it.live("an empty command runs the platform's own", () =>
		withKeepAwake({ _platform: "darwin" }, (service) =>
			Effect.sync(() => {
				const empty = { keepAwakeCommand: " ", keepAwakeArgs: undefined };
				expect(service.commandLine(empty)).toBe("caffeinate -di");
			}),
		),
	);

	it.live("logs and stays inactive without a platform command", () =>
		withKeepAwake({ _platform: "win32" }, (service, logged) =>
			Effect.gen(function* () {
				const empty = { keepAwakeCommand: undefined, keepAwakeArgs: undefined };
				expect(service.commandLine(empty)).toBeNull();
				yield* service.activate(empty);
				yield* logged("No keep-awake command available");
				expect(yield* service.isActive()).toBe(false);
			}),
		),
	);

	it.live("fails and stays inactive when the command cannot spawn", () =>
		withKeepAwake(undefined, (service) =>
			Effect.gen(function* () {
				const failure = yield* Effect.flip(
					service.activate({
						keepAwakeCommand: "/nonexistent/keep-awake",
						keepAwakeArgs: ["-x"],
					}),
				);
				expect(failure._tag).toBe("PlatformError");
				expect(yield* service.isActive()).toBe(false);
			}),
		),
	);

	it.live("logs a command that exits on its own and reports it inactive", () =>
		withKeepAwake(undefined, (service, logged) =>
			Effect.gen(function* () {
				yield* service.activate({
					keepAwakeCommand: "true",
					keepAwakeArgs: [],
				});
				expect(
					yield* logged("Keep-awake command exited unexpectedly: true"),
				).toContain("(exit 0)");
				expect(yield* service.isActive()).toBe(false);
				yield* service.activate(SLEEP);
				expect(yield* service.isActive()).toBe(true);
			}),
		),
	);
});

describe("KeepAwake through DaemonSettings", () => {
	it.live("starts the saved command at startup", () =>
		withSettings({ ...SLEEP, keepAwake: true }, (_settings, service, spawned) =>
			Effect.gen(function* () {
				expect(yield* service.isActive()).toBe(true);
				expect(spawned.map(({ argv }) => argv)).toEqual([["sleep", "86400"]]);
			}),
		),
	);

	it.live("a command change while off starts nothing", () =>
		withSettings(SLEEP, (settings, service, spawned) =>
			Effect.gen(function* () {
				yield* settings.update((s) => ({ ...s, keepAwakeArgs: ["86401"] }));
				expect(spawned).toHaveLength(0);
				expect(yield* service.isActive()).toBe(false);
			}),
		),
	);

	it.live(
		"one update that turns keep-awake on and changes the command starts the new command once",
		() =>
			withSettings(SLEEP, (settings, service, spawned) =>
				Effect.gen(function* () {
					yield* settings.update((s) => ({
						...s,
						keepAwake: true,
						keepAwakeArgs: ["86401"],
					}));
					expect(yield* service.isActive()).toBe(true);
					expect(spawned.map(({ argv }) => argv)).toEqual([["sleep", "86401"]]);
				}),
			),
	);

	it.live("a command change while on replaces the child", () =>
		withSettings({ ...SLEEP, keepAwake: true }, (settings, service, spawned) =>
			Effect.gen(function* () {
				yield* settings.update((s) => ({ ...s, keepAwakeArgs: ["86402"] }));
				expect(spawned.map(({ argv }) => argv)).toEqual([
					["sleep", "86400"],
					["sleep", "86402"],
				]);
				expect(yield* running(spawned)).toEqual([["sleep", "86402"]]);
				expect(yield* service.isActive()).toBe(true);
			}),
		),
	);

	const behindSlowStart = (
		name: string,
		changes: readonly ((s: DaemonSettings) => DaemonSettings)[],
	) =>
		it.live(name, () => {
			const started = Deferred.makeUnsafe<void>();
			const release = Deferred.makeUnsafe<void>();
			return withSettings(
				SLEEP,
				(settings, service, spawned) =>
					Effect.gen(function* () {
						const on = yield* settings
							.update((s) => ({ ...s, keepAwake: true }))
							.pipe(Effect.forkChild);
						yield* Deferred.await(started);
						const queued = yield* Effect.forEach(changes, settings.update, {
							discard: true,
						}).pipe(Effect.forkChild);
						yield* Effect.sleep(10);
						yield* Deferred.succeed(release, undefined);
						yield* Fiber.join(on);
						yield* Fiber.join(queued);
						expect(yield* running(spawned)).toEqual([["sleep", "86401"]]);
						expect(yield* service.isActive()).toBe(true);
					}),
				Deferred.succeed(started, undefined).pipe(
					Effect.andThen(Deferred.await(release)),
				),
			);
		});

	behindSlowStart(
		"an off, an on and a command change queued behind a slow start run the last saved command",
		[
			(s) => ({ ...s, keepAwake: false }),
			(s) => ({ ...s, keepAwake: true }),
			(s) => ({ ...s, keepAwakeArgs: ["86401"] }),
		],
	);

	behindSlowStart(
		"a command changed while off, then turned on behind a slow start, replaces the old child",
		[
			(s) => ({ ...s, keepAwake: false }),
			(s) => ({ ...s, keepAwakeArgs: ["86401"] }),
			(s) => ({ ...s, keepAwake: true }),
		],
	);
});
