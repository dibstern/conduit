import { describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { expect } from "vitest";
import { hashPin } from "../../../src/lib/auth.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import {
	AuthManagerFromConfigLive,
	AuthManagerTag,
} from "../../../src/lib/domain/server/Layers/auth-middleware.js";

describe("AuthManagerLive from DaemonSettings", () => {
	const withPin: DaemonSettings = {
		port: 2633,
		host: "127.0.0.1",
		pinHash: "test-hash",
		tlsEnabled: false,
		debug: false,
		keepAwake: false,
		keepAwakeCommand: undefined,
		keepAwakeArgs: undefined,
		shuttingDown: false,
		startTime: Date.now(),
		hostExplicit: false,
	};

	const noPin: DaemonSettings = { ...withPin, pinHash: null };

	const layerWithPin = AuthManagerFromConfigLive.pipe(
		Layer.provide(
			DaemonSettingsLive(withPin).pipe(
				Layer.provide(
					Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
				),
			),
		),
	);

	const layerNoPin = AuthManagerFromConfigLive.pipe(
		Layer.provide(
			DaemonSettingsLive(noPin).pipe(
				Layer.provide(
					Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
				),
			),
		),
	);

	it.effect("initializes with pinHash from DaemonSettings", () =>
		Effect.gen(function* () {
			const auth = yield* AuthManagerTag;
			expect(yield* auth.hasPin()).toBe(true);
		}).pipe(Effect.provide(Layer.fresh(layerWithPin))),
	);

	it.effect("initializes without pin when pinHash is null", () =>
		Effect.gen(function* () {
			const auth = yield* AuthManagerTag;
			expect(yield* auth.hasPin()).toBe(false);
		}).pipe(Effect.provide(Layer.fresh(layerNoPin))),
	);

	it.effect("reactively reads pinHash from DaemonSettings", () =>
		Effect.gen(function* () {
			const auth = yield* AuthManagerTag;
			expect(yield* auth.hasPin()).toBe(false); // starts with no pin

			// Update DaemonSettings
			const configRef = yield* DaemonSettings;
			yield* configRef.update((c) => ({
				...c,
				pinHash: "new-hash",
			}));

			// AuthManager should now see the pin reactively
			expect(yield* auth.hasPin()).toBe(true);
		}).pipe(
			Effect.provide(
				Layer.fresh(
					AuthManagerFromConfigLive.pipe(
						Layer.provideMerge(
							DaemonSettingsLive(noPin).pipe(
								Layer.provide(
									Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
								),
							),
						),
					),
				),
			),
		),
	);

	it.effect("checkPin returns correct result using reactive pinHash", () =>
		Effect.gen(function* () {
			const auth = yield* AuthManagerTag;
			// No pin set — checkPin should return true (no-pin mode)
			expect(yield* auth.checkPin("anything")).toBe(true);

			// Set a pinHash via DaemonSettings
			const configRef = yield* DaemonSettings;
			const hash = hashPin("1234");
			yield* configRef.update((c) => ({ ...c, pinHash: hash }));

			// Now checkPin with wrong pin should fail
			expect(yield* auth.checkPin("9999")).toBe(false);
			// checkPin with correct pin should succeed
			expect(yield* auth.checkPin("1234")).toBe(true);
		}).pipe(
			Effect.provide(
				Layer.fresh(
					AuthManagerFromConfigLive.pipe(
						Layer.provideMerge(
							DaemonSettingsLive(noPin).pipe(
								Layer.provide(
									Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
								),
							),
						),
					),
				),
			),
		),
	);

	it.effect("getPinHash returns reactive value", () =>
		Effect.gen(function* () {
			const auth = yield* AuthManagerTag;
			expect(yield* auth.getPinHash()).toBeNull();

			const configRef = yield* DaemonSettings;
			yield* configRef.update((c) => ({
				...c,
				pinHash: "updated-hash",
			}));

			expect(yield* auth.getPinHash()).toBe("updated-hash");
		}).pipe(
			Effect.provide(
				Layer.fresh(
					AuthManagerFromConfigLive.pipe(
						Layer.provideMerge(
							DaemonSettingsLive(noPin).pipe(
								Layer.provide(
									Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
								),
							),
						),
					),
				),
			),
		),
	);
});

