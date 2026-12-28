import { Context, Effect, Layer, PubSub, Schedule, Stream } from "effect";
import { ProjectShellEnvResolver } from "../../../provider/project-shell-env.js";
import { DaemonEventBusTag } from "../Services/daemon-pubsub.js";
import { allProjects } from "../Services/project-registry-service.js";

export class ProjectShellEnvTag extends Context.Service<
	ProjectShellEnvTag,
	ProjectShellEnvResolver
>()("ProjectShellEnv") {}

export const makeProjectShellEnvLive = (
	options?: ConstructorParameters<typeof ProjectShellEnvResolver>[0],
) =>
	Layer.effect(
		ProjectShellEnvTag,
		Effect.acquireRelease(
			Effect.sync(() => new ProjectShellEnvResolver(options)),
			(resolver) =>
				Effect.tryPromise({
					try: () => resolver.close(),
					catch: (cause) => cause,
				}).pipe(Effect.orDie),
		),
	);

/**
 * Background work: resolves every project's environment and keeps the
 * registrations in step with the registry. A project opened before it runs
 * registers itself.
 */
export const resolveProjectShellEnvs = Effect.scoped(
	Effect.gen(function* () {
		const resolver = yield* ProjectShellEnvTag;
		const bus = yield* DaemonEventBusTag;
		const sub = yield* PubSub.subscribe(bus);
		const reconcile = allProjects.pipe(
			Effect.flatMap((projects) =>
				Effect.sync(() => {
					const directories = new Set(
						projects.map((project) => project.folders[0]),
					);
					const projectIds = new Set(projects.map((project) => project.slug));
					for (const { directory, projectId } of resolver.registrations()) {
						if (
							projectId === undefined
								? !directories.has(directory)
								: !projectIds.has(projectId)
						)
							resolver.remove(directory, projectId);
					}
					for (const { folders, shellEnv, slug } of projects) {
						resolver.register(folders[0], shellEnv, slug);
						// A read starts the capture when one is due; none is awaited here.
						resolver.get(folders[0], slug);
					}
				}),
			),
		);
		yield* reconcile;
		yield* Effect.all(
			[
				Stream.fromSubscription(sub).pipe(
					Stream.filter(
						(event) =>
							event._tag === "InstanceAdded" ||
							event._tag === "InstanceRemoved" ||
							event._tag === "InstanceStatusChanged",
					),
					Stream.runForEach(() => reconcile),
				),
				// Recover registration changes even if the sliding event bus dropped an event.
				reconcile.pipe(Effect.repeat(Schedule.spaced("1 minute"))),
			],
			{ concurrency: "unbounded", discard: true },
		);
	}),
);
