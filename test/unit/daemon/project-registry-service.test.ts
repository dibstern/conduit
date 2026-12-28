import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Context, Effect, Layer, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, afterEach, expect } from "vitest";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import { DaemonEventBusLive } from "../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import { makeDaemonStateLive } from "../../../src/lib/domain/daemon/Services/daemon-state.js";
import {
	addWithoutOpening,
	allProjects,
	evictOldestSessions,
	isStarting,
	makeProjectRegistryLive,
	markReady,
	projectInfos,
	removeProjectFromEffectRegistry,
	saveProject,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	type ProjectParts,
	ProjectServices,
} from "../../../src/lib/domain/daemon/Services/project-services.js";
import { SessionGit } from "../../../src/lib/domain/daemon/Services/session-git.js";
import type { StoredProject } from "../../../src/lib/types.js";
import { makeDaemonStoreTestLayer } from "../../helpers/daemon-rpc.js";

const testProject: StoredProject = {
	slug: "test-project",
	folders: ["/tmp/test"],
	title: "Test Project",
	lastUsed: Date.now(),
};

const fixtureDirs: string[] = [];
const configDir = mkdtempSync("/tmp/registry-service-");
afterAll(() => rmSync(configDir, { recursive: true, force: true }));
afterEach(() => {
	for (const directory of fixtureDirs.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

/** Stub ProjectServices whose projects open at once and close quietly. */
const makeStubProjectServices = (): ProjectServices["Service"] => ({
	forProject: () => Effect.die("unused"),
	generation: () => Effect.die("unused"),
	open: () => Effect.succeed(Context.empty() as Context.Context<ProjectParts>),
	opened: () => Effect.succeedNone,
	close: (_slug: string) => Effect.void,
});

/** Compose a test layer with ProjectRegistry, DaemonEventBus, and stub ProjectServices. */
const testLayer = Layer.mergeAll(
	makeDaemonStoreTestLayer(),
	makeProjectRegistryLive(),
	DaemonEventBusLive,
	makeDaemonStateLive({ configDir }),
	Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
	Layer.succeed(ProjectServices)(makeStubProjectServices()),
);

describe("projectInfos", () => {
	it.effect(
		"keeps registered identities stable across reads and refreshes them on save",
		() => {
			const directory = realpathSync(
				mkdtempSync(join(tmpdir(), "conduit-registry-identity-")),
			);
			fixtureDirs.push(directory);
			execFileSync("git", ["init", "-q"], { cwd: directory });
			execFileSync(
				"git",
				["remote", "add", "origin", "git@github.com:Owner/Repo.git"],
				{ cwd: directory },
			);
			return Effect.gen(function* () {
				const registered = yield* saveProject({ folders: [directory] });
				const repositoryIdentities = {
					[directory]: {
						key: "github.com/owner/repo",
						name: "Repo",
						root: directory,
					},
				};
				expect((yield* projectInfos)[0]?.repositoryIdentities).toEqual(
					repositoryIdentities,
				);
				expect((yield* allProjects)[0]?.repositoryIdentities).toEqual(
					repositoryIdentities,
				);
				execFileSync("git", ["remote", "set-url", "origin", "invalid remote"], {
					cwd: directory,
				});
				expect((yield* projectInfos)[0]?.repositoryIdentities).toEqual(
					repositoryIdentities,
				);
				const saved = yield* saveProject({
					slug: registered.project.slug,
					folders: [directory],
				});
				// A non-hosted origin falls back to the repository's own git dir.
				const local = {
					[directory]: {
						key: join(directory, ".git"),
						name: basename(directory),
						root: directory,
					},
				};
				expect(saved.project.repositoryIdentities).toEqual(local);
				expect((yield* projectInfos)[0]?.repositoryIdentities).toEqual(local);
			}).pipe(Effect.provide(Layer.fresh(testLayer)));
		},
	);

	it.effect("keeps missing projects and computes missing at list time", () => {
		const directory = mkdtempSync(join(tmpdir(), "conduit-registry-missing-"));
		fixtureDirs.push(directory);
		const missingDirectory = join(directory, "missing");
		return Effect.gen(function* () {
			yield* addWithoutOpening({
				...testProject,
				folders: [directory],
			});
			yield* addWithoutOpening({
				...testProject,
				slug: "missing",
				folders: [missingDirectory],
			});
			const projects = yield* projectInfos;
			expect(projects).toHaveLength(2);
			expect(
				projects.find((project) => project.slug === testProject.slug),
			).toHaveProperty("missing", false);
			expect(
				projects.find((project) => project.slug === "missing"),
			).toHaveProperty("missing", true);
			mkdirSync(missingDirectory);
			expect(
				(yield* projectInfos).find((project) => project.slug === "missing"),
			).toHaveProperty("missing", false);
			rmSync(directory, { recursive: true });
			expect((yield* projectInfos).every((project) => project.missing)).toBe(
				true,
			);
		}).pipe(Effect.provide(Layer.fresh(testLayer)));
	});

	it.effect(
		"reads published project git without asking SessionGit to refresh",
		() => {
			const directory = mkdtempSync(join(tmpdir(), "conduit-registry-git-"));
			fixtureDirs.push(directory);
			execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], {
				cwd: directory,
			});
			writeFileSync(join(directory, "tracked"), "content");
			execFileSync("git", ["add", "tracked"], { cwd: directory });
			execFileSync(
				"git",
				[
					"-c",
					"user.name=Test",
					"-c",
					"user.email=test@example.com",
					"commit",
					"-qm",
					"initial",
				],
				{ cwd: directory },
			);
			const cached: StoredProject = {
				...testProject,
				slug: "cached",
				folders: [directory],
			};
			const uncached: StoredProject = {
				...testProject,
				slug: "uncached",
				folders: [join(directory, "other")],
			};

			return Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const git = { branch: "main", dirty: false };
				yield* sql`INSERT INTO session_git_published (directory, git, version)
					VALUES (${realpathSync(directory)}, ${JSON.stringify(git)}, 1)`;
				yield* addWithoutOpening(cached);
				yield* addWithoutOpening(uncached);
				const projects = yield* projectInfos.pipe(
					Effect.provideService(SessionGit, {
						read: () => Effect.die("Project reads must use published git"),
						changes: Stream.empty,
						runReads: Effect.void,
						invalidate: () => Effect.die("Project reads must not refresh git"),
					}),
				);
				expect(
					projects.find((project) => project.slug === "cached"),
				).toHaveProperty("git", {
					...git,
					folders: [{ ...git, root: directory, label: basename(directory) }],
				});
				expect(
					projects.find((project) => project.slug === "uncached"),
				).not.toHaveProperty("git");
			}).pipe(Effect.provide(Layer.fresh(testLayer)));
		},
	);
});

