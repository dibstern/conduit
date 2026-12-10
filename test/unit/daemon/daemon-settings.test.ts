// Failures: rejected prepares or writes publish unsaved state, prepares run for
// unrelated fields or lose enrichment, concurrent updates lose changes, joining
// subscribers miss the current/latest value, interruption splits disk and memory,
// optional keys survive clearing, legacy writes diverge, or public frames leak PINs.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Deferred,
	Effect,
	Fiber,
	Layer,
	Result,
	type Scope,
	Stream,
} from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DaemonConfigFileLive } from "../../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { ConfigWriteError } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import {
	commitDaemonRuntimeConfig,
	type DaemonConfigRefTag,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import {
	DaemonSettings,
	type DaemonSettingsShape,
	type Prepare,
	publicDaemonSettingsChanges,
	SettingsAppliedNotSaved,
	SettingsRejected,
} from "../../../src/lib/domain/daemon/Services/daemon-settings.js";

describe("DaemonSettings", () => {
	let directory: string;
	const initial = makeDaemonConfigFromOptions({ pageTools: true });
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "daemon-settings-"));
	});
	afterEach(() => rmSync(directory, { recursive: true, force: true }));
	const disk = () =>
		JSON.parse(readFileSync(join(directory, "daemon.json"), "utf8"));
	const run = <A, E>(
		program: Effect.Effect<
			A,
			E,
			DaemonSettings | DaemonConfigRefTag | Scope.Scope
		>,
		prepares: readonly Prepare[] = [],
	) =>
		Effect.runPromise(
			program.pipe(
				Effect.provide(
					DaemonSettingsLive(initial, prepares).pipe(
						Layer.provide(DaemonConfigFileLive(directory)),
					),
				),
				Effect.scoped,
			),
		);

	const observe = (settings: DaemonSettingsShape) =>
		Effect.gen(function* () {
			const frames: DaemonSettings[] = [];
			const ready = yield* Deferred.make<void>();
			yield* settings.changes.pipe(
				Stream.runForEach((value) =>
					Effect.sync(() => frames.push(value)).pipe(
						Effect.andThen(Deferred.succeed(ready, undefined)),
					),
				),
				Effect.forkScoped,
			);
			yield* Deferred.await(ready);
			return frames;
		});

	it("a rejected prepare saves and publishes nothing", async () => {
		writeFileSync(join(directory, "daemon.json"), "{}\n");
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				const frames = yield* observe(settings);
				const result = yield* Effect.result(
					settings.update((s) => ({ ...s, pageTools: false })),
				);
				expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
					SettingsRejected,
				);
				yield* Effect.yieldNow;
				expect(yield* settings.get).toEqual(initial);
				expect(frames).toEqual([initial]);
				expect(readFileSync(join(directory, "daemon.json"), "utf8")).toBe(
					"{}\n",
				);
			}),
			[
				{
					name: "page-tools",
					fields: ["pageTools"],
					run: () =>
						Effect.fail(
							new SettingsRejected({
								fields: ["pageTools"],
								message: "rejected",
							}),
						),
					applied: () => "page tools changed",
				},
			],
		);
	});

	it("a failed save preserves memory and feed and reports ConfigWriteError", async () => {
		writeFileSync(join(directory, "daemon.json"), "{corrupt");
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				const frames = yield* observe(settings);
				const result = yield* Effect.result(
					settings.update((s) => ({ ...s, pageTools: false })),
				);
				expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
					ConfigWriteError,
				);
				yield* Effect.yieldNow;
				expect(yield* settings.get).toEqual(initial);
				expect(frames).toEqual([initial]);
				expect(readFileSync(join(directory, "daemon.json"), "utf8")).toBe(
					"{corrupt",
				);
			}),
		);
	});

	it("a prepare followed by a failed save reports what was applied", async () => {
		writeFileSync(join(directory, "daemon.json"), "{corrupt");
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				const frames = yield* observe(settings);
				const result = yield* Effect.result(
					settings.update((s) => ({ ...s, pageTools: false })),
				);
				expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
					SettingsAppliedNotSaved,
				);
				if (
					Result.isFailure(result) &&
					result.failure instanceof SettingsAppliedNotSaved
				) {
					expect(result.failure.applied).toEqual(["page tools stopped"]);
					expect(result.failure.prepares).toEqual(["page-tools"]);
					expect(result.failure.cause).toBeInstanceOf(ConfigWriteError);
				}
				yield* Effect.yieldNow;
				expect(yield* settings.get).toEqual(initial);
				expect(frames).toEqual([initial]);
			}),
			[
				{
					name: "page-tools",
					fields: ["pageTools"],
					run: Effect.succeed,
					applied: () => "page tools stopped",
				},
			],
		);
	});

	it("only changed fields prepare, in registration order, and enrichment is saved and published", async () => {
		const calls: string[] = [];
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				yield* settings.update((s) => ({ ...s, keepAwake: true }));
				expect(calls).toEqual([]);
				const frames = yield* observe(settings);
				const next = yield* settings.update((s) => ({
					...s,
					pageTools: false,
				}));
				yield* Effect.yieldNow;
				expect(calls).toEqual(["first", "second"]);
				expect(next.pageBrowserPath).toBe("/prepared/browser");
				expect(frames.at(-1)).toEqual(next);
				expect(disk()).toMatchObject({
					pageTools: false,
					pageBrowserPath: "/prepared/browser",
				});
			}),
			[
				{
					name: "first",
					fields: ["pageTools"],
					run: (s) =>
						Effect.sync(() => {
							calls.push("first");
							return { ...s, pageBrowserPath: "/prepared/browser" };
						}),
					applied: () => "first",
				},
				{
					name: "second",
					fields: ["pageBrowserPath"],
					run: (s) =>
						Effect.sync(() => {
							calls.push("second");
							return s;
						}),
					applied: () => "second",
				},
			],
		);
	});

	it("concurrent updates both land", async () => {
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				yield* Effect.all(
					[
						settings.update((s) => ({ ...s, pageTools: false })),
						settings.update((s) => ({ ...s, pageBrowserPath: "/browser" })),
					],
					{ concurrency: 2 },
				);
				expect(yield* settings.get).toMatchObject({
					pageTools: false,
					pageBrowserPath: "/browser",
				});
				expect(disk()).toMatchObject({
					pageTools: false,
					pageBrowserPath: "/browser",
				});
			}),
		);
	});

	it("a subscriber joining mid-burst gets current first and latest last", async () => {
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				yield* settings.update((s) => ({ ...s, port: 4000 }));
				const frames = yield* observe(settings);
				for (let port = 4001; port <= 4005; port++) {
					yield* settings.update((s) => ({ ...s, port }));
				}
				yield* Effect.yieldNow;
				expect(frames.map((s) => s.port)).toEqual([
					4000, 4001, 4002, 4003, 4004, 4005,
				]);
			}),
		);
	});

	it("interruption during a prepare cannot split file, memory and feed", async () => {
		const entered = Deferred.makeUnsafe<void>();
		const release = Deferred.makeUnsafe<void>();
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				const frames = yield* observe(settings);
				const updating = yield* Effect.forkChild(
					settings.update((s) => ({ ...s, pageTools: false })),
				);
				yield* Deferred.await(entered);
				const interrupting = yield* Effect.forkChild(Fiber.interrupt(updating));
				yield* Effect.yieldNow;
				yield* Deferred.succeed(release, undefined);
				yield* Fiber.join(interrupting);
				yield* Effect.yieldNow;
				expect((yield* settings.get).pageTools).toBe(false);
				expect(disk().pageTools).toBe(false);
				expect(frames.map((s) => s.pageTools)).toEqual([true, false]);
			}),
			[
				{
					name: "page-tools",
					fields: ["pageTools"],
					run: (s) =>
						Deferred.succeed(entered, undefined).pipe(
							Effect.andThen(Deferred.await(release)),
							Effect.as(s),
						),
					applied: () => "page tools stopped",
				},
			],
		);
	});

	it("clearing the browser path removes it from the file", async () => {
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				yield* settings.update((s) => ({ ...s, pageBrowserPath: "/browser" }));
				yield* settings.update(({ pageBrowserPath: _cleared, ...s }) => s);
				expect(disk()).not.toHaveProperty("pageBrowserPath");
			}),
		);
	});

	it("legacy commits use the same storage and publish changes", async () => {
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				const frames = yield* observe(settings);
				const next = yield* commitDaemonRuntimeConfig((s) => ({
					...s,
					pageTools: false,
				}));
				yield* Effect.yieldNow;
				expect(yield* settings.get).toEqual(next);
				expect(frames).toEqual([initial, next]);
			}),
		);
	});

	it("the public feed uses only its allowlist and suppresses unrelated changes", async () => {
		await run(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				yield* settings.update((s) => ({ ...s, pinHash: "secret" }));
				const frames: object[] = [];
				const ready = yield* Deferred.make<void>();
				yield* publicDaemonSettingsChanges(settings.changes).pipe(
					Stream.runForEach((frame) =>
						Effect.sync(() => frames.push(frame)).pipe(
							Effect.andThen(Deferred.succeed(ready, undefined)),
						),
					),
					Effect.forkScoped,
				);
				yield* Deferred.await(ready);
				yield* settings.update((s) => ({ ...s, port: 4000 }));
				yield* Effect.yieldNow;
				expect(frames).toEqual([
					{
						pageTools: true,
						browserTools: true,
						pageBrowserPath: null,
						pinEnabled: true,
						avatar: null,
						autoSettleAfterDays: 3,
						autoArchiveAfterDays: 30,
						autoDeleteArchivedAfterDays: 30,
						worktreeCleanup: {
							onSettle: "nothing-missing",
							settledAfterDays: null,
							onDelete: false,
							keepWhen: "uncommitted-changes",
						},
						usageLimits: {
							autoResume: false,
							autoSwitch: false,
							warnAt: 80,
							order: [],
						},
					},
				]);
				expect(Object.keys(frames[0] ?? {}).sort()).toEqual([
					"autoArchiveAfterDays",
					"autoDeleteArchivedAfterDays",
					"autoSettleAfterDays",
					"avatar",
					"browserTools",
					"pageBrowserPath",
					"pageTools",
					"pinEnabled",
					"usageLimits",
					"worktreeCleanup",
				]);
			}),
		);
	});
});
