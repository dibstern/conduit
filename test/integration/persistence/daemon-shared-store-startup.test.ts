// Failure modes: docs/plans/2026-10-16-shared-store-cutover-failure-modes.md.

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import {
	Context,
	Effect,
	HashMap,
	Layer,
	ManagedRuntime,
	Option,
	Ref,
} from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WORKTREE_CLEANUP } from "../../../src/lib/contracts/worktree.js";
import { defaultDaemonConfig } from "../../../src/lib/daemon/config-persistence.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { makeDaemonSharedStoreLayer } from "../../../src/lib/domain/daemon/Layers/daemon-shared-store-layer.js";
import { PortScannerTag } from "../../../src/lib/domain/daemon/Layers/port-scanner-layer.js";
import { makeProviderAdaptersLive } from "../../../src/lib/domain/daemon/Layers/provider-adapters-layer.js";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import { DaemonEventBusLive } from "../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import {
	countRunningProjectSessions,
	hasColdAutoSettleCandidate,
	hasProviderRecoveryCandidate,
	listDaemonSessions,
	resolveDaemonOpenCodeSession,
} from "../../../src/lib/domain/daemon/Services/daemon-session-reader.js";
import { makeDaemonConfigFromOptions } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import { DaemonStoreAvailability } from "../../../src/lib/domain/daemon/Services/daemon-store-availability.js";
import { InstanceHealthCheckLive } from "../../../src/lib/domain/daemon/Services/instance-health-service.js";
import { makeOpenCodeRuntimeStateLive } from "../../../src/lib/domain/daemon/Services/instance-manager-service.js";
import { OpenCodeInstancesTag } from "../../../src/lib/domain/daemon/Services/opencode-instances-service.js";
import { PageTool } from "../../../src/lib/domain/daemon/Services/page-tool.js";
import {
	makeProjectRegistryLive,
	ProjectRegistryTag,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	makeSessionActivity,
	SessionActivityTag,
} from "../../../src/lib/domain/daemon/Services/session-activity.js";
import {
	makeSharedSessionDirectoryLive,
	SessionDirectory,
} from "../../../src/lib/domain/daemon/Services/session-directory.js";
import { readColdWorktreeCleanupCandidates } from "../../../src/lib/domain/daemon/Services/worktree-cleanup-reader.js";
import * as persistence from "../../../src/lib/domain/persistence/Services/persistence-service.js";
import { PortWatcher } from "../../../src/lib/domain/persistence/Services/port-watcher.js";
import { SessionEventBusLive } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { PushManagerTag } from "../../../src/lib/domain/server/Services/push-service.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import * as persistenceLayers from "../../../src/lib/persistence/effect/live.js";
import {
	makePersistenceEffectLayer,
	makePersistenceProjectLayer,
	PersistenceStore,
} from "../../../src/lib/persistence/effect/live.js";
import * as migrations from "../../../src/lib/persistence/effect/migrations.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import * as importer from "../../../src/lib/persistence/migrations/daemon-store-import.js";
import { daemonStorePath } from "../../../src/lib/persistence/project-storage.js";
import { CursorAccountResources } from "../../../src/lib/provider/cursor/cursor-account-resources.js";
import { createCursorSdkPort } from "../../../src/lib/provider/cursor/cursor-sdk.js";
import type { StoredProject } from "../../../src/lib/types.js";
import { cursorAccountResourcesFixture } from "../../helpers/cursor-account-resources-fixture.js";
import { daemonStoreManifest } from "../../helpers/daemon-store-import-manifest.js";
import {
	makeMockAccountDirectory,
	makeOpenCodeInstancesStub,
} from "../../helpers/mock-factories.js";

afterEach(() => vi.restoreAllMocks());

function project(root: string, slug: string): StoredProject {
	const folder = join(root, "folders", slug);
	mkdirSync(folder, { recursive: true });
	return { slug, title: slug, folders: [folder] };
}

function config(projects: readonly StoredProject[]) {
	return {
		...defaultDaemonConfig(),
		projects: projects.map((project) => ({
			slug: project.slug,
			title: project.title,
			folders: project.folders,
			path: project.folders[0],
			addedAt: 1,
		})),
	};
}

const legacyProjectStorePath = (root: string, slug: string) =>
	join(root, "projects", slug, "events.db");

function sourceFiles(root: string): string[] {
	const projects = join(root, "projects");
	return existsSync(projects)
		? readdirSync(projects)
				.filter((slug) => existsSync(legacyProjectStorePath(root, slug)))
				.map((slug) => `projects/${slug}/events.db`)
				.sort()
		: [];
}

function history(sessionId: string, provider = "opencode") {
	return [
		canonicalEvent(
			"session.created",
			sessionId,
			{
				sessionId,
				title: sessionId,
				provider,
				providerSessionId: `${sessionId}-native`,
			},
			{ provider, createdAt: 1000 },
		),
		canonicalEvent(
			"message.created",
			sessionId,
			{
				sessionId,
				messageId: `${sessionId}-message`,
				role: "assistant",
			},
			{ provider, createdAt: 2000 },
		),
		canonicalEvent(
			"text.delta",
			sessionId,
			{
				messageId: `${sessionId}-message`,
				partId: `${sessionId}-text`,
				text: `history of ${sessionId}`,
			},
			{ provider, createdAt: 2000 },
		),
	];
}

