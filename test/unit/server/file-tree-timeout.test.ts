import { describe, it } from "@effect/vitest";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import { Cause, Deferred, Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import { OpenCodeInstancesTag } from "../../../src/lib/domain/daemon/Services/opencode-instances-service.js";
import { SessionWorkspaceLive } from "../../../src/lib/domain/project-services/Layers/session-workspace-layer.js";
import { AlertsLive } from "../../../src/lib/domain/project-services/Services/alerts.js";
import {
	ConfigTag,
	LoggerTag,
	OpenCodeFileServiceLive,
	OpenCodeFileServiceTag,
} from "../../../src/lib/domain/project-services/Services/services.js";
import { SessionEventBusLive } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { getFileTreeEntries } from "../../../src/lib/handlers/files.js";
import { OpenCodeAPI } from "../../../src/lib/instance/opencode-api.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { filesHandlers } from "../../../src/lib/server/ws-rpc/files.js";
import {
	makeMockAccountDirectory,
	makeMockConfig,
	makeMockLogger,
	makeOpenCodeInstancesStub,
} from "../../helpers/mock-factories.js";

// These timing tests use virtual folders. Filesystem containment has real-path
// coverage in session-workspace-read.test.ts and must not race the TestClock.
vi.mock(
	"../../../src/lib/session/workspace-directories.js",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("../../../src/lib/session/workspace-directories.js")
			>();
		const { sessionFolders } = await import(
			"../../../src/lib/session/session-workspace.js"
		);
		return {
			...actual,
			guardWorkspacePath: () => Effect.void,
			readWorkspaceFolders: (
				...args: Parameters<typeof actual.readWorkspaceFolders>
			) => {
				const folders = sessionFolders(args[0], args[1]);
				return Effect.succeed({
					...folders,
					workspaceRootPresent: true,
					effectiveFolders: folders.effectiveFolders.map((folder) => ({
						...folder,
						present: true,
					})),
				});
			},
		};
	},
);

const sessionWorkspaceLive = SessionWorkspaceLive.pipe(
	Layer.provide(Layer.succeed(AccountDirectory)(makeMockAccountDirectory())),
);