describe("AuthManager concurrent pinHash safety", () => {
	const noPin: DaemonSettings = {
		port: 2633,
		host: "127.0.0.1",
		pinHash: null,
		tlsEnabled: false,
		debug: false,
		keepAwake: false,
		keepAwakeCommand: undefined,
		keepAwakeArgs: undefined,
		shuttingDown: false,
		startTime: Date.now(),
		hostExplicit: false,
	};

	it.effect(
		"concurrent pinHash updates and reads produce consistent state",
		() =>
			Effect.gen(function* () {
				const auth = yield* AuthManagerTag;
				const configRef = yield* DaemonSettings;

				const hashes = Array.from({ length: 10 }, (_, i) =>
					hashPin(`pin-${i}`),
				);

				// Fork 10 writers concurrently updating pinHash
				const writerFibers = yield* Effect.all(
					hashes.map((hash) =>
						Effect.forkChild(
							configRef.update((c) => ({
								...c,
								pinHash: hash,
							})),
						),
					),
				);

				// Fork 10 readers concurrently calling getPinHash
				const readResults: Array<string | null> = [];
				const readerFibers = yield* Effect.all(
					Array.from({ length: 10 }, () =>
						Effect.forkChild(
							auth.getPinHash().pipe(
								Effect.tap((pin) =>
									Effect.sync(() => {
										readResults.push(pin);
									}),
								),
							),
						),
					),
				);

				// Join all fibers
				for (const f of writerFibers) {
					yield* Fiber.join(f);
				}
				for (const f of readerFibers) {
					yield* Fiber.join(f);
				}

				// Every read should be either null (initial) or one of the valid hashes
				for (const pin of readResults) {
					if (pin !== null) {
						expect(hashes).toContain(pin);
					}
				}

				// Final state should be one of the hashes
				const finalPin = yield* auth.getPinHash();
				expect(finalPin).not.toBeNull();
				expect(hashes).toContain(finalPin);
			}).pipe(
				Effect.provide(
					Layer.fresh(
						AuthManagerFromConfigLive.pipe(
							Layer.provideMerge(
								DaemonSettingsLive(noPin).pipe(
									Layer.provide(
										Layer.succeed(DaemonConfigFile)({
											save: () => Effect.void,
										}),
									),
								),
							),
						),
					),
				),
			),
	);

	it.effect(
		"checkPin is consistent with reactive pinHash across 10 updates",
		() =>
			Effect.gen(function* () {
				const auth = yield* AuthManagerTag;
				const configRef = yield* DaemonSettings;

				for (let i = 0; i < 10; i++) {
					const pin = `pin-${i}`;
					const hash = hashPin(pin);
					yield* configRef.update((c) => ({
						...c,
						pinHash: hash,
					}));
					// checkPin should immediately reflect the updated hash
					expect(yield* auth.hasPin()).toBe(true);
					expect(yield* auth.checkPin(pin)).toBe(true);
					// Wrong pin should fail
					expect(yield* auth.checkPin("wrong")).toBe(false);
				}

				// Clear pin
				yield* configRef.update((c) => ({
					...c,
					pinHash: null,
				}));
				expect(yield* auth.hasPin()).toBe(false);
				// No pin → checkPin always returns true
				expect(yield* auth.checkPin("anything")).toBe(true);
			}).pipe(
				Effect.provide(
					Layer.fresh(
						AuthManagerFromConfigLive.pipe(
							Layer.provideMerge(
								DaemonSettingsLive(noPin).pipe(
									Layer.provide(
										Layer.succeed(DaemonConfigFile)({
											save: () => Effect.void,
										}),
									),
								),
							),
						),
					),
				),
			),
	);
});