async function writeHistory(root: string, slug: string, sessionId: string) {
	const filename = legacyProjectStorePath(root, slug);
	mkdirSync(dirname(filename), { recursive: true });
	const runtime = ManagedRuntime.make(
		makePersistenceEffectLayer(filename, slug),
	);
	try {
		await runtime.runPromise(
			Effect.gen(function* () {
				const store = yield* EventStoreEffectTag;
				const runner = yield* ProjectionRunnerEffectTag;
				yield* runner.recover();
				yield* runner.projectBatch(
					yield* store.appendBatch(history(sessionId)),
				);
			}),
		);
	} finally {
		await runtime.dispose();
	}
}

function startup(root: string, projects: readonly StoredProject[]) {
	const store = makeDaemonSharedStoreLayer(root, config(projects));
	const registry = makeProjectRegistryLive(projects);
	const directory = makeSharedSessionDirectoryLive.pipe(
		Layer.provide(Layer.merge(store, registry)),
	);
	return ManagedRuntime.make(
		makeProviderAdaptersLive(root).pipe(
			Layer.provideMerge(
				Layer.mergeAll(
					store,
					registry,
					directory,
					Layer.succeed(PortWatcher)({
						mark: () => Effect.succeed({ kind: "unclaimed" } as const),
						known: () => true,
						watch: Effect.never,
					}),
					Layer.succeed(PageTool)({
						publish: () => Effect.die("This fixture publishes no pages"),
						preview: () => Effect.die("This fixture previews no pages"),
					}),
					Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
					Layer.succeed(CursorAccountResources)(
						cursorAccountResourcesFixture(createCursorSdkPort()),
					),
					Layer.effect(SessionActivityTag, makeSessionActivity),
					DaemonSettingsLive(makeDaemonConfigFromOptions({ port: 0 })).pipe(
						Layer.provide(
							Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
						),
					),
					makeOpenCodeRuntimeStateLive(),
					DaemonEventBusLive,
					SessionEventBusLive,
					Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
					InstanceHealthCheckLive,
					Layer.succeed(PortScannerTag)({
						getKnownPorts: () => Effect.succeed(new Set<number>()),
						scanNow: () =>
							Effect.succeed({ discovered: [], lost: [], active: [] }),
					}),
					Layer.succeed(OpenCodeInstancesTag)(makeOpenCodeInstancesStub()),
					Layer.succeed(PushManagerTag)({
						subscribe: () => Effect.void,
						unsubscribe: () => Effect.void,
						broadcast: () => Effect.void,
						getPublicKey: Effect.succeed(undefined),
						addSubscription: () => Effect.void,
						removeSubscription: () => Effect.void,
						sendToAll: () => Effect.void,
						getLegacyManager: Effect.succeed(Option.none()),
					}),
				),
			),
		),
	);
}

function watchReaderPreparation() {
	const migrate = migrations.makeEffectSqlMigrator;
	const migrationRuns = vi.fn();
	const migrationSpy = vi
		.spyOn(migrations, "makeEffectSqlMigrator")
		.mockImplementation((...args) =>
			Effect.sync(migrationRuns).pipe(Effect.andThen(migrate(...args))),
		);
	const stamp = persistence.stampProjectProvenance;
	const stampRuns = vi.fn();
	const stampSpy = vi
		.spyOn(persistence, "stampProjectProvenance")
		.mockImplementation((...args) =>
			Effect.sync(stampRuns).pipe(Effect.andThen(stamp(...args))),
		);
	return {
		migrationRuns,
		stampRuns,
		restore: () => {
			migrationSpy.mockRestore();
			stampSpy.mockRestore();
		},
	};
}

