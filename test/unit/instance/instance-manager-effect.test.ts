// test/unit/instance/instance-manager-effect.test.ts
import { describe, it } from "@effect/vitest";
import { Effect, Exit, HashMap, Layer, Ref } from "effect";
import { expect } from "vitest";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import { DaemonEventBusLive } from "../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import {
	addInstance,
	InstanceManagerStateTag,
	makeInstanceManagerStateLive,
	removeInstance,
} from "../../../src/lib/domain/daemon/Services/instance-manager-service.js";
import { sdkDefaultClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";

const testLayer = makeInstanceManagerStateLive(undefined, [], {
	launchLogin: sdkDefaultClaudeConfigDir("/isolated-home/.claude"),
}).pipe(
	Layer.provideMerge(
		Layer.merge(
			Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
			DaemonEventBusLive,
		),
	),
);

describe("InstanceManager Effect", () => {
	it.effect("addInstance registers instance in state", () =>
		Effect.gen(function* () {
			yield* addInstance({
				id: "inst-1",
				name: "Test Instance",
				port: 4096,
				managed: false,
			});
			const ref = yield* InstanceManagerStateTag;
			const state = yield* Ref.get(ref);
			expect(HashMap.has(state.instances, "inst-1")).toBe(true);
		}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);

	it.effect("removeInstance clears instance from state", () =>
		Effect.gen(function* () {
			yield* addInstance({
				id: "inst-1",
				name: "Test Instance",
				port: 4096,
				managed: false,
			});
			yield* removeInstance("inst-1");
			const ref = yield* InstanceManagerStateTag;
			const state = yield* Ref.get(ref);
			expect(HashMap.has(state.instances, "inst-1")).toBe(false);
		}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);

	it.effect("enforces max instance limit", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(
				Effect.gen(function* () {
					for (let i = 0; i < 6; i++) {
						yield* addInstance({
							id: `inst-${i}`,
							name: `Inst ${i}`,
							port: 4096 + i,
							managed: false,
						});
					}
				}),
			);
			expect(Exit.isFailure(exit)).toBe(true);
		}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);

	it.effect("add-remove-add at max instances succeeds", () =>
		Effect.gen(function* () {
			for (let i = 0; i < 5; i++) {
				yield* addInstance({
					id: `inst-${i}`,
					name: `Inst ${i}`,
					port: 4096 + i,
					managed: false,
				});
			}
			yield* removeInstance("inst-0");
			yield* addInstance({
				id: "inst-new",
				name: "New",
				port: 5000,
				managed: false,
			});
			const ref = yield* InstanceManagerStateTag;
			const state = yield* Ref.get(ref);
			expect(HashMap.size(state.instances)).toBe(5);
		}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);

	it.effect("max instance error has correct tag for catchTag", () =>
		Effect.gen(function* () {
			const result = yield* Effect.gen(function* () {
				for (let i = 0; i < 6; i++) {
					yield* addInstance({
						id: `inst-${i}`,
						name: `Inst ${i}`,
						port: 4096 + i,
						managed: false,
					});
				}
			}).pipe(
				Effect.catchTag("AccountChangeRejected", (e) => Effect.succeed(e)),
			);
			expect(result).toMatchObject({
				_tag: "AccountChangeRejected",
				reason: expect.stringMatching(/max instances reached \(5\)/i),
			});
		}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);
});
