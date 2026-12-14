import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Ref } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import {
	makeProjectShellEnvLive,
	ProjectShellEnvTag,
	ProjectShellEnvWiringLive,
} from "../../../src/lib/domain/daemon/Layers/project-shell-env-layer.js";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import { DaemonEventBusLive } from "../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import { makeDaemonConfigFromOptions } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import { makeDaemonStateLive } from "../../../src/lib/domain/daemon/Services/daemon-state.js";
import { makeInstanceManagerStateLive } from "../../../src/lib/domain/daemon/Services/instance-manager-service.js";
import {
	addWithoutOpening,
	makeProjectRegistryFromDaemonStateLive,
	ProjectRegistryTag,
	remove,
	renderProjectConfigSection,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import { ProjectServices } from "../../../src/lib/domain/daemon/Services/project-services.js";
import { sdkDefaultClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";

let home: string | undefined;
let configDir: string | undefined;
afterEach(() => {
	if (home) rmSync(home, { recursive: true, force: true });
	if (configDir) rmSync(configDir, { recursive: true, force: true });
});

describe("daemon project shell env lifecycle", () => {
	it("prewarms registered projects without opening their services, resolves additions, preserves config and removes caches", async () => {
		home = mkdtempSync(join(tmpdir(), "conduit-env-lifecycle-"));
		configDir = mkdtempSync("/tmp/project-env-config-");
		const project = join(home, "project");
		const missing = join(home, "missing-project");
		const added = join(home, "added");
		mkdirSync(project);
		mkdirSync(added);
		writeFileSync(
			join(home, ".zprofile"),
			'export PATH="/usr/bin:/bin"\nexport FROM_LOGIN="yes"\n',
		);
		const shellEnv = {
			interactive: false,
			overrides: { PROJECT_CONFIG: "persisted" },
		};
		const registry = makeProjectRegistryFromDaemonStateLive().pipe(
			Layer.provideMerge(
				makeDaemonStateLive({
					configDir,
					projects: [
						{
							path: project,
							folders: [project],
							slug: "initial",
							addedAt: 1,
							shellEnv,
						},
						{
							path: missing,
							folders: [missing],
							slug: "missing",
							addedAt: 2,
							shellEnv,
						},
					],
				}),
			),
		);
		const deps = Layer.mergeAll(
			registry,
			makeProjectShellEnvLive({
				env: {
					HOME: home,
					ZDOTDIR: home,
					SHELL: "/bin/zsh",
					PATH: "/usr/bin:/bin",
				},
			}),
			DaemonEventBusLive,
			Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
			DaemonSettingsLive(makeDaemonConfigFromOptions({})).pipe(
				Layer.provide(
					Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
				),
			),
			makeInstanceManagerStateLive(undefined, [], {
				launchLogin: sdkDefaultClaudeConfigDir("/isolated-test-home/.claude"),
			}),
			Layer.succeed(ProjectServices)({
				forProject: () => Effect.die("unused"),
				generation: () => Effect.die("unused"),
				open: () =>
					Effect.die("A project must not start during env resolution"),
				opened: () => Effect.succeedNone,
				close: () => Effect.void,
			}),
		);
		const layer = ProjectShellEnvWiringLive.pipe(Layer.provideMerge(deps));
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const env = yield* ProjectShellEnvTag;
					// Registration must have started resolution before any query/get call.
					expect(env.snapshot(project, "initial").resolving).toBe(true);
					yield* Effect.tryPromise(() => env.refresh(missing, "missing"));
					expect(env.registrations()).toContainEqual({
						directory: missing,
						projectId: "missing",
					});
					expect(env.snapshot(missing, "missing").warnings).toEqual([
						expect.stringContaining("could not start"),
					]);
					expect(env.get(missing, "missing")["PROJECT_CONFIG"]).toBe(
						"persisted",
					);
					yield* Effect.tryPromise(() => env.refresh(project, "initial"));
					expect(env.get(project, "initial")).toMatchObject({
						FROM_LOGIN: "yes",
						PROJECT_CONFIG: "persisted",
					});
					const { projects } = renderProjectConfigSection(
						yield* Ref.get(yield* ProjectRegistryTag),
						Date.now(),
					);
					expect(projects[0]?.shellEnv).toEqual(shellEnv);
					yield* addWithoutOpening({
						slug: "added",
						title: "Added",
						folders: [added],
						shellEnv: { overrides: { PROJECT_CONFIG: "added" } },
					});
					yield* Effect.tryPromise(() =>
						vi.waitFor(() =>
							expect(env.snapshot(added, "added").sources).toEqual([
								"login",
								"overrides",
							]),
						),
					);
					expect(env.get(added, "added")["PROJECT_CONFIG"]).toBe("added");
					yield* remove("added");
					yield* Effect.tryPromise(() =>
						vi.waitFor(() => expect(env.directories()).not.toContain(added)),
					);
				}),
			).pipe(Effect.provide(layer)),
		);
	});
});
