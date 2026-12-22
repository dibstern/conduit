// The daemon's side of the Keeper link, over a scripted Keeper on its IPC
// channel. Connections are real TCP connections, handed in with their socket
// the way Node delivers ('message', message, socket) on the channel.
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import {
	type AddressInfo,
	createConnection,
	createServer,
	type Socket as NetSocket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
	childrenOutlive,
	fromKeeper,
	KeeperLink,
	ShutdownSignalTag,
	selfListen,
} from "../../../src/lib/domain/daemon/Services/keeper-link.js";
import type {
	DaemonMessage,
	KeeperEndpoint,
} from "../../../src/lib/keeper/protocol.js";
import { SERVER_BUILD_ID } from "../../../src/lib/server/build-update.js";

/** A Keeper that answers each link message as the real one does. */
const scriptedKeeper = (mainPort: number) => {
	const sent: DaemonMessage[] = [];
	const channel = Object.assign(new EventEmitter(), {
		send: (message: DaemonMessage) => {
			sent.push(message);
			const reply =
				message.keeper === "warmed"
					? { keeper: "takeOver" }
					: { keeper: "listening", endpoints: { main: { port: mainPort } } };
			queueMicrotask(() => channel.emit("message", reply));
		},
	});
	return { channel, sent };
};

/**
 * Accepts one real connection and hands it over on the channel, unread. The
 * client writes nothing until then; like a socket sent over IPC, it arrives
 * unpaused.
 */
const handIn = (channel: EventEmitter, endpoint: KeeperEndpoint) =>
	new Promise<NetSocket>((resolve) => {
		let client: NetSocket | undefined;
		const keeper = createServer((socket) => {
			channel.emit("message", { keeper: "connection", endpoint }, socket);
			keeper.close();
			if (client) resolve(client);
		});
		keeper.listen(0, "127.0.0.1", () => {
			client = createConnection(
				(keeper.address() as AddressInfo).port,
				"127.0.0.1",
			);
		});
	});

/** Everything the client receives until the connection closes. */
const received = (client: NetSocket, request = "") =>
	new Promise<string>((resolve) => {
		let text = "";
		client.on("data", (chunk) => {
			text += chunk.toString();
		});
		client.on("error", () => {});
		client.on("close", () => resolve(text));
		client.end(request);
	});

/** This process's SIGINT, SIGTERM and SIGHUP listener counts. */
const signalListeners = (): [number, number, number] => [
	process.listenerCount("SIGINT"),
	process.listenerCount("SIGTERM"),
	process.listenerCount("SIGHUP"),
];

