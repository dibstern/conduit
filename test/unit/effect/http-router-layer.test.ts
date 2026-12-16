import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Context, Effect, HashMap, Layer, Option, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { AuthManager } from "../../../src/lib/auth.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { TlsCertTag } from "../../../src/lib/domain/daemon/Layers/tls-cert-layer.js";
import { DaemonConfigFile } from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";
import { DaemonHandleTag } from "../../../src/lib/domain/daemon/Services/daemon-handle.js";
import {
	McpAccess,
	makeMcpAccess,
} from "../../../src/lib/domain/daemon/Services/mcp-access.js";
import {
	ProjectNotFound,
	ProjectRegistryTag,
	type ProjectState,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	type ProjectParts,
	ProjectServices,
} from "../../../src/lib/domain/daemon/Services/project-services.js";
import { SessionOrchestration } from "../../../src/lib/domain/daemon/Services/session-orchestration.js";
import {
	type ProjectSettings,
	ProjectSettingsTag,
} from "../../../src/lib/domain/project-services/Services/project-settings.js";
import {
	type ProjectStatusSnapshot,
	type ProjectStatusSnapshotService,
	ProjectStatusSnapshotTag,
} from "../../../src/lib/domain/project-services/Services/project-status-snapshot.js";
import {
	type ProjectOpenCodeStream,
	SSEStreamTag,
} from "../../../src/lib/domain/project-services/Services/sse-stream-service.js";
import { makeAuthManagerLive } from "../../../src/lib/domain/server/Layers/auth-middleware.js";
import {
	DaemonHttpRequestHandlerTag,
	makeDaemonHttpRouterLive,
} from "../../../src/lib/domain/server/Layers/http-router-layer.js";
import { PushManagerTag } from "../../../src/lib/domain/server/Services/push-service.js";
import { PersistenceStore } from "../../../src/lib/persistence/effect/live.js";
import { getProjectSessionCounts } from "../../../src/lib/persistence/effect/project-session-counts.js";
import type {
	PushDeliveryReport,
	PushSubscriptionData,
} from "../../../src/lib/server/push.js";
import type { ConnectionHealth } from "../../../src/lib/types.js";
import { makeDaemonStoreTestLayer } from "../../helpers/daemon-rpc.js";
import { partialFake } from "../../helpers/partial-fake.js";

/** The stub push layer has no subscribed devices, so nothing is delivered. */
const noDevices: PushDeliveryReport = {
	delivered: [],
	expired: [],
	failed: [],
};

const baseConfig = {
	port: 2633,
	host: "127.0.0.1",
	pinHash: null,
	tlsEnabled: true,
	debug: false,
	keepAwake: false,
	keepAwakeCommand: undefined,
	keepAwakeArgs: undefined,
	shuttingDown: false,
	startTime: Date.now(),
	hostExplicit: false,
};

const startServer = (handler: {
	readonly handleRequest: (
		req: IncomingMessage,
		res: ServerResponse,
	) => Promise<void>;
}) =>
	Effect.acquireRelease(
		Effect.callback<{ readonly server: Server; readonly port: number }>(
			(resume) => {
				const server = createServer((req, res) => {
					void handler.handleRequest(req, res);
				});
				server.listen(0, "127.0.0.1", () => {
					const address = server.address() as AddressInfo;
					resume(Effect.succeed({ server, port: address.port }));
				});
			},
		),
		({ server }) =>
			Effect.callback<void>((resume) => {
				server.close(() => resume(Effect.void));
			}),
	);

const makeStaticDir = Effect.acquireRelease(
	Effect.sync(() => {
		const staticDir = mkdtempSync(join(tmpdir(), "conduit-http-router-"));
		writeFileSync(join(staticDir, "index.html"), "<html>app</html>");
		return staticDir;
	}),
	(staticDir) =>
		Effect.sync(() => {
			rmSync(staticDir, { recursive: true, force: true });
		}),
);