describe("file tree time limits", () => {
	// Failure modes: folder resolution can stall outside the deadline; a slow
	// resolution can give the walk a fresh budget; timeout can lose partial entries
	// or resolved roots, omit its warning, or leave the resolver running.
	for (const resolution of ["stalled", "slow"] as const) {
		it.effect(
			`includes ${resolution} session-folder resolution in the RPC's 15-second deadline`,
			() => {
				const log = makeMockLogger();
				const resolutionStopped = vi.fn();
				const list = vi.fn((path: string) =>
					path === "."
						? Effect.succeed(
								["a", "b", "c"].map((name) => ({ name, type: "directory" })),
							)
						: Effect.never,
				);
				return Effect.gen(function* () {
					const eventStore = yield* EventStoreEffectTag;
					const projections = yield* ProjectionRunnerEffectTag;
					const read = yield* ReadQueryEffectTag;
					yield* projections.recover();
					yield* projections.projectEvent(
						yield* eventStore.append(
							canonicalEvent("session.created", "existing", {
								sessionId: "existing",
								title: "Existing session",
								provider: "claude",
							}),
						),
					);
					const fiber = yield* Effect.forkScoped(
						filesHandlers
							.GetFileTree({
								_tag: "GetFileTree",
								sessionId: "existing",
							})
							.pipe(
								Effect.provideService(ReadQueryEffectTag, {
									...read,
									getSession: (sessionId) =>
										(resolution === "stalled"
											? Effect.never
											: Effect.sleep("10 seconds").pipe(
													Effect.andThen(read.getSession(sessionId)),
												)
										).pipe(Effect.ensuring(Effect.sync(resolutionStopped))),
								}),
							),
					);
					yield* TestClock.adjust("14999 millis");
					expect(fiber.pollUnsafe()).toBeUndefined();
					yield* TestClock.adjust("1 millis");
					expect(fiber.pollUnsafe()).toBeDefined();
					const result = yield* Fiber.join(fiber);
					expect(result).toEqual({
						projectSlug: "private-project",
						entries: resolution === "stalled" ? [] : ["a/", "b/", "c/"],
						...(resolution === "slow"
							? {
									roots: [
										{ root: "/tmp", label: "tmp" },
										{ root: "/", label: "/" },
									],
								}
							: {}),
					});
					expect(resolutionStopped).toHaveBeenCalledTimes(1);
					expect(log.warn).toHaveBeenCalledWith(
						expect.stringMatching(
							/^File tree deadline reached: .+ after 15000 ms$/,
						),
					);
					if (resolution === "stalled") expect(list).not.toHaveBeenCalled();
				}).pipe(
					Effect.scoped,
					Effect.provideService(LoggerTag, log),
					Effect.provideService(OpenCodeFileServiceTag, {
						list,
						read: () => Effect.succeed({ content: "" }),
					}),
					Effect.provideService(
						ConfigTag,
						makeMockConfig({
							slug: "private-project",
							projectDir: "/tmp",
							extraFolders: ["/"],
						}),
					),
					Effect.provide(AlertsLive, { local: true }),
					Effect.provide(sessionWorkspaceLive, { local: true }),
					Effect.provide(SessionEventBusLive, { local: true }),
					Effect.provide(
						makePersistenceEffectLayer(":memory:", "private-project"),
						{ local: true },
					),
				);
			},
		);
	}

	it.effect("preserves breadth-first order and gitignore filtering", () =>
		Effect.gen(function* () {
			expect(yield* getFileTreeEntries()).toEqual([
				"src/",
				"docs/",
				"README.md",
				"src/nested/",
				"src/app.ts",
				"docs/guide.md",
				"src/nested/deep.ts",
			]);
		}).pipe(
			Effect.provideService(LoggerTag, makeMockLogger()),
			Effect.provideService(OpenCodeFileServiceTag, {
				read: () => Effect.succeed({ content: "ignored.log\nnode_modules/\n" }),
				list: (path) =>
					Effect.succeed(
						path === "."
							? [
									{ name: "src", type: "directory" },
									{ name: "docs", type: "directory" },
									{ name: ".git", type: "directory" },
									{ name: "node_modules", type: "directory" },
									{ name: "README.md", type: "file" },
									{ name: "ignored.log", type: "file" },
								]
							: path === "src"
								? [
										{ name: "nested", type: "directory" },
										{ name: "app.ts", type: "file" },
									]
								: [
										{
											name: path === "docs" ? "guide.md" : "deep.ts",
											type: "file",
										},
									],
					),
			}),
		),
	);

	it.effect(
		"keeps partial entries and existing error logging on a folder rejection",
		() => {
			const log = makeMockLogger();
			return Effect.gen(function* () {
				expect(yield* getFileTreeEntries()).toEqual(["src/", "README.md"]);
				expect(log.warn).toHaveBeenCalledWith(
					expect.stringContaining("Error walking directory:"),
				);
			}).pipe(
				Effect.provideService(LoggerTag, log),
				Effect.provideService(OpenCodeFileServiceTag, {
					read: () => Effect.fail(new Cause.UnknownError("missing .gitignore")),
					list: (path) =>
						path === "."
							? Effect.succeed([
									{ name: "src", type: "directory" },
									{ name: "README.md", type: "file" },
								])
							: Effect.fail(new Cause.UnknownError("offline")),
				}),
			);
		},
	);

	it.effect(
		"skips a stalled folder and returns the other folders after 5 seconds",
		() => {
			const log = makeMockLogger();
			const list = vi.fn((path: string) =>
				path === "."
					? Effect.succeed([
							{ name: "stalled", type: "directory" },
							{ name: "healthy", type: "directory" },
						])
					: path === "stalled"
						? Effect.tryPromise(() => new Promise<never>(() => {}))
						: Effect.succeed([{ name: "ok.ts", type: "file" }]),
			);
			return Effect.gen(function* () {
				const fiber = yield* Effect.forkScoped(getFileTreeEntries());
				yield* TestClock.adjust("4999 millis");
				expect(
					Option.isNone(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(fiber.pollUnsafe()),
						),
					),
				).toBe(true);
				yield* TestClock.adjust("1 millis");
				expect(
					Option.isSome(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(fiber.pollUnsafe()),
						),
					),
				).toBe(true);
				expect(yield* Fiber.join(fiber)).toEqual([
					"stalled/",
					"healthy/",
					"healthy/ok.ts",
				]);
				expect(list.mock.calls.map(([path]) => path)).toEqual([
					".",
					"stalled",
					"healthy",
				]);
				expect(log.warn).toHaveBeenCalledWith(
					'File tree folder timed out: "stalled" after 5000 ms',
				);
			}).pipe(
				Effect.scoped,
				Effect.provideService(LoggerTag, log),
				Effect.provideService(OpenCodeFileServiceTag, {
					list,
					read: () => Effect.succeed({ content: "" }),
				}),
			);
		},
	);

	it.effect(
		"returns partial RPC results at 15 seconds when all child folders stall",
		() => {
			const log = makeMockLogger();
			const list = vi.fn((path: string) =>
				path === "."
					? Effect.succeed(
							["a", "b", "c", "d"].map((name) => ({ name, type: "directory" })),
						)
					: Effect.tryPromise(() => new Promise<never>(() => {})),
			);
			return Effect.gen(function* () {
				const fiber = yield* Effect.forkScoped(
					filesHandlers.GetFileTree({
						_tag: "GetFileTree",
						projectSlug: "private-project",
					}),
				);
				yield* TestClock.adjust("14999 millis");
				expect(
					Option.isNone(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(fiber.pollUnsafe()),
						),
					),
				).toBe(true);
				yield* TestClock.adjust("1 millis");
				expect(
					Option.isSome(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(fiber.pollUnsafe()),
						),
					),
				).toBe(true);
				expect(yield* Fiber.join(fiber)).toEqual({
					projectSlug: "private-project",
					entries: ["a/", "b/", "c/", "d/"],
				});
				expect(log.warn).toHaveBeenCalledWith(
					expect.stringMatching(
						/^File tree deadline reached: .+ after 15000 ms$/,
					),
				);
			}).pipe(
				Effect.scoped,
				Effect.provideService(LoggerTag, log),
				Effect.provideService(OpenCodeFileServiceTag, {
					list,
					read: () => Effect.succeed({ content: "" }),
				}),
				Effect.provideService(
					ConfigTag,
					makeMockConfig({ slug: "private-project" }),
				),
				Effect.provide(AlertsLive, { local: true }),
				Effect.provide(sessionWorkspaceLive, { local: true }),
				Effect.provide(SessionEventBusLive, { local: true }),
				Effect.provide(
					makePersistenceEffectLayer(":memory:", "private-project"),
					{ local: true },
				),
			);
		},
	);

	it.effect("returns no entries when the root stalls", () => {
		const log = makeMockLogger();
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkScoped(getFileTreeEntries());
			yield* TestClock.adjust("5 seconds");
			expect(
				Option.isSome(
					yield* Effect.sync(() => Option.fromUndefinedOr(fiber.pollUnsafe())),
				),
			).toBe(true);
			expect(yield* Fiber.join(fiber)).toEqual([]);
			expect(log.warn).toHaveBeenCalledWith(
				'File tree folder timed out: "." after 5000 ms',
			);
		}).pipe(
			Effect.scoped,
			Effect.provideService(LoggerTag, log),
			Effect.provideService(OpenCodeFileServiceTag, {
				list: () => Effect.tryPromise(() => new Promise<never>(() => {})),
				read: () => Effect.succeed({ content: "" }),
			}),
		);
	});

	for (const stalledCall of ["list", "read"] as const) {
		it.effect(`aborts the SDK ${stalledCall} HTTP request on timeout`, () => {
			const signals: AbortSignal[] = [];
			const requestStarted = Deferred.makeUnsafe<void>();
			const aborted = vi.fn();
			const log = makeMockLogger();
			const baseUrl = "http://opencode.test";
			const sdk = createOpencodeClient({
				baseUrl,
				fetch: async (input) => {
					const request = input instanceof Request ? input : new Request(input);
					if (
						stalledCall === "list" &&
						new URL(request.url).pathname === "/file/content"
					) {
						return Response.json({ type: "text", content: "" });
					}
					signals.push(request.signal);
					request.signal.addEventListener("abort", aborted, { once: true });
					Deferred.doneUnsafe(requestStarted, Effect.void);
					return new Promise<Response>(() => {});
				},
			});
			const api = new OpenCodeAPI({
				sdk,
				baseUrl,
				authHeaders: {},
			});
			return Effect.gen(function* () {
				const fiber = yield* Effect.forkScoped(getFileTreeEntries());
				yield* Deferred.await(requestStarted);
				yield* TestClock.adjust(
					stalledCall === "list" ? "4999 millis" : "14999 millis",
				);
				expect(signals).toHaveLength(1);
				expect(signals[0]?.aborted).toBe(false);
				expect(
					Option.isNone(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(fiber.pollUnsafe()),
						),
					),
				).toBe(true);
				yield* TestClock.adjust("1 millis");
				expect(
					Option.isSome(
						yield* Effect.sync(() =>
							Option.fromUndefinedOr(fiber.pollUnsafe()),
						),
					),
				).toBe(true);
				expect(yield* Fiber.join(fiber)).toEqual([]);
				expect(signals[0]?.aborted).toBe(true);
				expect(aborted).toHaveBeenCalledTimes(1);
				if (stalledCall === "read") {
					expect(log.warn).toHaveBeenCalledWith(
						'File tree deadline reached: ".gitignore" after 15000 ms',
					);
				}
			}).pipe(
				Effect.scoped,
				Effect.provideService(LoggerTag, log),
				Effect.provide(
					OpenCodeFileServiceLive.pipe(
						Layer.provide(
							Layer.mergeAll(
								Layer.succeed(ConfigTag)(makeMockConfig()),
								Layer.succeed(OpenCodeInstancesTag)(
									makeOpenCodeInstancesStub({ opencode: api }),
								),
							),
						),
					),
					{ local: true },
				),
			);
		});
	}

	it.effect(
		"preserves UnknownException error mapping for rejected list and read calls",
		() => {
			const baseUrl = "http://opencode.test";
			const sdk = createOpencodeClient({
				baseUrl,
				fetch: async () => {
					throw new Error("offline");
				},
			});
			const api = new OpenCodeAPI({
				sdk,
				baseUrl,
				authHeaders: {},
			});
			return Effect.gen(function* () {
				const files = yield* OpenCodeFileServiceTag;
				for (const call of [
					Effect.asVoid(files.list(".")),
					Effect.asVoid(files.read(".gitignore")),
				]) {
					const result = yield* Effect.result(call);
					expect(result._tag).toBe("Failure");
					if (result._tag === "Failure") {
						expect(result.failure).toBeInstanceOf(Cause.UnknownError);
						expect(result.failure.cause).toMatchObject({
							_tag: "OpenCodeConnectionError",
						});
					}
				}
			}).pipe(
				Effect.provide(
					OpenCodeFileServiceLive.pipe(
						Layer.provide(
							Layer.mergeAll(
								Layer.succeed(ConfigTag)(makeMockConfig()),
								Layer.succeed(OpenCodeInstancesTag)(
									makeOpenCodeInstancesStub({ opencode: api }),
								),
							),
						),
					),
					{ local: true },
				),
			);
		},
	);
});
