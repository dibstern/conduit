// Failure modes of the keep-awake layer: a command left running after
// deactivate, or started by a command change while off; a command with spaces reads back as a different argv; a
// new command leaves the old one running, or starts while keep-awake is off; a
// missing platform command throws instead of logging; an unspawnable one is
// swallowed instead of failing the change; a
// command that exits on its own is reported active or goes unlogged.

import { NodeChildProcessSpawner, NodeFileSystem } from "@effect/platform-node";
import { describe, it } from "@effect/vitest";
import {
	Context,
	Deferred,
	Effect,
	Exit,
	Layer,
	Logger,
	Path,
	Scope,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";
import {
	KeepAwakeLive,
	KeepAwakeTag,
} from "../../../src/lib/domain/daemon/Layers/keep-awake-layer.js";

const SLEEP = { command: "sleep", args: ["86400"] };

/** Builds the layer under a logger the body can wait on and a spawner that keeps each child it spawns, runs `body`, then closes it. */
const withKeepAwake = (
	config: Parameters<typeof KeepAwakeLive>[0],
	body: (
		service: Context.Service.Shape<typeof KeepAwakeTag>,
		logged: (text: string) => Effect.Effect<string>,
		spawned: readonly ChildProcessSpawner.ChildProcessHandle[],
	) => Effect.Effect<void, unknown>,
) => {
	const spawned: ChildProcessSpawner.ChildProcessHandle[] = [];
	const recording = Layer.effect(
		ChildProcessSpawner.ChildProcessSpawner,
		Effect.map(ChildProcessSpawner.ChildProcessSpawner, (node) =>
			ChildProcessSpawner.make((command) =>
				node
					.spawn(command)
					.pipe(Effect.tap((child) => Effect.sync(() => spawned.push(child)))),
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
			KeepAwakeLive(config).pipe(
				Layer.provide(recording),
				Layer.provide(NodeChildProcessSpawner.layer),
				Layer.provide(NodeFileSystem.layer),
				Layer.provide(Path.layer),
			),
			scope,
		);
		yield* body(Context.get(context, KeepAwakeTag), logged, spawned).pipe(
			Effect.ensuring(Scope.close(scope, Exit.void)),
		);
	}).pipe(Effect.provide(Logger.layer([logger])));
};

describe("KeepAwake layer", () => {
	it.live("stops on deactivate and stays off when the command changes", () =>
		withKeepAwake(SLEEP, (service) =>
			Effect.gen(function* () {
				yield* service.activate();
				expect(yield* service.isActive()).toBe(true);
				yield* service.deactivate();
				expect(yield* service.isActive()).toBe(false);
				// Off stays off when the command changes.
				yield* service.setCommand("sleep", ["86401"]);
				expect(yield* service.isActive()).toBe(false);
			}),
		),
	);

	it.live("reads a command back with its spaced parts quoted", () =>
		withKeepAwake(SLEEP, (service) =>
			Effect.gen(function* () {
				expect(yield* service.getCommand()).toBe("sleep 86400");
				yield* service.setCommand("/opt/my tools/stay", ["a b", "c"]);
				expect(yield* service.getCommand()).toBe(
					"'/opt/my tools/stay' 'a b' c",
				);
			}),
		),
	);

	it.live(
		"a new command restarts an active child and leaves an idle one off",
		() =>
			withKeepAwake(SLEEP, (service, _logged, spawned) =>
				Effect.gen(function* () {
					yield* service.setCommand("sleep", ["86401"]);
					expect(yield* service.isActive()).toBe(false);
					expect(spawned).toHaveLength(0);
					yield* service.activate();
					yield* service.setCommand("sleep", ["86402"]);
					expect(yield* service.isActive()).toBe(true);
					expect(spawned).toHaveLength(2);
					const [old, next] = spawned as [
						ChildProcessSpawner.ChildProcessHandle,
						ChildProcessSpawner.ChildProcessHandle,
					];
					expect(yield* old.isRunning).toBe(false);
					// The old child's exit watcher waits on the lock; a locked call runs after it.
					yield* Effect.yieldNow;
					yield* service.activate();
					expect(spawned).toHaveLength(2);
					expect(yield* next.isRunning).toBe(true);
				}),
			),
	);

	it.live("logs and stays inactive without a platform command", () =>
		withKeepAwake({ _platform: "win32" }, (service, logged) =>
			Effect.gen(function* () {
				expect(yield* service.isSupported()).toBe(false);
				expect(yield* service.getCommand()).toBeNull();
				yield* service.activate();
				yield* logged("No keep-awake command available");
				expect(yield* service.isActive()).toBe(false);
			}),
		),
	);

	it.live("fails and stays inactive when the command cannot spawn", () =>
		withKeepAwake(
			{ command: "/nonexistent/keep-awake", args: ["-x"] },
			(service) =>
				Effect.gen(function* () {
					const failure = yield* Effect.flip(service.activate());
					expect(failure._tag).toBe("PlatformError");
					expect(yield* service.isActive()).toBe(false);
				}),
		),
	);

	it.live("logs a command that exits on its own and reports it inactive", () =>
		withKeepAwake({ command: "true", args: [] }, (service, logged) =>
			Effect.gen(function* () {
				yield* service.activate();
				expect(
					yield* logged("Keep-awake command exited unexpectedly: true"),
				).toContain("(exit 0)");
				expect(yield* service.isActive()).toBe(false);
				// Still enabled, so the next activate starts it again.
				yield* service.setCommand("sleep", ["86400"]);
				expect(yield* service.isActive()).toBe(true);
			}),
		),
	);
});
