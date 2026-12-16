import { describe, it } from "@effect/vitest";
import { Effect, HashMap, Layer, Ref } from "effect";
import { expect } from "vitest";
import { SCRATCH_PROJECT_SLUG } from "../../../src/lib/contracts/scratch-project.js";
import {
	ProjectRegistryTag,
	type ProjectState,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	type Caller,
	SessionOrchestration,
	SessionOrchestrationLive,
} from "../../../src/lib/domain/daemon/Services/session-orchestration.js";

// Failure modes: a Project that is still registering or failed to start is
// hidden; the internal scratch Project leaks out; a session Caller is refused.
const entry = (
	_tag: "Ready" | "Registering",
	slug: string,
	title: string,
	folders: readonly [string, ...string[]],
	lastUsed: number,
): [string, ProjectState] => [
	slug,
	{ _tag, project: { slug, title, folders, lastUsed } },
];
const registry = Layer.effect(
	ProjectRegistryTag,
	Ref.make(
		HashMap.make(
			entry("Ready", "app", "App", ["/src/app", "/src/lib"], 2),
			entry("Registering", "docs", "Docs", ["/src/docs"], 1),
			entry("Ready", SCRATCH_PROJECT_SLUG, "Scratch", ["/tmp/scratch"], 3),
		),
	),
);
const callers: readonly Caller[] = [
	{ kind: "token", tokenId: "bot", access: "read", ceiling: "ask" },
	{ kind: "session", sessionId: "ses_1" },
];

describe("Session Orchestration", () => {
	it.effect("lists every Project's slug, name and folders", () =>
		Effect.gen(function* () {
			const orchestration = yield* SessionOrchestration;
			for (const caller of callers) {
				expect(yield* orchestration.listProjects(caller)).toEqual([
					{ slug: "app", name: "App", folders: ["/src/app", "/src/lib"] },
					{ slug: "docs", name: "Docs", folders: ["/src/docs"] },
				]);
			}
		}).pipe(
			Effect.provide(SessionOrchestrationLive.pipe(Layer.provide(registry))),
		),
	);
});
