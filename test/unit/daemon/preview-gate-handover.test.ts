// The Preview Gate when its Server's port changes hands around the listener
// scan (conduit-test-gna0v.6): the real gate over real sockets, with a fake
// tailscale and a process table that hands the port over as a scan returns.
// Ways it could fail, each covered below:
//  1. The process that takes the port receives a request or an upgrade.
//  2. The browser is left waiting, or is not told the server stopped.
//  3. While nothing moves, the check refuses the Server itself.
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Schedule, Stream } from "effect";
import { expect, it } from "vitest";
import { makePreviewGateLive } from "../../../src/lib/domain/daemon/Layers/preview-gate-layer.js";
import { TailscaleCliTag } from "../../../src/lib/domain/daemon/Layers/tailscale-serve-layer.js";
import {
	DaemonSettings,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import {
	makeSessionActivity,
	SessionActivityTag,
} from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { AuthManagerTag } from "../../../src/lib/domain/server/Layers/auth-middleware.js";
import {
	HostProcessTable,
	makeMemoryProcessAdapter,
	makeProcessTable,
	StartTime,
} from "../../../src/lib/provider/runner/process-table.js";

const HOST = "127.0.0.1";
const STARTED = "2026-12-28T00:00:00.000Z";
const SERVER_PID = 900;
const TAKER_PID = 901;

const listen = async (server: Server, port = 0) => {
	server.listen(port, HOST);
	await once(server, "listening");
	const address = server.address();
	if (address === null || typeof address === "string")
		throw new Error("no port");
	return address.port;
};

const ask = async (port: number, headers: string) => {
	const socket = connect(port, HOST);
	let read = "";
	socket.on("data", (chunk) => (read += chunk));
	socket.on("error", () => {});
	socket.write(
		`GET /page HTTP/1.1\r\nhost: gate\r\n${headers || "connection: close\r\n"}\r\n`,
	);
	await once(socket, "close");
	return read;
};

it.each([
	["request", "", /^HTTP\/1\.1 503[\s\S]*Server stopped/],
	[
		"upgrade",
		"connection: upgrade\r\nupgrade: websocket\r\n",
		/^HTTP\/1\.1 503/,
	],
])("a process that takes the port as the gate checks it receives no byte of the %s", async (_, headers, stopped) => {
	const configDir = mkdtempSync(join(tmpdir(), "conduit-gate-handover-"));
	const app = createHttpServer((_request, response) => response.end("app"));
	app.on("upgrade", (_request, socket) =>
		socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\napp"),
	);
	const received: Buffer[] = [];
	const taker = createServer((socket) => {
		socket.on("error", () => {});
		socket.on("data", (chunk: Buffer) => {
			received.push(chunk);
			socket.destroy();
		});
	});
	const port = await listen(app);
	let holder = SERVER_PID;
	let handOver = false;
	const running = {
		state: "running",
		startTime: StartTime.make(STARTED),
		ppid: 1,
		pgid: 1,
	} as const;
	const table = makeProcessTable(
		makeMemoryProcessAdapter({
			processes: new Map([
				[SERVER_PID, running],
				[TAKER_PID, running],
			]),
			listening: () =>
				Effect.promise(async () => {
					const seen = new Map([[holder, [{ port, host: HOST }]]]);
					if (handOver && holder === SERVER_PID) {
						holder = TAKER_PID;
						app.close();
						app.closeAllConnections();
						await listen(taker, port);
					}
					return seen;
				}),
		}),
	);
	const read = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const activity = yield* makeSessionActivity;
				activity.background.publish(
					"s",
					{ tag: "none" },
					{
						servers: new Map([
							[
								port,
								{
									key: {
										port,
										pid: SERVER_PID,
										startedAt: Date.parse(STARTED),
									},
									command: "node app.js",
									cwd: "/w",
									source: "declared",
									role: "serving",
								},
							],
						]),
					},
				);
				const config = {
					...makeDaemonConfigFromOptions({}),
					tailscaleServeEnabled: true,
				};
				yield* Layer.build(
					makePreviewGateLive(configDir).pipe(
						Layer.provide(
							Layer.mergeAll(
								Layer.succeed(SessionActivityTag, activity),
								Layer.succeed(HostProcessTable, table),
								Layer.succeed(DaemonSettings, {
									get: Effect.succeed(config),
									changes: Stream.empty,
									update: () => Effect.die("not used"),
								}),
								Layer.succeed(AuthManagerTag, {
									hasPin: () => Effect.succeed(false),
									validateCookie: () => Effect.succeed(false),
									authenticate: () => Effect.die("not used"),
									checkPin: () => Effect.die("not used"),
									getRemainingAttempts: () => Effect.die("not used"),
									getPinHash: () => Effect.succeed(null),
								}),
								Layer.succeed(TailscaleCliTag, {
									exec: (args) =>
										Effect.succeed(
											args[0] === "status"
												? JSON.stringify({
														BackendState: "Running",
														Self: { DNSName: "gate.example.ts.net." },
														CertDomains: ["gate.example.ts.net"],
													})
												: "{}",
										),
								}),
							),
						),
					),
				);
				yield* Effect.sync(() => activity.gateUrls.has(port)).pipe(
					Effect.repeat({
						until: (ready) => ready,
						schedule: Schedule.spaced("5 millis"),
					}),
				);
				const [gate] = JSON.parse(
					readFileSync(join(configDir, "preview-gate.json"), "utf8"),
				) as [{ proxy: string }];
				const gatePort = Number(new URL(gate.proxy).port);
				const before = yield* Effect.promise(() => ask(gatePort, headers));
				handOver = true;
				return {
					before,
					during: yield* Effect.promise(() => ask(gatePort, headers)),
				};
			}),
		),
	);
	taker.close();
	rmSync(configDir, { recursive: true });
	expect(read.before).toContain("app");
	expect(holder).toBe(TAKER_PID);
	expect(Buffer.concat(received).toString()).toBe("");
	expect(read.during).toMatch(stopped);
});
