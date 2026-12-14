import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import {
	Cause,
	Context,
	Deferred,
	Effect,
	Exit,
	Layer,
	Option,
	Scope,
} from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, vi } from "vitest";
import {
	DaemonLifecycleLayerError,
	ProcessErrorHandlerLayer,
	ShutdownSignalTag,
	SignalHandlerLayer,
} from "../../../src/lib/domain/daemon/Layers/daemon-layers.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { KeepAwakeTag } from "../../../src/lib/domain/daemon/Layers/keep-awake-layer.js";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import {
	DaemonHandleLive,
	DaemonHandleTag,
} from "../../../src/lib/domain/daemon/Services/daemon-handle.js";
import {
	DaemonLifecycleContextTag,
	makeDaemonLifecycleContext,
} from "../../../src/lib/domain/daemon/Services/daemon-lifecycle-context.js";
import { DaemonEventBusLive } from "../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import { makeDaemonStateLive } from "../../../src/lib/domain/daemon/Services/daemon-state.js";
import { makeInstanceManagerStateLive } from "../../../src/lib/domain/daemon/Services/instance-manager-service.js";
import { makeProjectRegistryLive } from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	type ProjectParts,
	ProjectServices,
} from "../../../src/lib/domain/daemon/Services/project-services.js";
import {
	type ProjectOpenCodeStream,
	SSEStreamTag,
} from "../../../src/lib/domain/project-services/Services/sse-stream-service.js";
import { sdkDefaultClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import type { ConnectionHealth } from "../../../src/lib/types.js";
import { makeDaemonStoreTestLayer } from "../../helpers/daemon-rpc.js";

const fixtureDirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const directory of fixtureDirs.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

describe("SignalHandlerLayer", () => {
	it.effect("installs signal handlers on layer build", () =>
		Effect.gen(function* () {
			const beforeCount = process.listenerCount("SIGTERM");
			const layer = SignalHandlerLayer;
			const scope = yield* Scope.make();
			yield* Layer.buildWithScope(layer, scope);
			const newCount = process.listenerCount("SIGTERM");
			expect(newCount).toBe(beforeCount + 1);
			yield* Scope.close(scope, Exit.void);
			// After scope close, listener should be removed
			expect(process.listenerCount("SIGTERM")).toBe(beforeCount);
		}),
	);

	it.effect("deferred completes with restart on SIGTERM", () =>
		Effect.gen(function* () {
			const deferred = yield* ShutdownSignalTag;
			const isDone = yield* Deferred.isDone(deferred);
			expect(isDone).toBe(false);
			yield* Effect.sync(() => process.emit("SIGTERM"));
			expect(yield* Deferred.await(deferred)).toBe("restart");
		}).pipe(Effect.provide(SignalHandlerLayer)),
	);

	// A forced interrupt must still distinguish a supervised restart from full Shutdown.
	for (const [mode, supervised, code] of [
		["stop", "0", 0],
		["stop", "1", 0],
		["restart", "0", 0],
		["restart", "1", 75],
	] as const) {
		it.effect(
			`interrupt during ${mode} with CONDUIT_SERVICE=${supervised} exits ${code}`,
			() =>
				Effect.gen(function* () {
					vi.stubEnv("CONDUIT_SERVICE", supervised);
					vi.stubEnv("XPC_SERVICE_NAME", "");
					const exit = vi.spyOn(process, "exit").mockImplementation(() => {
						throw new Error("forced exit");
					});
					yield* Deferred.succeed(yield* ShutdownSignalTag, mode);
					yield* Effect.yieldNow;
					expect(() => process.emit("SIGINT")).toThrow("forced exit");
					expect(exit).toHaveBeenCalledExactlyOnceWith(code);
				}).pipe(Effect.provide(SignalHandlerLayer)),
		);
	}
});

describe("DaemonLifecycleLayerError", () => {
	it.effect("message getter produces readable string from Error cause", () =>
		Effect.sync(() => {
			const err = new DaemonLifecycleLayerError({
				operation: "startHttpServer",
				cause: new Error("EADDRINUSE"),
			});
			expect(err.message).toBe("startHttpServer failed: EADDRINUSE");
		}),
	);

	it.effect("message getter handles non-Error cause via String()", () =>
		Effect.sync(() => {
			const err = new DaemonLifecycleLayerError({
				operation: "startIPCServer",
				cause: 42,
			});
			expect(err.message).toBe("startIPCServer failed: 42");
		}),
	);
});

describe("ProcessErrorHandlerLayer", () => {
	it.effect("attaches and removes error handlers on scope lifecycle", () =>
		Effect.gen(function* () {
			const beforeCount = process.listenerCount("unhandledRejection");
			const scope = yield* Scope.make();
			yield* Layer.buildWithScope(ProcessErrorHandlerLayer, scope);
			expect(process.listenerCount("unhandledRejection")).toBe(beforeCount + 1);
			yield* Scope.close(scope, Exit.void);
			expect(process.listenerCount("unhandledRejection")).toBe(beforeCount);
		}),
	);
});

describe("DaemonHandleTag", () => {
	it.effect("is a valid Context.Tag with identifier 'DaemonHandle'", () =>
		Effect.sync(() => {
			// DaemonHandleTag should be importable and have the correct key
			expect(DaemonHandleTag.key).toBe("DaemonHandle");
		}),
	);

	it.effect(
		"provides an Effect-owned handle backed by daemon config and project registry services",
		() => {
			const configDir = mkdtempSync("/tmp/daemon-handle-");
			fixtureDirs.push(configDir);
			const projectDir = join(configDir, "new-project");
			mkdirSync(projectDir);
			const lifecycleContext = makeDaemonLifecycleContext("/tmp/relay.sock");
			lifecycleContext.clientCount = 7;
			const projectHealthBySlug = new Map([
				[
					"existing",
					{
						connected: true,
						lastEventAt: 101,
						reconnectCount: 1,
						stale: false,
					},
				],
				[
					"second",
					{
						connected: false,
						lastEventAt: 202,
						reconnectCount: 3,
						stale: false,
					},
				],
			]);
			// Opened projects contribute only stream health to daemon status.
			const openedProject = (
				sse: ConnectionHealth = {
					connected: false,
					lastEventAt: null,
					reconnectCount: 0,
					stale: false,
				},
			) =>
				Context.make(SSEStreamTag, {
					getHealth: () => sse,
				} as ProjectOpenCodeStream) as Context.Context<ProjectParts>;
			const projectServicesStub = Layer.succeed(ProjectServices)({
				forProject: () => Effect.die("unused"),
				generation: () => Effect.die("unused"),
				open: (slug) =>
					Effect.succeed(openedProject(projectHealthBySlug.get(slug))),
				opened: (slug) => {
					const sse = projectHealthBySlug.get(slug);
					return Effect.succeed(
						sse === undefined ? Option.none() : Option.some(openedProject(sse)),
					);
				},
				close: () => Effect.void,
			});
			const handleDeps = Layer.mergeAll(
				makeDaemonStoreTestLayer(),
				Layer.succeed(KeepAwakeTag)({
					activate: () => Effect.void,
					deactivate: () => Effect.void,
					setCommand: () => Effect.void,
					getCommand: () => Effect.succeed(null),
					isActive: () => Effect.succeed(false),
					isSupported: () => Effect.succeed(false),
				}),
				makeDaemonStateLive({ configDir }),
				DaemonSettingsLive({
					port: 49876,
					host: "127.0.0.1",
					pinHash: "pin-hash",
					tlsEnabled: true,
					debug: false,
					keepAwake: true,
					keepAwakeCommand: undefined,
					keepAwakeArgs: undefined,
					shuttingDown: false,
					startTime: Date.now() - 1_000,
					hostExplicit: false,
				}).pipe(
					Layer.provide(
						Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
					),
				),
				DaemonEventBusLive,
				Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
				makeProjectRegistryLive([
					{
						slug: "existing",
						folders: ["/tmp/existing"],
						title: "Existing",
						lastUsed: 100,
					},
					{
						slug: "second",
						folders: ["/tmp/second"],
						title: "Second",
						lastUsed: 90,
					},
					{
						slug: "uncached",
						folders: ["/tmp/uncached"],
						title: "Uncached",
						lastUsed: 80,
					},
				]),
				projectServicesStub,
				Layer.succeed(DaemonLifecycleContextTag)(lifecycleContext),
				makeInstanceManagerStateLive(
					undefined,
					[
						{
							id: "default",
							name: "Default",
							port: 4096,
							managed: false,
							url: "http://127.0.0.1:4096",
						},
					],
					{
						launchLogin: sdkDefaultClaudeConfigDir(
							"/isolated-test-home/.claude",
						),
					},
				),
			);
			const layer = DaemonHandleLive.pipe(Layer.provideMerge(handleDeps));

			return Effect.gen(function* () {
				const handle = yield* DaemonHandleTag;
				const sql = yield* SqlClient.SqlClient;
				for (const [slug, count] of [
					["existing", 5],
					["second", 4],
				] as const) {
					for (let i = 0; i < count; i++) {
						yield* sql`INSERT INTO sessions (id, provider, title, status, created_at, updated_at, project_id)
							VALUES (${`${slug}-${i}`}, 'opencode', 'Session', 'idle', 1, 1, ${slug})`;
					}
				}

				const initialStatus = yield* handle.getStatus();
				const initialOnboardingPort = yield* handle.onboardingPort;
				const instances = yield* handle.getInstances();
				expect(initialStatus.port).toBe(49876);
				expect(initialStatus.host).toBe("127.0.0.1");
				expect(initialStatus.projectCount).toBe(3);
				expect(initialStatus.sessionCount).toBe(9);
				expect(initialStatus.clientCount).toBe(7);
				expect(initialStatus.pinEnabled).toBe(true);
				expect(initialStatus.tlsEnabled).toBe(true);
				expect(initialStatus.keepAwake).toBe(true);
				expect(
					initialStatus.projects.find((project) => project.slug === "existing")
						?.sse,
				).toEqual(projectHealthBySlug.get("existing"));
				expect(
					initialStatus.projects.find((project) => project.slug === "second")
						?.sse,
				).toEqual(projectHealthBySlug.get("second"));
				expect(
					initialStatus.projects.find((project) => project.slug === "uncached"),
				).not.toHaveProperty("sse");
				expect(initialOnboardingPort).toBeNull();
				expect(instances.map((instance) => instance.id)).toEqual(["default"]);

				const added = yield* handle.saveProject({
					folders: [projectDir],
				});
				expect(added.project.slug).toBe("new-project");
				expect(added.project).not.toHaveProperty("instanceId");
				const projects = yield* handle.getProjects();
				expect(projects.map((project) => project.slug).sort()).toEqual([
					"existing",
					added.project.slug,
					"second",
					"uncached",
				]);

				yield* handle.removeProject("existing");
				const afterRemove = yield* handle.getStatus();
				expect(afterRemove.projectCount).toBe(3);
				expect(afterRemove.projects.map((project) => project.slug)).toEqual([
					"new-project",
					"second",
					"uncached",
				]);

				const missingExit = yield* Effect.exit(handle.removeProject("missing"));
				expect(Exit.isFailure(missingExit)).toBe(true);
				if (Exit.isFailure(missingExit)) {
					const failure = Cause.findErrorOption(missingExit.cause);
					expect(Option.isSome(failure)).toBe(true);
					if (Option.isSome(failure)) {
						expect(failure.value._tag).toBe("ProjectNotFound");
						if (failure.value._tag === "ProjectNotFound")
							expect(failure.value.slug).toBe("missing");
					}
				}
			}).pipe(Effect.provide(layer));
		},
	);
});