const daemonHandleStub = Layer.effect(
	DaemonHandleTag,
	Effect.gen(function* () {
		const store = yield* PersistenceStore;
		return {
			port: Effect.succeed(2633),
			onboardingPort: Effect.succeed(null),
			saveProject: () => Effect.die("unused"),
			removeProject: (slug: string) =>
				Effect.fail(new ProjectNotFound({ slug })),
			getStatus: () =>
				Effect.succeed({
					ok: true,
					uptime: 0,
					port: 2633,
					host: "127.0.0.1",
					projectCount: 1,
					sessionCount: 0,
					clientCount: 0,
					pinEnabled: false,
					tlsEnabled: true,
					keepAwake: false,
					keepAwakeCommand: null,
					projects: [
						{
							slug: "alpha",
							folders: ["/work/alpha"],
							title: "Alpha",
							status: "ready",
							sse: {
								connected: true,
								lastEventAt: 1_234,
								reconnectCount: 2,
								stale: false,
							},
						},
					],
				}),
			getProjects: () => Effect.succeed([]),
			getInstances: () => Effect.succeed([]),
			getSessionCounts: () =>
				getProjectSessionCounts.pipe(Effect.provide(store), Effect.orDie),
		};
	}),
);

/** What an opened project reports: its snapshot, its browser count and its stream health. */
type OpenedProjectStatus = ProjectStatusSnapshot & {
	readonly clients: number;
	readonly sse: ConnectionHealth;
};

// The listing reads only these three services of an opened project.
const openedWithStatus = ({ clients, sse, ...snapshot }: OpenedProjectStatus) =>
	Context.make(ProjectStatusSnapshotTag, {
		getSnapshot: () => snapshot,
	} as ProjectStatusSnapshotService).pipe(
		Context.add(ProjectSettingsTag, {
			browsers: { count: () => clients },
		} as ProjectSettings),
		Context.add(SSEStreamTag, {
			getHealth: () => sse,
		} as ProjectOpenCodeStream),
	) as Context.Context<ProjectParts>;

const makeDaemonRouterLayer = (
	staticDir: string,
	options: {
		readonly projects: ReadonlyArray<readonly [string, ProjectState]>;
		readonly projectSnapshots?: ReadonlyMap<string, OpenedProjectStatus>;
		readonly caCertDer?: Buffer;
		readonly pushManager?: {
			readonly getPublicKey: () => string | null;
			readonly addSubscription: (
				endpoint: string,
				subscription: PushSubscriptionData,
			) => void;
			readonly removeSubscription: (endpoint: string) => void;
			readonly sendToAll: (payload: unknown) => Promise<PushDeliveryReport>;
		};
	},
) =>
	makeDaemonHttpRouterLive(staticDir).pipe(
		Layer.provideMerge(makeAuthManagerLive(new AuthManager())),
		Layer.provideMerge(
			Layer.mergeAll(
				Layer.effect(McpAccess, makeMcpAccess(staticDir)),
				// No test here calls a tool.
				Layer.succeed(SessionOrchestration)(
					partialFake<SessionOrchestration["Service"]>({}),
				),
			),
		),
		Layer.provideMerge(
			DaemonSettingsLive(baseConfig).pipe(
				Layer.provide(
					Layer.succeed(DaemonConfigFile)({ save: () => Effect.void }),
				),
			),
		),
		Layer.provideMerge(
			Layer.succeed(TlsCertTag)({
				certs: null,
				caRootPath: null,
				caCertDer: options.caCertDer ?? null,
				caCertPem: null,
			}),
		),
		Layer.provideMerge(daemonHandleStub),
		Layer.provideMerge(makeDaemonStoreTestLayer()),
		Layer.provideMerge(
			Layer.effect(
				ProjectRegistryTag,
				Ref.make(HashMap.fromIterable(options.projects)),
			),
		),
		Layer.provideMerge(
			Layer.succeed(ProjectServices)({
				forProject: () => Effect.die("unused"),
				generation: () => Effect.die("unused"),
				open: () =>
					Effect.die("daemon project listing must not start projects"),
				opened: (slug: string) => {
					const status = options.projectSnapshots?.get(slug);
					return Effect.succeed(
						status ? Option.some(openedWithStatus(status)) : Option.none(),
					);
				},
				close: () => Effect.void,
			}),
		),
		Layer.provideMerge(
			Layer.succeed(PushManagerTag)({
				broadcast: () => Effect.void,
				subscribe: () => Effect.void,
				unsubscribe: () => Effect.void,
				getPublicKey: Effect.succeed(
					options.pushManager?.getPublicKey() ?? undefined,
				),
				addSubscription: (endpoint, subscription) =>
					Effect.sync(() =>
						options.pushManager?.addSubscription(endpoint, subscription),
					),
				removeSubscription: (endpoint) =>
					Effect.sync(() => options.pushManager?.removeSubscription(endpoint)),
				sendToAll: (payload) =>
					Effect.sync(() => {
						void options.pushManager?.sendToAll(payload);
					}),
				getLegacyManager: Effect.succeed(
					options.pushManager
						? Option.some(options.pushManager)
						: Option.none(),
				),
			}),
		),
	);

