import { describe, it } from "@effect/vitest";
import { Effect, HashMap, Layer, PubSub, Ref } from "effect";
import { expect } from "vitest";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import {
	ConfigWriteError,
	DaemonConfigFile,
	type DaemonConfigSection,
} from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import {
	DaemonEventBusLive,
	subscribeToDaemonEvents,
} from "../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import {
	InstanceHealthCheckLive,
	InstanceHealthCheckTag,
} from "../../../src/lib/domain/daemon/Services/instance-health-service.js";
import {
	type AddInstanceInput,
	addInstance,
	getExternalUrl,
	getInstance,
	getInstanceUrl,
	getPersistedInstanceConfigs,
	InstanceManagerStateTag,
	makeInstanceManagerStateLive,
	startInstance,
	stopInstance,
	updateInstance,
} from "../../../src/lib/domain/daemon/Services/instance-manager-service.js";
import { sdkDefaultClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";

const launchLogin = sdkDefaultClaudeConfigDir("/isolated-home/.claude");
// Shared test layer: InstanceManagerState + PollerFibers + DaemonEventBus
const testLayer = makeInstanceManagerStateLive(undefined, [], {
	launchLogin,
}).pipe(
	Layer.provideMerge(DaemonEventBusLive),
	Layer.provideMerge(
		Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
	),
	Layer.provideMerge(InstanceHealthCheckLive),
);

const sampleInput: AddInstanceInput = {
	id: "inst-1",
	name: "Test Instance",
	port: 3001,
	managed: true,
};

describe("InstanceManager — missing methods", () => {
	it.effect(
		"keeps account and instance state unchanged when its section cannot save",
		() =>
			Effect.gen(function* () {
				const directory = yield* AccountDirectory;
				const before = yield* directory.snapshot;
				const error = new ConfigWriteError({
					path: "/unwritable/daemon.json",
					fields: ["instances"],
					cause: "denied",
				});
				const result = yield* Effect.result(
					addInstance(sampleInput).pipe(
						Effect.provideService(DaemonConfigFile, {
							save: () => Effect.fail(error),
						}),
					),
				);
				expect(result).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "ConfigWriteError" },
				});
				expect(yield* directory.snapshot).toEqual(before);
				expect(yield* getPersistedInstanceConfigs).toEqual([]);
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);

	it.effect(
		"saves one joined section and preserves health changes during its write",
		() =>
			Effect.gen(function* () {
				yield* addInstance(sampleInput);
				const ref = yield* InstanceManagerStateTag;
				const writes: DaemonConfigSection[] = [];
				yield* updateInstance("inst-1", { name: "Renamed" }).pipe(
					Effect.provideService(DaemonConfigFile, {
						save: (section) =>
							Effect.gen(function* () {
								writes.push(section);
								yield* Ref.update(ref, (state) => ({
									...state,
									instances: HashMap.modify(
										state.instances,
										"inst-1",
										(instance) => ({ ...instance, status: "healthy" as const }),
									),
								}));
							}),
					}),
				);
				expect(writes).toHaveLength(1);
				expect(Object.keys(writes[0] ?? {}).sort()).toEqual([
					"accountDefaults",
					"deletedAccounts",
					"instances",
				]);
				expect(yield* getInstance("inst-1")).toMatchObject({
					name: "Renamed",
					status: "healthy",
				});
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);

	describe("addInstance return type", () => {
		it.effect("returns the created OpenCodeInstance", () =>
			Effect.gen(function* () {
				const result = yield* addInstance(sampleInput);
				expect(result.id).toBe("inst-1");
				expect(result.name).toBe("Test Instance");
				expect(result.port).toBe(3001);
				expect(result.managed).toBe(true);
				expect(result.status).toBe("starting");
				expect(result.restartCount).toBe(0);
				expect(typeof result.createdAt).toBe("number");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);

		it.effect(
			"rejects duplicate IDs without leaking the previous external URL",
			() =>
				Effect.gen(function* () {
					yield* addInstance({
						id: "remote-1",
						name: "Remote Instance",
						port: 4096,
						managed: false,
						url: "https://opencode.example.test",
					});

					const result = yield* addInstance({
						id: "remote-1",
						name: "Replacement",
						port: 5000,
						managed: true,
					}).pipe(
						Effect.catchTag("AccountChangeRejected", (e) =>
							Effect.succeed(`duplicate: ${e.id}`),
						),
					);

					expect(result).toBe("duplicate: remote-1");
					const url = yield* getInstanceUrl("remote-1");
					expect(url).toBe("https://opencode.example.test");
				}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);
	});

	describe("startInstance", () => {
		it.effect("sets status to 'starting' and publishes event", () =>
			Effect.gen(function* () {
				// First add an instance, then stop it, then start it
				yield* addInstance(sampleInput);

				// Subscribe to events before starting
				const sub = yield* subscribeToDaemonEvents;

				yield* startInstance("inst-1");

				// Verify status in state
				const inst = yield* getInstance("inst-1");
				expect(inst.status).toBe("starting");

				// Verify event was published (InstanceStatusChanged)
				const event = yield* PubSub.take(sub);
				expect(event._tag).toBe("InstanceStatusChanged");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);

		it.effect(
			"keeps configured Claude instances healthy without health checks",
			() => {
				let healthChecks = 0;
				const claudeLayer = Layer.mergeAll(
					makeInstanceManagerStateLive(
						undefined,
						[
							{
								id: "work-claude",
								name: "Work Claude",
								port: 0,
								managed: true,
								driver: "claude",
								configDir: "/profiles/work",
							},
						],
						{ launchLogin },
					),
					DaemonEventBusLive,
					Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
					Layer.succeed(InstanceHealthCheckTag)({
						check: () =>
							Effect.sync(() => {
								healthChecks++;
								return true;
							}),
					}),
				);

				return Effect.gen(function* () {
					yield* startInstance("work-claude");
					yield* stopInstance("work-claude");
					yield* Effect.yieldNow;

					const instance = yield* getInstance("work-claude");
					expect(instance).toMatchObject({
						driver: "claude",
						configDir: "/profiles/work",
						managed: false,
						status: "healthy",
					});
					expect(healthChecks).toBe(0);
				}).pipe(Effect.provide(Layer.fresh(claudeLayer)));
			},
		);
	});

	describe("stopInstance", () => {
		it.effect("sets status to 'stopped' and publishes event", () =>
			Effect.gen(function* () {
				yield* addInstance(sampleInput);

				// Subscribe to events before stopping
				const sub = yield* subscribeToDaemonEvents;

				yield* stopInstance("inst-1");

				// Verify status in state
				const inst = yield* getInstance("inst-1");
				expect(inst.status).toBe("stopped");

				// Verify event was published
				const event = yield* PubSub.take(sub);
				expect(event._tag).toBe("InstanceStatusChanged");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);
	});

	describe("updateInstance", () => {
		it.effect("merges partial updates into existing instance", () =>
			Effect.gen(function* () {
				yield* addInstance(sampleInput);

				yield* updateInstance("inst-1", {
					name: "Updated Name",
					port: 4001,
				});

				const inst = yield* getInstance("inst-1");
				expect(inst.name).toBe("Updated Name");
				expect(inst.port).toBe(4001);
				// Fields not updated should remain unchanged
				expect(inst.managed).toBe(true);
				expect(inst.id).toBe("inst-1");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);

		it.effect("publishes status changed event", () =>
			Effect.gen(function* () {
				yield* addInstance(sampleInput);
				const sub = yield* subscribeToDaemonEvents;

				yield* updateInstance("inst-1", { name: "New Name" });

				const event = yield* PubSub.take(sub);
				expect(event._tag).toBe("InstanceStatusChanged");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);

		it.effect("can update status field", () =>
			Effect.gen(function* () {
				yield* addInstance(sampleInput);

				yield* updateInstance("inst-1", { status: "healthy" });

				const inst = yield* getInstance("inst-1");
				expect(inst.status).toBe("healthy");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);
	});

	describe("legacy event bus", () => {
		it.effect("still publishes status events through the daemon bus", () =>
			Effect.gen(function* () {
				const sub = yield* subscribeToDaemonEvents;

				yield* addInstance(sampleInput);
				expect((yield* PubSub.take(sub))._tag).toBe("DaemonSessionsChanged");
				yield* startInstance("inst-1");

				const event = yield* PubSub.take(sub);
				expect(event._tag).toBe("InstanceStatusChanged");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);
	});

	describe("getExternalUrl", () => {
		it.effect("returns URL with daemon host and instance port", () =>
			Effect.gen(function* () {
				yield* addInstance(sampleInput);

				const url = yield* getExternalUrl("inst-1", "my-host.example.com");
				expect(url).toBe("http://my-host.example.com:3001");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);

		it.effect("returns null for non-existent instance", () =>
			Effect.gen(function* () {
				const url = yield* getExternalUrl("does-not-exist", "host");
				expect(url).toBeNull();
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);
	});

	describe("getInstanceUrl", () => {
		it.effect("returns configured external URL for unmanaged instances", () =>
			Effect.gen(function* () {
				yield* addInstance({
					id: "remote-1",
					name: "Remote Instance",
					port: 4096,
					managed: false,
					url: "https://opencode.example.test",
				});

				const url = yield* getInstanceUrl("remote-1");
				expect(url).toBe("https://opencode.example.test");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);

		it.effect(
			"includes configured external URL in persisted instance config",
			() =>
				Effect.gen(function* () {
					yield* addInstance({
						id: "remote-1",
						name: "Remote Instance",
						port: 4096,
						managed: false,
						url: "https://opencode.example.test",
					});

					const configs = yield* getPersistedInstanceConfigs;
					expect(configs).toEqual([
						{
							id: "remote-1",
							name: "Remote Instance",
							colorSlot: 0,
							port: 4096,
							managed: false,
							url: "https://opencode.example.test",
							driver: "opencode",
						},
					]);
				}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);

		it.effect("persists Claude driver and config directory", () =>
			Effect.gen(function* () {
				yield* addInstance({
					id: "work-claude",
					name: "Work Claude",
					managed: false,
					driver: "claude",
					configDir: "/profiles/work",
				});
				yield* updateInstance("work-claude", {
					driver: "claude",
					configDir: "/profiles/personal",
				});

				const configs = yield* getPersistedInstanceConfigs;
				expect(configs).toEqual([
					{
						id: "work-claude",
						name: "Work Claude",
						colorSlot: 0,
						port: 0,
						managed: false,
						driver: "claude",
						configDir: "/profiles/personal",
					},
				]);
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);

		it.effect("returns localhost URL with instance port", () =>
			Effect.gen(function* () {
				yield* addInstance(sampleInput);

				const url = yield* getInstanceUrl("inst-1");
				expect(url).toBe("http://localhost:3001");
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);

		it.effect("returns null for non-existent instance", () =>
			Effect.gen(function* () {
				const url = yield* getInstanceUrl("does-not-exist");
				expect(url).toBeNull();
			}).pipe(Effect.provide(Layer.fresh(testLayer))),
		);
	});
});
