// Replays ServerGate.tla's steps against the real Browser Tab proxy:
// `publicProxy` (public-proxy.ts) with `sessionPolicy` (session-network-policy.ts).
// curl is the browser (a real SOCKS5 client). The Server and the other process
// are real HTTP listeners on one loopback port. `reads.live` answers truthfully
// from who listens at the moment it reads, standing in for liveServerOn's
// ledger read + listener scan; a hook moves the port between processes at the
// model's interleaving points.
//
// Exit 0: OwnCheckBeforeRelay holds and the known OnlyServerReceives finding
//         still reproduces (the baseline at the sync commit).
// Exit 1: OwnCheckBeforeRelay broke: a request went upstream without its own
//         check seeing the Server.
// Exit 2: the OnlyServerReceives finding no longer reproduces. Good news if a
//         fix landed; update the skill (model, baseline, coverage record).
import { execFile } from "node:child_process";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { Effect } from "effect";
import { publicProxy } from "../../../src/lib/domain/daemon/Services/public-proxy.js";
import { sessionPolicy } from "../../../src/lib/domain/daemon/Services/session-network-policy.js";

type Listener = {
	readonly name: string;
	readonly server: Server;
	readonly seen: Array<string>;
};

const listener = (name: string): Listener => {
	const seen: Array<string> = [];
	const server = createServer(
		(request: IncomingMessage, response: ServerResponse) => {
			seen.push(request.url ?? "");
			response.end(name);
		},
	);
	server.on("upgrade", (request: IncomingMessage, socket: Socket) => {
		seen.push(`upgrade ${request.url ?? ""}`);
		socket.end(
			`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n${name}`,
		);
	});
	return { name, server, seen };
};

const listen = (server: Server, port: number) =>
	new Promise<number>((done, fail) => {
		server.once("error", fail);
		server.listen(port, "127.0.0.1", () => {
			const address = server.address();
			done(typeof address === "object" && address !== null ? address.port : -1);
		});
	});

const curl = (args: ReadonlyArray<string>) =>
	new Promise<string>((done) =>
		execFile("curl", ["-s", "--max-time", "5", ...args], (_error, stdout) =>
			done(stdout),
		),
	);

/** When the port moves from the Server to the other process, relative to the n-th `live` read. */
type Move = { readonly at: number; readonly when: "before" | "after" };

const scenario = (
	move: Move,
	urls: (port: number) => ReadonlyArray<string>,
	extra: ReadonlyArray<string> = [],
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const server = listener("SERVER");
			const other = listener("OTHER");
			const port = yield* Effect.promise(() => listen(server.server, 0));
			let reads = 0;
			const log: Array<string> = [];
			const handOver = async () => {
				server.server.close();
				server.server.closeAllConnections();
				await listen(other.server, port);
				log.push("port moved: Server stopped, other process listens");
			};
			const policy = sessionPolicy("ses_a", {
				live: (asked) =>
					Effect.promise(async () => {
						reads += 1;
						if (reads === move.at && move.when === "before") await handOver();
						const value =
							asked === port && server.server.listening
								? {
										server: { pid: 1, startedAt: 1, port },
										host: "127.0.0.1",
									}
								: undefined;
						log.push(`live read ${reads}: ${value ? "Server" : "no Server"}`);
						if (reads === move.at && move.when === "after") await handOver();
						return value;
					}),
				listenerPid: () => Effect.succeed(undefined),
				owner: (asked) => (asked === port ? "ses_a" : undefined),
				daemonPort: Effect.succeed(1),
				daemonPid: -1,
			});
			const proxy = yield* publicProxy({ policy });
			const out = yield* Effect.promise(() =>
				curl([
					"--socks5-hostname",
					`127.0.0.1:${proxy.port}`,
					"-H",
					"Sec-Fetch-Dest: document",
					"-w",
					" %{http_code}\n",
					...extra,
					...urls(port),
				]),
			);
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					server.server.close();
					other.server.close();
					server.server.closeAllConnections();
					other.server.closeAllConnections();
				}),
			);
			return {
				curl: out.trim().split("\n"),
				log,
				server: server.seen,
				other: other.seen,
			};
		}),
	);

const main = Effect.gen(function* () {
	// Read 1 is the SOCKS CONNECT's check, read 2 is /a's own check, read 3 is /b's.
	// OwnCheckBeforeRelay: the port moves before /b's check reads it; /b must not go upstream.
	const recheck = yield* scenario({ at: 3, when: "before" }, (port) => [
		`http://localhost:${port}/a`,
		`http://localhost:${port}/b`,
	]);
	// OnlyServerReceives: the port moves after /a's check read it and before the relay connects.
	const window = yield* scenario({ at: 2, when: "after" }, (port) => [
		`http://localhost:${port}/a`,
	]);
	// The same window on a WebSocket upgrade (`splice`).
	const upgrade = yield* scenario(
		{ at: 2, when: "after" },
		(port) => [`http://localhost:${port}/ws`],
		["-H", "Connection: Upgrade", "-H", "Upgrade: websocket"],
	);
	return { recheck, window, upgrade };
});

const result = await Effect.runPromise(main);
console.log(JSON.stringify(result, null, 2));

const ownCheck =
	result.recheck.server.join(",") === "/a" && result.recheck.other.length === 0;
const finding =
	result.window.other.includes("/a") ||
	result.upgrade.other.includes("upgrade /ws");
console.log(
	`OwnCheckBeforeRelay: ${ownCheck ? "holds" : "BROKEN: a request reached a port its own check did not vouch for"}`,
);
console.log(
	`OnlyServerReceives finding: ${finding ? "reproduced (known, see SKILL.md)" : "NOT reproduced: update the skill"}`,
);
process.exit(!ownCheck ? 1 : finding ? 0 : 2);