describe("makeDaemonHttpRouterLive", () => {
	it.effect("serves daemon CA DER material from TlsCertTag", () =>
		Effect.gen(function* () {
			const staticDir = yield* makeStaticDir;
			const caPayload = Buffer.from("daemon-router-ca-der");
			const routerLayer = makeDaemonRouterLayer(staticDir, {
				projects: [],
				caCertDer: caPayload,
			});

			yield* Effect.gen(function* () {
				const handler = yield* DaemonHttpRequestHandlerTag;
				const { port } = yield* startServer(handler);

				const response = yield* Effect.tryPromise(() =>
					fetch(`http://127.0.0.1:${port}/ca/download`),
				);
				expect(response.status).toBe(200);
				expect(response.headers.get("content-type")).toBe(
					"application/x-x509-ca-cert",
				);
				const body = Buffer.from(
					yield* Effect.tryPromise(() => response.arrayBuffer()),
				);
				expect(body).toEqual(caPayload);
			}).pipe(Effect.provide(Layer.fresh(routerLayer)));
		}),
	);

	it.effect("serves nested SSE health from the daemon status response", () =>
		Effect.gen(function* () {
			const staticDir = yield* makeStaticDir;
			const routerLayer = makeDaemonRouterLayer(staticDir, { projects: [] });

			yield* Effect.gen(function* () {
				const handler = yield* DaemonHttpRequestHandlerTag;
				const { port } = yield* startServer(handler);

				const response = yield* Effect.tryPromise(() =>
					fetch(`http://127.0.0.1:${port}/health`),
				);
				expect(response.status).toBe(200);
				const body = (yield* Effect.tryPromise(() => response.json())) as {
					projects: Array<{ sse?: unknown }>;
				};
				expect(body.projects[0]?.sse).toEqual({
					connected: true,
					lastEventAt: 1_234,
					reconnectCount: 2,
					stale: false,
				});
			}).pipe(Effect.provide(Layer.fresh(routerLayer)));
		}),
	);
	it.effect(
		"serves daemon project counts from the store for opened and unopened projects",
		() =>
			Effect.gen(function* () {
				const staticDir = yield* makeStaticDir;
				const routerLayer = makeDaemonRouterLayer(staticDir, {
					projects: [
						[
							"alpha",
							{
								_tag: "Ready",
								project: {
									slug: "alpha",
									folders: ["/work/alpha"],
									title: "Alpha",
									lastUsed: 200,
								},
							},
						],
						[
							"broken",
							{
								_tag: "Error",
								project: {
									slug: "broken",
									folders: ["/work/broken"],
									title: "Broken",
									lastUsed: 100,
								},
								error: "startup failed",
							},
						],
					],
					projectSnapshots: new Map([
						[
							"alpha",
							{
								clients: 3,
								isProcessing: true,
								sse: {
									connected: true,
									lastEventAt: 1_234,
									reconnectCount: 2,
									stale: false,
								},
							},
						],
					]),
				});

				yield* Effect.gen(function* () {
					const sql = Context.get(yield* PersistenceStore, SqlClient.SqlClient);
					for (const [slug, count] of [
						["alpha", 7],
						["broken", 5],
						["removed", 9],
					] as const) {
						for (let i = 0; i < count; i++)
							yield* sql`INSERT INTO sessions (id, provider, created_at, updated_at, project_id)
								VALUES (${`${slug}-${i}`}, 'claude', 1, 1, ${slug})`;
					}
					const handler = yield* DaemonHttpRequestHandlerTag;
					const { port } = yield* startServer(handler);

					const response = yield* Effect.tryPromise(() =>
						fetch(`http://127.0.0.1:${port}/api/projects`),
					);
					expect(response.status).toBe(200);
					const body = (yield* Effect.tryPromise(() => response.json())) as {
						projects: Array<{
							slug: string;
							path: string;
							title: string;
							status: string;
							error?: string;
							sessions: number;
							clients: number;
							isProcessing: boolean;
						}>;
					};
					expect(body.projects).toEqual([
						{
							slug: "alpha",
							path: "/work/alpha",
							title: "Alpha",
							status: "ready",
							sessions: 7,
							clients: 3,
							isProcessing: true,
						},
						{
							slug: "broken",
							path: "/work/broken",
							title: "Broken",
							status: "error",
							error: "startup failed",
							sessions: 5,
							clients: 0,
							isProcessing: false,
						},
					]);
				}).pipe(Effect.provide(Layer.fresh(routerLayer)));
			}),
	);

	it.effect("serves the root SPA and reads daemon-owned project status", () =>
		Effect.gen(function* () {
			const staticDir = yield* makeStaticDir;
			const routerLayer = makeDaemonRouterLayer(staticDir, {
				projects: [
					[
						"solo",
						{
							_tag: "Ready",
							project: {
								slug: "solo",
								folders: ["/work/solo"],
								title: "Solo",
								lastUsed: 1,
							},
						},
					],
				],
			});

			yield* Effect.gen(function* () {
				const handler = yield* DaemonHttpRequestHandlerTag;
				const { port } = yield* startServer(handler);

				const rootResponse = yield* Effect.tryPromise(() =>
					fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" }),
				);
				expect(rootResponse.status).toBe(200);
				expect(rootResponse.headers.get("location")).toBeNull();
				expect(yield* Effect.tryPromise(() => rootResponse.text())).toBe(
					"<html>app</html>",
				);

				const statusResponse = yield* Effect.tryPromise(() =>
					fetch(`http://127.0.0.1:${port}/p/solo/api/status`),
				);
				expect(statusResponse.status).toBe(200);
				expect(yield* Effect.tryPromise(() => statusResponse.json())).toEqual({
					status: "ready",
				});

				const missingResponse = yield* Effect.tryPromise(() =>
					fetch(`http://127.0.0.1:${port}/p/missing/api/status`),
				);
				expect(missingResponse.status).toBe(404);
				expect(yield* Effect.tryPromise(() => missingResponse.json())).toEqual({
					error: {
						code: "NOT_FOUND",
						message: 'Project "missing" not found',
					},
				});
			}).pipe(Effect.provide(Layer.fresh(routerLayer)));
		}),
	);

	it.effect("serves push routes from the Effect-owned push manager", () =>
		Effect.gen(function* () {
			const staticDir = yield* makeStaticDir;
			const added: Array<{
				readonly endpoint: string;
				readonly subscription: PushSubscriptionData;
			}> = [];
			const removed: string[] = [];
			const routerLayer = makeDaemonRouterLayer(staticDir, {
				projects: [],
				pushManager: {
					getPublicKey: () => "daemon-vapid-key",
					addSubscription: (endpoint, subscription) => {
						added.push({ endpoint, subscription });
					},
					removeSubscription: (endpoint) => {
						removed.push(endpoint);
					},
					sendToAll: async () => noDevices,
				},
			});

			yield* Effect.gen(function* () {
				const handler = yield* DaemonHttpRequestHandlerTag;
				const { port } = yield* startServer(handler);

				const keyResponse = yield* Effect.tryPromise(() =>
					fetch(`http://127.0.0.1:${port}/api/push/vapid-key`),
				);
				expect(keyResponse.status).toBe(200);
				expect(yield* Effect.tryPromise(() => keyResponse.json())).toEqual({
					publicKey: "daemon-vapid-key",
				});

				const subscribeResponse = yield* Effect.tryPromise(() =>
					fetch(`http://127.0.0.1:${port}/api/push/subscribe`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							subscription: {
								endpoint: "https://push.example/sub",
								keys: { p256dh: "p256dh", auth: "auth" },
							},
						}),
					}),
				);
				expect(subscribeResponse.status).toBe(200);
				expect(added).toEqual([
					{
						endpoint: "https://push.example/sub",
						subscription: {
							endpoint: "https://push.example/sub",
							keys: { p256dh: "p256dh", auth: "auth" },
						},
					},
				]);

				const unsubscribeResponse = yield* Effect.tryPromise(() =>
					fetch(`http://127.0.0.1:${port}/api/push/unsubscribe`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ endpoint: "https://push.example/sub" }),
					}),
				);
				expect(unsubscribeResponse.status).toBe(200);
				expect(removed).toEqual(["https://push.example/sub"]);
			}).pipe(Effect.provide(Layer.fresh(routerLayer)));
		}),
	);
});
