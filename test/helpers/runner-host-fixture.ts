import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import { vi } from "vitest";
import * as ProcessTables from "../../src/lib/provider/runner/process-table.js";
import {
	type RunnerLaunch,
	type RunnerLaunchCallbacks,
	runSessionRunner,
} from "../../src/lib/provider/runner/runner-host.js";
import { RunnerSpool } from "../../src/lib/provider/runner/runner-spool.js";
import type { NativeSessionRunner } from "../../src/lib/provider/runner/session-runner.js";
import { makeTestProcessTable } from "./runner-process-table.js";

type Emit = Parameters<RunnerLaunch["makeRunner"]>[1];

/**
 * The real runner host and spool, run in this process for the caller's scope as runner `r-1` of
 * `session-1`, on the payload the test makes. The process must have `process.exit` and
 * `process.kill` to itself: both are refused, and `untouched` says so.
 */
export const startRunnerHost = (
	makePayload: (
		callbacks: RunnerLaunchCallbacks,
		emit: Emit,
	) => ReturnType<RunnerLaunch["makeRunner"]>,
) =>
	Effect.gen(function* () {
		const directory = mkdtempSync(join(tmpdir(), "runner-host-"));
		const socketPath = join(directory, "r.sock");
		const argv = Object.getOwnPropertyDescriptor(process, "argv");
		const send = Object.getOwnPropertyDescriptor(process, "send");
		const table = vi
			.spyOn(ProcessTables, "makeProductionProcessTable")
			.mockReturnValue(
				makeTestProcessTable({
					processes: new Map([
						[
							process.pid,
							{
								state: "running",
								startTime: "host-fixture",
								pgid: process.pid,
							},
						],
					]),
				}),
			);
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			throw new Error("Host fixture must never exit the test process");
		});
		const kill = vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("Host fixture must never signal a PID");
		});
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				if (argv) Object.defineProperty(process, "argv", argv);
				if (send) Object.defineProperty(process, "send", send);
				else Reflect.deleteProperty(process, "send");
				vi.unstubAllEnvs();
				exit.mockRestore();
				kill.mockRestore();
				table.mockRestore();
				rmSync(directory, { recursive: true, force: true });
			}),
		);
		for (const key of Object.keys(process.env))
			if (key.startsWith("CONDUIT_TEST_RUNNER_")) vi.stubEnv(key, undefined);
		vi.stubEnv("NODE_ENV", "test");
		vi.stubEnv("CONDUIT_CONFIG_DIR", directory);
		vi.stubEnv("CONDUIT_TEST_RUNNER_IDLE_MS", "null");
		Object.defineProperty(process, "argv", {
			...argv,
			value: [process.execPath, "runner-host", socketPath, "session-1", "r-1"],
		});
		const listening = yield* Deferred.make<void>();
		Object.defineProperty(process, "send", {
			configurable: true,
			writable: true,
			value: (message: unknown) => {
				if (
					typeof message === "object" &&
					message !== null &&
					"type" in message &&
					message.type === "listening"
				)
					Deferred.doneUnsafe(listening, Effect.void);
				return true;
			},
		});
		const launched = yield* Deferred.make<RunnerLaunchCallbacks>();
		const ready = yield* Deferred.make<{
			readonly emit: Emit;
			readonly runner: NativeSessionRunner;
		}>();
		let serverDisconnected = Deferred.makeUnsafe<void>();
		let serverAttached = Deferred.makeUnsafe<RunnerSpool>();
		const attach = RunnerSpool.prototype.attach;
		const attached = vi
			.spyOn(RunnerSpool.prototype, "attach")
			.mockImplementation(function (this: RunnerSpool, peer, sequence) {
				attach.call(this, peer, sequence);
				Deferred.doneUnsafe(serverAttached, Effect.succeed(this));
			});
		const disconnect = RunnerSpool.prototype.disconnect;
		const disconnected = vi
			.spyOn(RunnerSpool.prototype, "disconnect")
			.mockImplementation(function (this: RunnerSpool, peer) {
				disconnect.call(this, peer);
				serverAttached = Deferred.makeUnsafe();
				Deferred.doneUnsafe(serverDisconnected, Effect.void);
			});
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				attached.mockRestore();
				disconnected.mockRestore();
			}),
		);
		const host = yield* Effect.forkChild(
			Effect.scoped(
				runSessionRunner("claude", (callbacks) =>
					Deferred.succeed(launched, callbacks).pipe(
						Effect.as({
							makeRunner: (_config, emit) =>
								makePayload(callbacks, emit).pipe(
									Effect.tap((runner) =>
										Deferred.succeed(ready, { emit, runner }),
									),
								),
							upgradeState: () => ({}),
							acceptCommand: () => {},
							executeEffect: (runner, command) =>
								runner.executeNativeEffect(command),
						} satisfies RunnerLaunch),
					),
				),
			),
		);
		yield* Effect.addFinalizer(() => Fiber.interrupt(host));
		yield* Effect.raceFirst(Deferred.await(listening), Fiber.join(host));
		const callbacks = yield* Deferred.await(launched);
		return {
			directory,
			socketPath,
			callbacks,
			/** The payload, made at the first hello. */
			ready: Deferred.await(ready),
			/** Runs `close` and waits until the host has seen its peer go. */
			closing: (close: Effect.Effect<void>) =>
				Effect.gen(function* () {
					serverDisconnected = Deferred.makeUnsafe<void>();
					yield* close;
					yield* Deferred.await(serverDisconnected);
				}),
			/** Ends the runner's own fiber, as a signal does in its process, and waits for its cleanup. */
			signalled: Effect.suspend(() => Fiber.interrupt(host)),
			/** Waits until the host has begun a peer's backlog. */
			attached: Effect.suspend(() => Deferred.await(serverAttached)),
			/** Waits until an attached peer has acknowledged every output emitted. */
			drained: Effect.suspend(() => Deferred.await(serverAttached)).pipe(
				Effect.flatMap((spool) => spool.drainEffect()),
			),
			untouched: () =>
				exit.mock.calls.length === 0 && kill.mock.calls.length === 0,
		};
	});
