// Failure modes: a session no project owns, or a failed ownership read, reaches
// a provider instead of failing as project_inactive / resolveProject; a removed
// project waits forever; a project not yet served fails instead of waiting for
// its services.

import { describe, it } from "@effect/vitest";
import { type Context, Effect, Option } from "effect";
import { expect } from "vitest";
import { makeSessionProjects } from "../../../src/lib/domain/daemon/Layers/daemon-orchestration-layer.js";
import type { ProviderAdapterProjectContext } from "../../../src/lib/domain/daemon/Services/provider-adapters.js";
import { SessionDirectoryReadError } from "../../../src/lib/domain/daemon/Services/session-directory.js";
import type { ProjectGate } from "../../../src/lib/provider/orchestration-side-effect-reactor.js";

const served = {} as Context.Context<ProviderAdapterProjectContext>;

const projects = (options: {
	readonly owner?: string;
	readonly readFails?: boolean;
	readonly gate?: ProjectGate;
	readonly servedAfter?: number;
}) => {
	let lookups = 0;
	const gated: string[] = [];
	const resolver = makeSessionProjects({
		projectOf: (sessionId) =>
			options.readFails
				? Effect.fail(new SessionDirectoryReadError({ sessionId, cause: "db" }))
				: Effect.succeed(Option.fromNullishOr(options.owner)),
		projectContext: () =>
			++lookups > (options.servedAfter ?? 0)
				? Option.some(served)
				: Option.none(),
		projectGate: (projectId) =>
			Effect.sync(() => {
				gated.push(projectId);
				return options.gate ?? "not_served";
			}),
	});
	return { ...resolver, gated };
};

describe("session projects", () => {
	it.effect("resolves an owned session to its served project", () =>
		Effect.gen(function* () {
			const { projectServices, projectOfSession } = projects({ owner: "a" });
			expect(yield* projectOfSession("s1")).toBe("a");
			expect(yield* projectServices("s1")).toEqual({
				projectId: "a",
				context: served,
			});
		}),
	);

	it.effect("fails a session no project owns as project_inactive", () =>
		Effect.gen(function* () {
			const failure = yield* projects({})
				.projectServices("s1")
				.pipe(Effect.flip);
			expect(failure).toMatchObject({
				_tag: "ProviderInstanceFailure",
				providerId: "conduit",
				operation: "resolveProject",
				code: "project_inactive",
				cause: "No registered project owns session s1",
			});
		}),
	);

	it.effect("wraps a failed ownership read without a code", () =>
		Effect.gen(function* () {
			const failure = yield* projects({ readFails: true })
				.projectOfSession("s1")
				.pipe(Effect.flip);
			expect(failure.operation).toBe("resolveProject");
			expect(failure.code).toBeUndefined();
			expect(failure.cause).toBeInstanceOf(SessionDirectoryReadError);
		}),
	);

	it.effect("fails once the gate reports the project removed", () =>
		Effect.gen(function* () {
			const resolver = projects({
				owner: "a",
				gate: "removed",
				servedAfter: 9,
			});
			const failure = yield* resolver.projectServices("s1").pipe(Effect.flip);
			expect(failure).toMatchObject({
				operation: "executeCommand",
				code: "project_inactive",
				cause: "Project a is no longer registered",
			});
			expect(resolver.gated).toEqual(["a"]);
		}),
	);

	it.live("waits for a project that is not served yet", () =>
		Effect.gen(function* () {
			const resolver = projects({ owner: "a", servedAfter: 2 });
			expect(yield* resolver.projectServices("s1")).toEqual({
				projectId: "a",
				context: served,
			});
			expect(resolver.gated).toEqual(["a", "a"]);
		}),
	);
});