describe("daemon shared-store startup", () => {
	it("blocks a corrupt project's history reads while another project remains available", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-unavailable-"));
		const alpha = project(root, "alpha");
		const beta = project(root, "beta");
		try {
			await writeHistory(root, "alpha", "healthy-session");
			mkdirSync(dirname(legacyProjectStorePath(root, "beta")), {
				recursive: true,
			});
			writeFileSync(
				legacyProjectStorePath(root, "beta"),
				"not a SQLite database",
			);
			mkdirSync(dirname(legacyProjectStorePath(root, "retained-corrupt")), {
				recursive: true,
			});
			writeFileSync(
				legacyProjectStorePath(root, "retained-corrupt"),
				"also not SQLite",
			);
			const runtime = startup(root, [alpha, beta]);
			try {
				const unavailable = await runtime.runPromise(DaemonStoreAvailability);
				const reason = unavailable.get("beta");
				expect(reason).toBe("History import failed (corrupt)");
				expect(unavailable.get("retained-corrupt")).toBe(
					"History import failed (corrupt)",
				);
				expect(unavailable.has("alpha")).toBe(false);
				const sessions = await runtime.runPromise(listDaemonSessions());
				expect(sessions.sessions.map(({ id }) => id)).toEqual([
					"healthy-session",
				]);
				expect(sessions.availability).toEqual([
					{ projectSlug: "alpha", available: true },
					{ projectSlug: "beta", available: false, error: reason },
				]);
				await runtime.runPromise(
					Effect.gen(function* () {
						// Opening an unavailable project is refused before it writes:
						// project-services.test.ts "refuses to open an unavailable project".
						const sql = yield* SqlClient.SqlClient;
						expect(
							yield* sql`SELECT id FROM sessions WHERE project_id = 'beta'`,
						).toEqual([]);
						expect(
							yield* sql`SELECT event_id FROM events WHERE project_id = 'beta'`,
						).toEqual([]);
						// An unavailable list must not issue even a read against the store.
						yield* sql`ALTER TABLE sessions RENAME TO unavailable_sessions`;
						expect(yield* listDaemonSessions({ scope: "beta" })).toMatchObject({
							sessions: [],
							availability: [
								{ projectSlug: "beta", available: false, error: reason },
							],
						});
					}),
				);
				expect(existsSync(join(root, "projects", "beta", "project.json"))).toBe(
					false,
				);
				expect(readFileSync(legacyProjectStorePath(root, "beta"), "utf8")).toBe(
					"not a SQLite database",
				);
			} finally {
				await runtime.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("ends a subagent's Run whose Task Run the recovery ended", async () => {
		// hyx7k.15: the daemon died after it stored the runner's loss and before it projected it.
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-child-run-"));
		const alpha = project(root, "alpha");
		const key = { taskId: "agent", runId: "launch" };
		const at = (createdAt: number, runId?: string) => ({
			provider: "claude",
			createdAt,
			...(runId === undefined ? {} : { metadata: { runId } }),
		});
		const crashed = ManagedRuntime.make(
			makePersistenceEffectLayer(daemonStorePath(root), "alpha"),
		);
		try {
			await crashed.runPromise(
				Effect.gen(function* () {
					const store = yield* EventStoreEffectTag;
					const runner = yield* ProjectionRunnerEffectTag;
					yield* runner.recover();
					yield* runner.projectBatch(
						yield* store.appendBatch([
							canonicalEvent(
								"session.created",
								"root",
								{ sessionId: "root", title: "root", provider: "claude" },
								at(1000),
							),
							canonicalEvent(
								"session.created",
								"child",
								{
									sessionId: "child",
									title: "child",
									provider: "claude",
									parentId: "root",
								},
								at(1000),
							),
							canonicalEvent(
								"evidence.process_started",
								"root",
								{ runnerId: "rn", label: "rn:1", reattached: false },
								at(1001),
							),
							canonicalEvent(
								"evidence.task_event",
								"root",
								{
									label: "rn:1",
									key,
									event: {
										tag: "started",
										taskType: "local_agent",
										description: "Review",
										backgrounded: true,
										ambient: false,
									},
								},
								at(1002),
							),
							canonicalEvent(
								"message.created",
								"child",
								{ sessionId: "child", messageId: "prompt", role: "user" },
								at(1003, "child-run"),
							),
							canonicalEvent(
								"run.started",
								"child",
								{
									inputId: "prompt",
									requestedRunId: "child-run",
									taskRun: key,
								},
								at(1003, "child-run"),
							),
						]),
					);
					yield* store.appendBatch([
						canonicalEvent(
							"evidence.process_lost",
							"root",
							{ runnerId: "rn", retiredAt: 2000 },
							at(2000),
						),
					]);
					const sql = yield* SqlClient.SqlClient;
					expect(
						yield* sql`SELECT status FROM provider_runs WHERE id = 'child-run'`,
					).toEqual([{ status: "running" }]);
				}),
			);
		} finally {
			await crashed.dispose();
		}
		const runtime = startup(root, [alpha]);
		try {
			await runtime.runPromise(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					expect(
						yield* sql`SELECT json_extract(value_json, '$.outcome') AS outcome
							FROM run_ledger_records WHERE session_id = 'root' AND kind = 'taskRun'`,
					).toEqual([{ outcome: "lost" }]);
					expect(
						yield* sql`SELECT status FROM provider_runs WHERE id = 'child-run'`,
					).toEqual([{ status: "interrupted" }]);
				}),
			);
		} finally {
			await runtime.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports a failed legacy rewrite as unavailable rather than an absent source", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-legacy-failed-"));
		const alpha = project(root, "alpha");
		const beta = project(root, "beta");
		const legacy = join(beta.folders[0], ".conduit", "events.db");
		try {
			await writeHistory(root, "alpha", "healthy-session");
			mkdirSync(dirname(legacy));
			writeFileSync(legacy, "corrupt legacy database");
			const imports = vi.spyOn(importer, "importRegisteredProjectStores");
			const runtime = startup(root, [alpha, beta]);
			try {
				const unavailable = await runtime.runPromise(DaemonStoreAvailability);
				expect(unavailable.get("beta")).toMatch(
					/^Legacy history migration failed: Store rewrite failed:/,
				);
				expect(imports).toHaveBeenCalledTimes(1);
				expect(
					imports.mock.calls[0]?.[1].map(({ projectId }) => projectId),
				).toEqual(["alpha"]);
				expect(await runtime.runPromise(listDaemonSessions())).toMatchObject({
					sessions: [{ id: "healthy-session" }],
					availability: [
						{ projectSlug: "alpha", available: true },
						{
							projectSlug: "beta",
							available: false,
							error: unavailable.get("beta"),
						},
					],
				});
				expect(existsSync(legacyProjectStorePath(root, "beta"))).toBe(false);
				expect(readFileSync(legacy, "utf8")).toBe("corrupt legacy database");
			} finally {
				await runtime.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("defers lineage writes and preserves their source when an existing shared owner becomes unavailable", async () => {
		const root = mkdtempSync(
			join(tmpdir(), "conduit-shared-lineage-unavailable-"),
		);
		const alpha = project(root, "alpha");
		const beta = project(root, "beta");
		try {
			await writeHistory(root, "alpha", "parent");
			await writeHistory(root, "beta", "child");
			const first = startup(root, [alpha, beta]);
			try {
				await first.runPromise(PersistenceStore);
			} finally {
				await first.dispose();
			}
			const before = daemonStoreManifest(daemonStorePath(root));
			const legacy = join(beta.folders[0], ".conduit", "events.db");
			mkdirSync(dirname(legacy));
			writeFileSync(legacy, "corrupt restored legacy database");
			const lineage = JSON.stringify({
				child: { parentID: "parent", forkMessageId: "parent-message" },
			});
			const lineagePath = join(root, "fork-metadata.json");
			writeFileSync(lineagePath, lineage);
			const second = startup(root, [alpha, beta]);
			try {
				expect(
					(await second.runPromise(DaemonStoreAvailability)).get("beta"),
				).toMatch(/^Legacy history migration failed:/);
				expect(daemonStoreManifest(daemonStorePath(root))).toEqual(before);
				expect(readFileSync(lineagePath, "utf8")).toBe(lineage);
				expect(existsSync(join(root, "fork-metadata-unresolved.json"))).toBe(
					false,
				);
			} finally {
				await second.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("blocks a source that changed before its import committed", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-uncommitted-"));
		const alpha = project(root, "alpha");
		try {
			vi.spyOn(importer, "importRegisteredProjectStores").mockReturnValue(
				Effect.succeed([
					{
						projectId: "alpha",
						outcome: "source-changed",
						error: new importer.DaemonStoreImportError({
							projectId: "alpha",
							kind: "source-changed",
							message: "Source changed during import",
						}),
					},
				]),
			);
			const runtime = startup(root, [alpha]);
			try {
				expect(await runtime.runPromise(DaemonStoreAvailability)).toEqual(
					new Map([["alpha", "History import failed (source-changed)"]]),
				);
			} finally {
				await runtime.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps committed history available after a backup-only failure and a changed source on restart", async () => {
		const root = mkdtempSync(
			join(tmpdir(), "conduit-shared-backup-available-"),
		);
		const alpha = project(root, "alpha");
		const completedAt = 1_792_108_800_000;
		try {
			await writeHistory(root, "alpha", "original-session");
			writeFileSync(
				`${legacyProjectStorePath(root, "alpha")}.imported-${completedAt}`,
				"existing backup",
			);
			const results: importer.ProjectStoreImportResult[][] = [];
			const importStores = importer.importRegisteredProjectStores;
			vi.spyOn(importer, "importRegisteredProjectStores").mockImplementation(
				(configDir, sources) =>
					importStores(configDir, sources, { now: () => completedAt }).pipe(
						Effect.tap((imported) =>
							Effect.sync(() => results.push([...imported])),
						),
					),
			);
			const first = startup(root, [alpha]);
			try {
				expect(await first.runPromise(DaemonStoreAvailability)).toEqual(
					new Map(),
				);
				expect(results[0]).toMatchObject([
					{ outcome: "seeded", backupError: { kind: "io" } },
				]);
				expect(
					(await first.runPromise(listDaemonSessions())).availability,
				).toEqual([{ projectSlug: "alpha", available: true }]);
			} finally {
				await first.dispose();
			}
			const database = new Database(legacyProjectStorePath(root, "alpha"));
			try {
				database.pragma("user_version = 99");
			} finally {
				database.close();
			}
			const changed = readFileSync(legacyProjectStorePath(root, "alpha"));
			const second = startup(root, [alpha]);
			try {
				expect(await second.runPromise(DaemonStoreAvailability)).toEqual(
					new Map(),
				);
				expect(results[1]).toMatchObject([{ outcome: "source-changed" }]);
				expect(await second.runPromise(listDaemonSessions())).toMatchObject({
					sessions: [{ id: "original-session" }],
					availability: [{ projectSlug: "alpha", available: true }],
				});
				expect(readFileSync(legacyProjectStorePath(root, "alpha"))).toEqual(
					changed,
				);
			} finally {
				await second.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		false,
		true,
	])("imports retained stores after registered owners and hides them with existing destination=%s", async (existing) => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-retained-"));
		const alpha = project(root, "alpha");
		try {
			if (existing) {
				const previous = startup(root, [alpha]);
				try {
					await previous.runPromise(PersistenceStore);
				} finally {
					await previous.dispose();
				}
			}
			await writeHistory(root, "alpha", "shared-session");
			await writeHistory(root, "z-retained", "shared-session");
			await writeHistory(root, "z-retained", "retained-shared");
			await writeHistory(root, "a-retained", "shared-session");
			await writeHistory(root, "a-retained", "retained-shared");
			for (let index = 0; index < 8; index++)
				await writeHistory(root, "a-retained", `retained-only-${index}`);
			expect(
				statSync(legacyProjectStorePath(root, "a-retained")).size,
			).toBeGreaterThan(statSync(legacyProjectStorePath(root, "alpha")).size);
			const imports = vi.spyOn(importer, "importRegisteredProjectStores");
			const runtime = startup(root, [alpha]);
			try {
				expect(await runtime.runPromise(DaemonStoreAvailability)).toEqual(
					new Map(),
				);
				expect(
					imports.mock.calls[0]?.[1].map(({ projectId, retained }) => [
						projectId,
						retained,
					]),
				).toEqual([
					["alpha", undefined],
					["a-retained", true],
					["z-retained", true],
				]);
				await runtime.runPromise(
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						expect(
							yield* sql`SELECT project_id FROM sessions WHERE id = 'shared-session'`,
						).toEqual([{ project_id: "alpha" }]);
						expect(
							yield* sql`SELECT project_id FROM sessions WHERE id = 'retained-shared'`,
						).toEqual([{ project_id: "a-retained" }]);
						expect(
							yield* sql`SELECT project_id FROM sessions WHERE id = 'retained-only-0'`,
						).toEqual([{ project_id: "a-retained" }]);
						for (const options of [
							{},
							{ search: "retained" },
							{ scope: "a-retained" },
						]) {
							const list = yield* listDaemonSessions(options);
							expect(list.sessions.map(({ id }) => id)).toEqual(
								"search" in options || "scope" in options
									? []
									: ["shared-session"],
							);
							expect(
								list.availability.map(({ projectSlug }) => projectSlug),
							).not.toContain("a-retained");
						}
						const directory = yield* SessionDirectory;
						expect(yield* directory.projectOf("shared-session")).toEqual(
							Option.some("alpha"),
						);
						expect(yield* directory.projectOf("retained-shared")).toEqual(
							Option.none(),
						);
						expect(yield* directory.projectOf("retained-only-0")).toEqual(
							Option.none(),
						);
						expect(
							yield* resolveDaemonOpenCodeSession(
								"opencode",
								"retained-shared-native",
							),
						).toBeUndefined();
					}),
				);
				expect(sourceFiles(root)).toEqual([]);
			} finally {
				await runtime.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("imports retained-only history without promoting an unregistered seed", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-retained-only-"));
		try {
			await writeHistory(root, "retained", "retained-session");
			const runtime = startup(root, []);
			try {
				expect(await runtime.runPromise(DaemonStoreAvailability)).toEqual(
					new Map(),
				);
				expect(
					await runtime.runPromise(
						Effect.flatMap(
							SqlClient.SqlClient,
							(sql) => sql`SELECT id, project_id FROM sessions`,
						),
					),
				).toEqual([{ id: "retained-session", project_id: "retained" }]);
				expect(await runtime.runPromise(listDaemonSessions())).toMatchObject({
					sessions: [],
					availability: [],
				});
				expect(
					await runtime.runPromise(
						Effect.flatMap(SessionDirectory, (directory) =>
							directory.projectOf("retained-session"),
						),
					),
				).toEqual(Option.none());
				expect(
					readFileSync(join(root, "daemon-store-import-report.txt"), "utf8"),
				).toMatch(/retained: imported/);
				expect(sourceFiles(root)).toEqual([]);
			} finally {
				await runtime.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("imports histories before lineage and readers, then borrows one store without recreating project files", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-startup-"));
		const projects = [project(root, "alpha"), project(root, "beta")] as const;
		try {
			await writeHistory(root, "alpha", "parent");
			await writeHistory(root, "beta", "child");
			writeFileSync(
				join(root, "fork-metadata.json"),
				JSON.stringify({
					child: { parentID: "parent", forkMessageId: "parent-message" },
					later: { parentID: "parent", forkMessageId: "parent-message" },
				}),
			);
			const imported: importer.ProjectStoreImportResult[][] = [];
			const importStores = importer.importRegisteredProjectStores;
			const importCalls = vi
				.spyOn(importer, "importRegisteredProjectStores")
				.mockImplementation((...args) => {
					expect(existsSync(daemonStorePath(root))).toBe(false);
					return importStores(...args).pipe(
						Effect.tap((results) =>
							Effect.sync(() => imported.push([...results])),
						),
					);
				});
			const runtime = startup(root, projects);
			try {
				const store = await runtime.runPromise(PersistenceStore);
				expect(Context.get(store, SqlClient.SqlClient)).toBe(
					await runtime.runPromise(SqlClient.SqlClient),
				);
				expect(importCalls).toHaveBeenCalledTimes(1);
				expect(
					imported[0]
						?.map(({ projectId, outcome }) => [projectId, outcome])
						.sort(),
				).toEqual([
					["alpha", expect.stringMatching(/^(seeded|imported)$/)],
					["beta", expect.stringMatching(/^(seeded|imported)$/)],
				]);
				expect(
					imported[0]?.filter(({ outcome }) => outcome === "seeded"),
				).toHaveLength(1);
				importCalls.mockRestore();
				expect(sourceFiles(root)).toEqual([]);
				expect(
					readFileSync(join(root, "daemon-store-import-report.txt"), "utf8"),
				).toMatch(/alpha.*(?:seeded|imported)/);
				expect(
					readFileSync(join(root, "daemon-store-import-report.txt"), "utf8"),
				).toMatch(/beta.*(?:seeded|imported)/);
				for (const slug of ["alpha", "beta"])
					expect(
						readdirSync(dirname(legacyProjectStorePath(root, slug))).some(
							(name) => name.startsWith("events.db.imported-"),
						),
					).toBe(true);
				const lineage = await runtime.runPromise(
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						return yield* sql`SELECT project_id, parent_id, forked_from, root_id, fork_point_event, fork_point_timestamp FROM sessions WHERE id = 'child'`;
					}),
				);
				// ADR-0007: a Fork keeps its Source as lineage, not containment.
				expect(lineage).toEqual([
					{
						project_id: "beta",
						parent_id: null,
						forked_from: "parent",
						root_id: "child",
						fork_point_event: "parent-message",
						fork_point_timestamp: 2000,
					},
				]);
				expect(existsSync(join(root, "fork-metadata.json"))).toBe(false);
				expect(
					JSON.parse(
						readFileSync(join(root, "fork-metadata-unresolved.json"), "utf8"),
					),
				).toEqual({
					later: { parentID: "parent", forkMessageId: "parent-message" },
				});
				const preparation = watchReaderPreparation();
				for (const [slug, id] of [
					["alpha", "parent"],
					["beta", "child"],
				] as const) {
					const own = await runtime.runPromise(
						listDaemonSessions({ scope: slug }),
					);
					expect(
						own.sessions.map((session) => [session.id, session.projectSlug]),
					).toEqual([[id, slug]]);
					expect(
						await runtime.runPromise(
							resolveDaemonOpenCodeSession("opencode", `${id}-native`),
						),
					).toEqual({ projectSlug: slug, sessionId: id });
				}
				const list = await runtime.runPromise(listDaemonSessions());
				expect(
					list.sessions.map(({ id, projectSlug }) => [id, projectSlug]).sort(),
				).toEqual([
					["child", "beta"],
					["parent", "alpha"],
				]);
				await runtime.runPromise(
					Effect.gen(function* () {
						const directory = yield* SessionDirectory;
						expect(yield* directory.projectOf("parent")).toEqual(
							Option.some("alpha"),
						);
						expect(yield* directory.projectOf("child")).toEqual(
							Option.some("beta"),
						);
						expect(yield* directory.projectOf("missing")).toEqual(
							Option.none(),
						);
						const registry = yield* ProjectRegistryTag;
						const beforeRemoval = yield* Ref.get(registry);
						yield* Ref.update(registry, HashMap.remove("beta"));
						expect(yield* directory.projectOf("child")).toEqual(Option.none());
						yield* Ref.set(registry, beforeRemoval);
						expect(yield* directory.projectOf("child")).toEqual(
							Option.some("beta"),
						);
					}),
				);
				const projectRuntime = ManagedRuntime.make(
					makePersistenceProjectLayer("beta").pipe(
						Layer.provideMerge(Layer.succeedContext(store)),
					),
				);
				try {
					const sessions = await projectRuntime.runPromise(
						Effect.flatMap(ReadQueryEffectTag, (query) =>
							query.listSessions({ projectIds: ["beta"] }),
						),
					);
					expect(sessions.map(({ id }) => id)).toEqual(["child"]);
				} finally {
					await projectRuntime.dispose();
				}
				expect(
					await runtime.runPromise(
						Effect.flatMap(
							SqlClient.SqlClient,
							(sql) => sql`SELECT id FROM sessions ORDER BY id`,
						),
					),
				).toEqual([{ id: "child" }, { id: "parent" }]);
				expect(preparation.migrationRuns).not.toHaveBeenCalled();
				expect(preparation.stampRuns).not.toHaveBeenCalled();
				preparation.restore();
				expect(sourceFiles(root)).toEqual([]);
			} finally {
				await runtime.dispose();
			}
			expect(sourceFiles(root)).toEqual([]);
			const before = daemonStoreManifest(daemonStorePath(root));
			const restarted = startup(root, projects);
			try {
				await restarted.runPromise(PersistenceStore);
				expect(daemonStoreManifest(daemonStorePath(root))).toEqual(before);
				expect(sourceFiles(root)).toEqual([]);
			} finally {
				await restarted.dispose();
			}
			expect(sourceFiles(root)).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("prepares and closes an existing destination before importing a new project, then retries archived lineage", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-prepare-"));
		const alpha = project(root, "alpha");
		const beta = project(root, "beta");
		try {
			await writeHistory(root, "alpha", "parent");
			writeFileSync(
				join(root, "fork-metadata.json"),
				JSON.stringify({
					later: { parentID: "parent", forkMessageId: "parent-message" },
				}),
			);
			const first = startup(root, [alpha]);
			try {
				await first.runPromise(PersistenceStore);
				const borrowed = await first.runPromise(PersistenceStore);
				const projectRuntime = ManagedRuntime.make(
					makePersistenceProjectLayer("alpha").pipe(
						Layer.provideMerge(Layer.succeedContext(borrowed)),
					),
				);
				try {
					await projectRuntime.runPromise(
						Effect.flatMap(EventStoreEffectTag, (store) =>
							store.appendBatch(history("unprojected")),
						),
					);
				} finally {
					await projectRuntime.dispose();
				}
			} finally {
				await first.dispose();
			}
			await writeHistory(root, "beta", "later");
			const preparedConnections: SqlClient.SqlClient[] = [];
			const makeStore = persistenceLayers.makePersistenceStoreLayer;
			vi.spyOn(
				persistenceLayers,
				"makePersistenceStoreLayer",
			).mockImplementation((...args) =>
				Layer.effectDiscard(
					Effect.gen(function* () {
						preparedConnections.push(yield* SqlClient.SqlClient);
					}),
				).pipe(Layer.provideMerge(makeStore(...args))),
			);
			const importStores = importer.importRegisteredProjectStores;
			const imports = vi
				.spyOn(importer, "importRegisteredProjectStores")
				.mockImplementation((...args) =>
					Effect.gen(function* () {
						expect(preparedConnections.length).toBeGreaterThan(0);
						for (const sql of preparedConnections)
							expect((yield* Effect.exit(sql`SELECT 1`))._tag).toBe("Failure");
						const database = new Database(daemonStorePath(root));
						try {
							expect(
								database
									.prepare("SELECT id FROM sessions WHERE id = 'unprojected'")
									.all(),
							).toEqual([{ id: "unprojected" }]);
							database.exec("BEGIN EXCLUSIVE; ROLLBACK;");
						} finally {
							database.close();
						}
						return yield* importStores(...args);
					}),
				);
			const second = startup(root, [alpha, beta]);
			try {
				await second.runPromise(PersistenceStore);
				expect(imports).toHaveBeenCalledTimes(1);
				expect(
					await second.runPromise(
						Effect.flatMap(
							SqlClient.SqlClient,
							(sql) =>
								sql`SELECT project_id, parent_id, forked_from, fork_point_event FROM sessions WHERE id = 'later'`,
						),
					),
				).toEqual([
					{
						project_id: "beta",
						parent_id: null,
						forked_from: "parent",
						fork_point_event: "parent-message",
					},
				]);
				expect(existsSync(join(root, "fork-metadata-unresolved.json"))).toBe(
					false,
				);
				expect(sourceFiles(root)).toEqual([]);
			} finally {
				await second.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports a directory SQL failure as its typed read error, not an ambiguous owner", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-directory-"));
		const runtime = startup(root, [project(root, "alpha")]);
		try {
			const result = await runtime.runPromise(
				Effect.gen(function* () {
					const directory = yield* SessionDirectory;
					const sql = yield* SqlClient.SqlClient;
					yield* sql`ALTER TABLE sessions RENAME TO unavailable_sessions`;
					return yield* Effect.result(directory.projectOf("parent"));
				}),
			);
			expect(result).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "SessionDirectoryReadError", sessionId: "parent" },
			});
		} finally {
			await runtime.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("runs every cold reader on the shared connection without migrations, stamping or foreign-project results", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-readers-"));
		const projects = [project(root, "alpha"), project(root, "beta")] as const;
		try {
			for (const { slug } of projects)
				await writeHistory(root, slug, `${slug}-session`);
			const runtime = startup(root, projects);
			try {
				const store = await runtime.runPromise(PersistenceStore);
				for (const { slug } of projects) {
					const launch = join(root, `${slug}-launch`);
					mkdirSync(launch);
					const projectRuntime = ManagedRuntime.make(
						makePersistenceProjectLayer(slug).pipe(
							Layer.provideMerge(Layer.succeedContext(store)),
						),
					);
					try {
						await projectRuntime.runPromise(
							Effect.gen(function* () {
								const events = yield* EventStoreEffectTag;
								const runner = yield* ProjectionRunnerEffectTag;
								yield* runner.recover();
								yield* runner.projectBatch(
									yield* events.appendBatch([
										canonicalEvent(
											"session.workspace_changed",
											`${slug}-session`,
											{
												sessionId: `${slug}-session`,
												worktrees: { [root]: launch },
												cause: "launch",
												origin: "conduit",
											},
											{ provider: "opencode", createdAt: 3000 },
										),
									]),
								);
							}),
						);
					} finally {
						await projectRuntime.dispose();
					}
				}
				await runtime.runPromise(
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						// 3.12: a cold store reads the session's ledger row, never the row's status.
						yield* sql`UPDATE sessions SET last_message_at = 2000`;
						for (const { slug } of projects) {
							yield* sql`INSERT OR REPLACE INTO run_ledger_sessions (session_id, provider, state) VALUES (${`${slug}-session`}, 'opencode', 'Open')`;
							yield* sql`INSERT INTO command_receipts (command_id, session_id, status, created_at, project_key) VALUES (${`${slug}-command`}, ${`${slug}-session`}, 'accepted', 1000, ${slug})`;
							yield* sql`INSERT INTO provider_command_meta (project_key, last_applied_sequence, schema_version, rebuilt_at) VALUES (${slug}, 0, 1, 1000)`;
						}
					}),
				);
				const preparation = watchReaderPreparation();
				for (const own of projects) {
					expect(
						await runtime.runPromise(
							hasProviderRecoveryCandidate(own, ["opencode"]),
						),
					).toBe(true);
					expect(
						await runtime.runPromise(countRunningProjectSessions(own)),
					).toBe(1);
					// Cleanup only considers settled sessions, while the auto-settle
					// reader below needs these sessions unsettled.
					const setSettledAt = (settledAt: number | null) =>
						runtime.runPromise(
							Effect.flatMap(
								SqlClient.SqlClient,
								(sql) =>
									sql`UPDATE sessions SET settled_at = ${settledAt} WHERE project_id = ${own.slug}`,
							),
						);
					await setSettledAt(2000);
					const rows = await runtime.runPromise(
						readColdWorktreeCleanupCandidates(
							own,
							DEFAULT_WORKTREE_CLEANUP,
							1_000_000,
						),
					);
					await setSettledAt(null);
					expect(rows).toEqual([
						{
							session_id: `${own.slug}-session`,
							path: join(root, `${own.slug}-launch`),
						},
					]);
				}
				await runtime.runPromise(
					Effect.flatMap(
						SqlClient.SqlClient,
						(sql) =>
							sql`UPDATE run_ledger_sessions SET state = 'Quiescent' WHERE session_id = 'alpha-session'`,
					),
				);
				expect(
					await runtime.runPromise(
						hasProviderRecoveryCandidate(projects[0], ["opencode"]),
					),
				).toBe(false);
				expect(
					await runtime.runPromise(countRunningProjectSessions(projects[0])),
				).toBe(0);
				// Auto-settle pauses on the ledger row too: alpha's quiet row settles, beta's Open row waits.
				expect(
					await Promise.all(
						projects.map((own) =>
							runtime.runPromise(
								hasColdAutoSettleCandidate(own, 1_000_000, 1000),
							),
						),
					),
				).toEqual([true, false]);
				await runtime.runPromise(
					Effect.flatMap(
						SqlClient.SqlClient,
						(sql) => sql`UPDATE run_ledger_sessions SET state = 'Quiescent'`,
					),
				);
				for (const own of projects)
					expect(
						await runtime.runPromise(
							hasColdAutoSettleCandidate(own, 1_000_000, 1000),
						),
					).toBe(true);
				await runtime.runPromise(
					Effect.flatMap(
						SqlClient.SqlClient,
						(sql) =>
							sql`UPDATE sessions SET auto_settle_disabled_at = 3000 WHERE project_id = 'alpha'`,
					),
				);
				expect(
					await runtime.runPromise(
						hasColdAutoSettleCandidate(projects[0], 1_000_000, 1000),
					),
				).toBe(false);
				const before = daemonStoreManifest(daemonStorePath(root));
				for (const own of projects) {
					await runtime.runPromise(listDaemonSessions({ scope: own.slug }));
					await runtime.runPromise(
						resolveDaemonOpenCodeSession(
							"opencode",
							`${own.slug}-session-native`,
						),
					);
					await runtime.runPromise(
						hasProviderRecoveryCandidate(own, ["opencode"]),
					);
					await runtime.runPromise(countRunningProjectSessions(own));
					await runtime.runPromise(
						hasColdAutoSettleCandidate(own, 1_000_000, 1000),
					);
					await runtime.runPromise(
						readColdWorktreeCleanupCandidates(
							own,
							DEFAULT_WORKTREE_CLEANUP,
							1_000_000,
						),
					);
				}
				expect(daemonStoreManifest(daemonStorePath(root))).toEqual(before);
				expect(preparation.migrationRuns).not.toHaveBeenCalled();
				expect(preparation.stampRuns).not.toHaveBeenCalled();
				expect(sourceFiles(root)).toEqual([]);
			} finally {
				await runtime.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("imports registered and retained sources by default while hiding retained history", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-shared-default-"));
		const projects = [project(root, "alpha"), project(root, "beta")];
		try {
			await writeHistory(root, "alpha", "parent");
			await writeHistory(root, "beta", "child");
			await writeHistory(root, "retained", "hidden-session");
			const imports = vi.spyOn(importer, "importRegisteredProjectStores");
			const runtime = startup(root, projects);
			try {
				expect(await runtime.runPromise(DaemonStoreAvailability)).toEqual(
					new Map(),
				);
				const sessions = await runtime.runPromise(listDaemonSessions());
				expect(
					sessions.sessions
						.map(({ id, projectSlug }) => [id, projectSlug])
						.sort(),
				).toEqual([
					["child", "beta"],
					["parent", "alpha"],
				]);
				expect(
					await runtime.runPromise(
						Effect.flatMap(SessionDirectory, (directory) =>
							directory.projectOf("child"),
						),
					),
				).toEqual(Option.some("beta"));
				expect(sourceFiles(root)).toEqual([]);
				expect(imports).toHaveBeenCalledOnce();
				expect(existsSync(daemonStorePath(root))).toBe(true);
				expect(
					await runtime.runPromise(
						Effect.flatMap(SessionDirectory, (directory) =>
							directory.projectOf("hidden-session"),
						),
					),
				).toEqual(Option.none());
			} finally {
				await runtime.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
