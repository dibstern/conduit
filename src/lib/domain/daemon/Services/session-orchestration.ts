import { Context, Effect, Layer } from "effect";
import { SCRATCH_PROJECT_SLUG } from "../../../contracts/scratch-project.js";
import type { SessionPermissionMode } from "../../../shared-types.js";
import { allProjects, ProjectRegistryTag } from "./project-registry-service.js";

/**
 * Who is orchestrating: an MCP token, or a session using in-session tools (access
 * "drive", ceiling read from the session's current mode at call time).
 */
export type Caller =
	| {
			readonly kind: "token";
			readonly tokenId: string;
			readonly access: "read" | "drive";
			readonly ceiling: SessionPermissionMode;
	  }
	| { readonly kind: "session"; readonly sessionId: string };

export interface OrchestratedProject {
	readonly slug: string;
	readonly name: string;
	readonly folders: readonly string[];
}

/**
 * The single owner of session orchestration rules. Every access and ceiling
 * check lives here; the /mcp route and in-session tools only build a Caller.
 */
export interface SessionOrchestrationService {
	/** Every Project; any Caller may list them. */
	readonly listProjects: (
		caller: Caller,
	) => Effect.Effect<readonly OrchestratedProject[]>;
}

export class SessionOrchestration extends Context.Service<
	SessionOrchestration,
	SessionOrchestrationService
>()("SessionOrchestration") {}

export const SessionOrchestrationLive = Layer.effect(
	SessionOrchestration,
	Effect.gen(function* () {
		const registry = yield* ProjectRegistryTag;
		return SessionOrchestration.of({
			listProjects: () =>
				allProjects.pipe(
					Effect.provideService(ProjectRegistryTag, registry),
					Effect.map((projects) =>
						projects
							.filter(({ slug }) => slug !== SCRATCH_PROJECT_SLUG)
							.map(({ slug, title, folders }) => ({
								slug,
								name: title,
								folders,
							})),
					),
				),
		});
	}),
);
