// Failure modes of ProjectContextLive: an unknown slug or session resolves
// instead of failing; the main folder is not registered with the project's
// shell env before the snapshot is read; a session directory is ignored and
// the main folder's env is returned; prepareShellEnv does not wait for the
// env, or a failed or hung wait fails the call instead of falling back to the
// current snapshot.

import { describe, it } from "@effect/vitest";
import {
	type Context,
	Effect,
	Fiber,
	HashMap,
	Layer,
	Option,
	Ref,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import type { ProjectShellEnvConfig } from "../../../src/lib/contracts/project-shell-env.js";
import { ProjectContextLive } from "../../../src/lib/domain/daemon/Layers/project-context-layer.js";
import { ProjectShellEnvTag } from "../../../src/lib/domain/daemon/Layers/project-shell-env-layer.js";
import { ProjectContext } from "../../../src/lib/domain/daemon/Services/project-context.js";
import {
	type ProjectRegistryState,
	ProjectRegistryTag,
	type ProjectState,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import { SessionDirectory } from "../../../src/lib/domain/daemon/Services/session-directory.js";
import { ProjectShellEnvResolver } from "../../../src/lib/provider/project-shell-env.js";

/** Records every call and answers each directory with its own env. */
class RecordingShellEnv extends ProjectShellEnvResolver {
	readonly calls: string[] = [];
	ready: Promise<boolean> = Promise.resolve(true);

	override register(
		directory: string,
		config: ProjectShellEnvConfig = {},
		projectId?: string,
	): void {
		this.calls.push(
			`register ${directory} ${JSON.stringify(config)} ${projectId}`,
		);
	}

	override waitUntilReady(
		directory: string,
		projectId?: string,
	): Promise<boolean> {
		this.calls.push(`wait ${directory} ${projectId}`);
		return this.ready;
	}

	override getSnapshot(directory: string, projectId?: string) {
		this.calls.push(`snapshot ${directory} ${projectId}`);
		return { env: { DIR: directory }, declared: { overrides: { A: "1" } } };
	}
}

const registry: ProjectRegistryState = HashMap.make<[[string, ProjectState]]>([
	"web",
	{
		_tag: "Ready",
		project: {
			slug: "web",
			title: "Web",
			folders: ["/repo/web", "/repo/shared"],
			shellEnv: { overrides: { A: "1" } },
		},
	},
]);

const withContext = <A, E>(
	body: (
		context: Context.Service.Shape<typeof ProjectContext>,
		env: RecordingShellEnv,
	) => Effect.Effect<A, E>,
) =>
	Effect.gen(function* () {
		const env = new RecordingShellEnv();
		const context = yield* Effect.provide(
			Effect.gen(function* () {
				return yield* ProjectContext;
			}),
			ProjectContextLive.pipe(
				Layer.provide(
					Layer.mergeAll(
						Layer.effect(ProjectRegistryTag, Ref.make(registry)),
						Layer.succeed(SessionDirectory, {
							projectOf: (id: string) =>
								Effect.succeed(
									id === "s-web" ? Option.some("web") : Option.none(),
								),
						}),
						Layer.succeed(ProjectShellEnvTag, env),
					),
				),
			),
		);
		return yield* body(context, env);
	});

describe("ProjectContextLive", () => {
	it.effect("fails for a slug the registry does not hold", () =>
		withContext((context) =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(context.forProject("missing"));
				expect(error._tag).toBe("ProjectNotFound");
				expect(error.slug).toBe("missing");
			}),
		),
	);

	it.effect("registers the main folder, then reads its env", () =>
		withContext((context, env) =>
			Effect.gen(function* () {
				const resolved = yield* context.forProject("web");
				expect(resolved).toEqual({
					projectId: "web",
					mainFolder: "/repo/web",
					extraFolders: ["/repo/shared"],
					shellEnv: { DIR: "/repo/web" },
					shellConfig: { overrides: { A: "1" } },
				});
				expect(Object.isFrozen(resolved.extraFolders)).toBe(true);
				expect(Object.isFrozen(resolved.shellEnv)).toBe(true);
				expect(env.calls).toEqual([
					'register /repo/web {"overrides":{"A":"1"}} web',
					"snapshot /repo/web web",
				]);
			}),
		),
	);

	it.effect("reads a session directory's env and waits for it when asked", () =>
		withContext((context, env) =>
			Effect.gen(function* () {
				const resolved = yield* context.forProject("web", {
					directory: "/wt/feature",
					prepareShellEnv: true,
				});
				expect(resolved.mainFolder).toBe("/repo/web");
				expect(resolved.shellEnv).toEqual({ DIR: "/wt/feature" });
				expect(env.calls).toEqual([
					'register /repo/web {"overrides":{"A":"1"}} web',
					"wait /wt/feature web",
					"snapshot /wt/feature web",
				]);
			}),
		),
	);

	it.effect("falls back to the current env when the wait fails", () =>
		withContext((context, env) =>
			Effect.gen(function* () {
				env.ready = Promise.reject(new Error("shell crashed"));
				const resolved = yield* context.forProject("web", {
					prepareShellEnv: true,
				});
				expect(resolved.shellEnv).toEqual({ DIR: "/repo/web" });
			}),
		),
	);

	it.effect("stops waiting for the env after ten seconds", () =>
		withContext((context, env) =>
			Effect.gen(function* () {
				env.ready = new Promise<boolean>(() => {});
				const fiber = yield* Effect.forkChild(
					context.forProject("web", { prepareShellEnv: true }),
				);
				yield* TestClock.adjust("9999 millis");
				expect(fiber.pollUnsafe()).toBeUndefined();
				yield* TestClock.adjust("1 millis");
				const resolved = yield* Fiber.join(fiber);
				expect(resolved.shellEnv).toEqual({ DIR: "/repo/web" });
			}),
		),
	);

	it.effect("resolves a session through its owning project", () =>
		withContext((context) =>
			Effect.gen(function* () {
				const resolved = yield* context.forSession("s-web");
				expect(resolved.projectId).toBe("web");
				const error = yield* Effect.flip(context.forSession("s-none"));
				expect(error._tag).toBe("SessionProjectNotFound");
			}),
		),
	);
});