describe("explicit project registration", () => {
	it.effect("can add the same directory after removal", () => {
		const directory = mkdtempSync(join(tmpdir(), "conduit-registry-save-"));
		fixtureDirs.push(directory);
		return Effect.gen(function* () {
			const first = yield* saveProject({ folders: [directory] });
			yield* removeProjectFromEffectRegistry(first.project.slug);
			expect(yield* allProjects).toEqual([]);
			const added = yield* saveProject({ folders: [directory] });
			expect(added.project.folders[0]).toBe(realpathSync(directory));
			expect(yield* allProjects).toEqual([added.project]);
		}).pipe(Effect.provide(Layer.fresh(testLayer)));
	});
});

describe("evictOldestSessions", () => {
	it.effect("returns empty array (stub)", () =>
		Effect.gen(function* () {
			const result = yield* evictOldestSessions(5);
			expect(result).toEqual([]);
		}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);
});

describe("isStarting", () => {
	it.effect("returns true for a project in Registering state", () =>
		Effect.gen(function* () {
			yield* addWithoutOpening(testProject);
			const result = yield* isStarting(testProject.slug);
			expect(result).toBe(true);
		}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);

	it.effect("returns false for a project in Ready state", () =>
		Effect.gen(function* () {
			yield* addWithoutOpening(testProject);
			yield* markReady(testProject.slug);
			const result = yield* isStarting(testProject.slug);
			expect(result).toBe(false);
		}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);

	it.effect("returns false for unknown slug", () =>
		Effect.gen(function* () {
			const result = yield* isStarting("nonexistent");
			expect(result).toBe(false);
		}).pipe(Effect.provide(Layer.fresh(testLayer))),
	);
});
