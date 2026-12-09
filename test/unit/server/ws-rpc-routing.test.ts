import { describe, it } from "@effect/vitest";
import { Context, Effect, Exit, Layer, Option, Scope, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { expect, vi } from "vitest";
import { WebSocketServer } from "ws";
import { WsRpcError, WsRpcGroup } from "../../../src/lib/contracts/ws-rpc.js";
import { SessionActivityTag } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import {
	SessionDirectory,
	SessionDirectoryReadError,
} from "../../../src/lib/domain/daemon/Services/session-directory.js";
import {
	makeRoutedWsRpcServerLayer,
	RpcSubscriptionScopeLive,
} from "../../../src/lib/server/ws-rpc.js";
import { makeRoutedWsRpcWebSocketHandler } from "../../../src/lib/server/ws-rpc-handler.js";
import {
	makeMockConfig,
	makeTestHandlerLayer,
} from "../../helpers/mock-factories.js";

const sessionDirectory = Layer.succeed(SessionDirectory)({
	projectOf: (sessionId) =>
		Effect.succeed(
			sessionId === "session-a" ? Option.some("project-a") : Option.none(),
		),
});
describe("routed RPC server", () => {
	it.effect(
		"EA27 routed ownership failure is refused before producer acquisition",
		() =>
			Effect.gen(function* () {
				let lookups = 0;
				const directory = Layer.succeed(SessionDirectory)({
					projectOf: (sessionId) =>
						++lookups === 1
							? Effect.succeed(Option.some("project-a"))
							: Effect.yieldNow.pipe(
									Effect.andThen(
										Effect.fail(
											new SessionDirectoryReadError({
												sessionId,
												cause: "unavailable",
											}),
										),
									),
								),
				});
				const context = yield* Layer.build(
					Layer.mergeAll(
						RpcSubscriptionScopeLive,
						makeTestHandlerLayer({
							config: makeMockConfig({ slug: "project-a" }),
						}),
					),
				);
				const activity = Context.get(context, SessionActivityTag);
				const view = vi.spyOn(activity, "view");
				const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(
					Effect.provide(
						makeRoutedWsRpcServerLayer(() => Effect.succeed(context)).pipe(
							Layer.provide(directory),
						),
						{ local: true },
					),
				);
				const result = yield* client
					.SubscribeSessionDetail({ sessionId: "session-a" })
					.pipe(Stream.runHead, Effect.result);
				expect(result).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "WsRpcError", code: "ownership-lookup-failed" },
				});
				expect(view).not.toHaveBeenCalled();
				expect(activity.hasViewers("session-a")).toBe(false);
			}),
	);
	it.effect("rejects session creation without a project", () =>
		Effect.gen(function* () {
			const resolve = vi.fn(() =>
				Effect.fail(
					new WsRpcError({ message: "unexpected project resolution" }),
				),
			);
			const createSession = yield* WsRpcGroup.accessHandler(
				"CreateSession",
			).pipe(
				Effect.provide(
					makeRoutedWsRpcServerLayer(resolve).pipe(
						Layer.provide(sessionDirectory),
					),
					{ local: true },
				),
			);
			const malformed = {
				_tag: "CreateSession" as const,
				originId: "browser-client",
			};
			const result = yield* Effect.result(
				// @ts-expect-error CreateSession requires an explicit projectSlug.
				createSession(malformed, Headers.empty),
			);
			expect(result).toMatchObject({
				_tag: "Failure",
				failure: { message: "projectSlug is required" },
			});
			expect(resolve).not.toHaveBeenCalled();
		}),
	);

	it.effect("routes ViewSession through the project handler", () =>
		Effect.gen(function* () {
			const context = yield* Layer.build(
				makeTestHandlerLayer().pipe(
					Layer.provideMerge(RpcSubscriptionScopeLive),
				),
			);
			const resolve = vi.fn(() => Effect.succeed(context));
			const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(
				Effect.provide(
					makeRoutedWsRpcServerLayer(resolve).pipe(
						Layer.provide(sessionDirectory),
					),
					{ local: true },
				),
			);

			expect(
				yield* client.ViewSession({
					sessionId: "session-a",
					originId: "browser-client",
				}),
			).toEqual({ ok: true });
			expect(resolve).toHaveBeenCalledWith("project-a");
		}),
	);

	it.effect(
		"refuses a request that names no project or session, and routes one that names a project",
		() =>
			Effect.gen(function* () {
				const context = yield* Layer.build(
					makeTestHandlerLayer({
						config: makeMockConfig({ slug: "explicit" }),
					}).pipe(Layer.provideMerge(RpcSubscriptionScopeLive)),
				);
				const resolve = vi.fn(() => Effect.succeed(context));
				const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(
					Effect.provide(
						makeRoutedWsRpcServerLayer(resolve).pipe(
							Layer.provide(sessionDirectory),
						),
						{ local: true },
					),
				);
				expect(yield* Effect.result(client.GetProjects({}))).toMatchObject({
					_tag: "Failure",
					failure: { message: "projectSlug is required" },
				});
				expect(resolve).not.toHaveBeenCalled();
				yield* client.GetProjects({ projectSlug: "explicit" });
				expect(resolve).toHaveBeenCalledWith("explicit");
			}),
	);

	it.effect(
		"uses each project's services and keeps serving after a routing error",
		() =>
			Effect.gen(function* () {
				const contexts = new Map<string, Context.Context<unknown>>();
				for (const slug of ["project-a", "project-b"]) {
					contexts.set(
						slug,
						yield* Layer.build(
							makeTestHandlerLayer({
								config: makeMockConfig({ slug }),
								projectManagementService: {
									list: () =>
										Effect.succeed([
											{ slug, title: slug, folders: [`/tmp/${slug}`] as const },
										]),
									save: () => Effect.die("Unexpected save"),
									remove: () => Effect.die("Unexpected remove"),
								},
							}),
						),
					);
				}
				const resolve = vi.fn((slug: string) => {
					const context = contexts.get(slug);
					return context
						? Effect.succeed(context)
						: Effect.fail(
								new WsRpcError({ message: `Project "${slug}" unavailable` }),
							);
				});
				const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(
					Effect.provide(
						makeRoutedWsRpcServerLayer(resolve).pipe(
							Layer.provide(sessionDirectory),
						),
						{ local: true },
					),
				);
				const results = yield* Effect.all(
					[
						client.GetProjects({ projectSlug: "project-a" }),
						client.GetProjects({ projectSlug: "project-b" }),
					],
					{ concurrency: 2 },
				);
				expect(results[0]).toMatchObject({
					projectSlug: "project-a",
					projects: [{ slug: "project-a" }],
				});
				expect(results[1]).toMatchObject({
					projectSlug: "project-b",
					projects: [{ slug: "project-b" }],
				});
				const missing = yield* Effect.result(
					client.GetProjects({ projectSlug: "missing" }),
				);
				expect(missing._tag).toBe("Failure");
				if (missing._tag === "Failure") {
					expect(missing.failure).toBeInstanceOf(WsRpcError);
					expect(missing.failure.message).toContain("missing");
				}
				expect(
					yield* client.GetProjects({ projectSlug: "project-b" }),
				).toMatchObject({ projectSlug: "project-b" });
				expect(resolve.mock.calls.map(([slug]) => slug)).toEqual([
					"project-a",
					"project-b",
					"missing",
					"project-b",
				]);
			}),
	);

	it.effect("keeps its transport open until the owning scope closes", () =>
		Effect.gen(function* () {
			const close = vi.spyOn(WebSocketServer.prototype, "close");
			yield* Effect.addFinalizer(() => Effect.sync(() => close.mockRestore()));
			const scope = yield* Scope.make();
			yield* makeRoutedWsRpcWebSocketHandler(() =>
				Effect.fail(new WsRpcError({ message: "unused" })),
			).pipe(Effect.provide(sessionDirectory), Scope.provide(scope));
			expect(close).not.toHaveBeenCalled();
			yield* Scope.close(scope, Exit.void);
			expect(close).toHaveBeenCalledTimes(1);
		}),
	);
});

import { Headers } from "effect/http";