describe("fromKeeper", () => {
	it("takes over, serves and answers on the Keeper's word, and drops what nothing serves", async () => {
		const { channel, sent } = scriptedKeeper(4100);
		const main = createHttpServer((_, response) => response.end("main"));
		const body = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const link = yield* KeeperLink;
					// Anything off the link is not for the daemon.
					channel.emit("message", { mark: "not the link's" });
					yield* link.takeOver;

					// A Replace that failed in Warm-up reaches whoever follows them.
					const failed = yield* link.replaceFailed.pipe(
						Stream.take(1),
						Stream.runDrain,
						Effect.forkScoped({ startImmediately: true }),
					);
					channel.emit("message", { keeper: "replaceFailed" });
					yield* Fiber.join(failed);

					const serving = yield* Scope.make();
					const bindings = yield* link
						.serve({ main: { server: main, port: 0, host: "127.0.0.1" } })
						.pipe(Effect.provideService(Scope.Scope, serving));
					expect(bindings).toEqual({ main: { port: 4100 } });
					expect(sent).toEqual([
						{ keeper: "warmed", buildId: SERVER_BUILD_ID },
						{
							keeper: "serving",
							endpoints: { main: { port: 0, host: "127.0.0.1" } },
						},
					]);

					// A CLI connection handed in before the RPC loop runs waits for it.
					const cli = yield* Effect.promise(() => handIn(channel, "cli"));
					const cliServer = yield* link.cliServer;
					yield* Effect.forkScoped(
						cliServer.run((socket) =>
							Effect.scoped(
								Effect.gen(function* () {
									// Opening the reader opens the connection.
									yield* socket.reader;
									const writer = yield* socket.writer;
									yield* writer.write("cli\n");
								}),
							),
						),
					);
					expect(yield* Effect.promise(() => received(cli))).toBe("cli\n");

					const http = yield* Effect.promise(() => handIn(channel, "main"));
					const response = yield* Effect.promise(() =>
						received(http, "GET / HTTP/1.0\r\n\r\n"),
					);
					// Onboarding was never served.
					const unserved = yield* Effect.promise(() =>
						handIn(channel, "onboarding"),
					);
					expect(yield* Effect.promise(() => received(unserved))).toBe("");

					// A closed server takes no more of the Keeper's connections.
					yield* Scope.close(serving, Exit.void);
					const late = yield* Effect.promise(() => handIn(channel, "main"));
					expect(
						yield* Effect.promise(() =>
							received(late, "GET / HTTP/1.0\r\n\r\n"),
						),
					).toBe("");
					return response;
				}),
			).pipe(Effect.provide(Layer.fresh(fromKeeper("/unused.sock", channel)))),
		);
		expect(body).toMatch(/^HTTP\/1\.1 200 OK[\s\S]*\r\n\r\nmain$/);
		// The layer's end stops listening to the Keeper.
		expect(channel.listenerCount("message")).toBe(0);
		expect(channel.listenerCount("disconnect")).toBe(0);
	});

	it("steps down on the Keeper's word, keeps children and fails a waiting start when orphaned, and leaves signals to the Keeper", async () => {
		const before = signalListeners();
		const { channel, sent } = scriptedKeeper(0);
		const linked = () => Layer.fresh(fromKeeper("/unused.sock", channel));
		const stopped = await Effect.runPromise(
			Effect.gen(function* () {
				expect(signalListeners()).toEqual(before.map((count) => count + 1));
				process.emit("SIGTERM");
				const request = yield* ShutdownSignalTag;
				expect(yield* Deferred.isDone(request)).toBe(false);
				yield* (yield* KeeperLink).ask("stop");
				expect(sent).toContainEqual({ keeper: "ask", ask: "stop" });
				channel.emit("message", { keeper: "stepDown", keepChildren: false });
				// The first request decides; the channel closing after it changes nothing.
				channel.emit("disconnect");
				return yield* childrenOutlive;
			}).pipe(Effect.provide(linked())),
		);
		expect(stopped).toBe(false);
		const orphaned = await Effect.runPromise(
			Effect.gen(function* () {
				channel.emit("disconnect");
				return yield* Deferred.await(yield* ShutdownSignalTag);
			}).pipe(Effect.provide(linked())),
		);
		expect(orphaned).toEqual({ keepChildren: true });
		// A start still waiting on its Keeper fails rather than waiting forever.
		const silent = Object.assign(new EventEmitter(), { send: () => {} });
		const waiting = await Effect.runPromiseExit(
			Effect.gen(function* () {
				const link = yield* KeeperLink;
				queueMicrotask(() => silent.emit("disconnect"));
				yield* link.takeOver;
			}).pipe(Effect.provide(Layer.fresh(fromKeeper("/unused.sock", silent)))),
		);
		expect(Exit.isFailure(waiting)).toBe(true);
		expect(signalListeners()).toEqual(before);
	});
});

describe("selfListen", () => {
	it("takes the CLI socket over from a dead server and refuses it while one answers", async () => {
		const directory = await mkdtemp(join(tmpdir(), "self-listen-"));
		const path = join(directory, "relay.sock");
		// A server that exits without closing leaves its socket file behind.
		execFileSync(process.execPath, [
			"-e",
			"require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
			path,
		]);
		try {
			const refused = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const link = yield* KeeperLink;
						yield* link.cliServer;
						const metadata = yield* Effect.promise(() => stat(path));
						expect(metadata.isSocket()).toBe(true);
						expect(metadata.mode & 0o777).toBe(0o600);
						return yield* Effect.flip(link.cliServer);
					}),
				).pipe(Effect.provide(selfListen(path))),
			);
			expect(refused).toMatchObject({
				message: `A Conduit server is already listening at ${path}.`,
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("steps down keeping children on SIGINT or SIGTERM, and answers its own asks", async () => {
		const [sigint, sigterm, sighup] = signalListeners();
		const decided = (act: Effect.Effect<unknown, never, KeeperLink>) =>
			Effect.runPromise(
				Effect.gen(function* () {
					yield* act;
					return yield* Deferred.await(yield* ShutdownSignalTag);
				}).pipe(Effect.provide(selfListen("/unused.sock"))),
			);
		const ask = (request: "replace" | "stop") =>
			Effect.flatMap(KeeperLink, (link) => link.ask(request));
		const signal = (name: NodeJS.Signals) =>
			Effect.sync(() => process.emit(name));

		expect(
			await decided(
				Effect.sync(() => {
					expect(signalListeners()).toEqual([sigint + 1, sigterm + 1, sighup]);
				}).pipe(Effect.andThen(signal("SIGINT"))),
			),
		).toEqual({ keepChildren: true });
		expect(await decided(signal("SIGTERM"))).toEqual({ keepChildren: true });
		expect(await decided(ask("replace"))).toEqual({ keepChildren: true });
		// A stop asked first stays a stop when a signal follows.
		expect(
			await decided(ask("stop").pipe(Effect.andThen(signal("SIGTERM")))),
		).toEqual({ keepChildren: false });
		expect(signalListeners()).toEqual([sigint, sigterm, sighup]);
	});
});
