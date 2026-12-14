import { describe, it } from "@effect/vitest";
import { Effect, Ref } from "effect";
import { expect } from "vitest";
import {
	DaemonStateTag,
	makeDaemonStateLive,
} from "../../../src/lib/domain/daemon/Services/daemon-state.js";

describe("DaemonState", () => {
	it.effect("initializes with empty defaults", () =>
		Effect.gen(function* () {
			const ref = yield* DaemonStateTag;
			const state = yield* Ref.get(ref);

			expect(state.projects).toEqual([]);
			expect(state.instances).toEqual([]);
		}).pipe(Effect.provide(makeDaemonStateLive())),
	);

	it.effect("initializes with provided config", () =>
		Effect.gen(function* () {
			const ref = yield* DaemonStateTag;
			const result = yield* Ref.get(ref);

			expect(result.configDir).toBe("/config");
			expect(result.socketPath).toBe("/socket");
		}).pipe(
			Effect.provide(
				makeDaemonStateLive({
					configDir: "/config",
					socketPath: "/socket",
				}),
			),
		),
	);

	it.effect("supports atomic updates across fields", () =>
		Effect.gen(function* () {
			const ref = yield* DaemonStateTag;
			yield* Ref.update(ref, (s) => ({
				...s,
				configDir: "/updated",
				socketPath: "/socket",
			}));
			const result = yield* Ref.get(ref);

			expect(result.configDir).toBe("/updated");
			expect(result.socketPath).toBe("/socket");
		}).pipe(Effect.provide(makeDaemonStateLive())),
	);
});
