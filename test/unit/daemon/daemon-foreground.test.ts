import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it, vi } from "vitest";

import {
	defaultDaemonConfig,
	loadDaemonConfigResult,
} from "../../../src/lib/daemon/config-persistence.js";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import { startForegroundDaemon } from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";
import {
	KeeperLink,
	selfListen,
} from "../../../src/lib/domain/daemon/Services/keeper-link.js";
import { ENV } from "../../../src/lib/env.js";

async function listen(server: Server): Promise<number> {
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (typeof address !== "object" || address == null) {
				throw new Error("Expected TCP server address");
			}
			resolve(address.port);
		});
	});
}

async function closeServer(server: Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}

const expectedBasicAuth = (username: string, password: string) =>
	`Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

/**
 * Minimal OpenCode: health, path and a live event stream. `healthAuthorization`
 * guards only the health probe, the request under test.
 */
const fakeOpenCode = (
	requests: string[],
	healthAuthorization?: string,
): Server =>
	createServer((req, res) => {
		requests.push(req.url ?? "");
		if (
			req.url === "/global/health" &&
			healthAuthorization &&
			req.headers.authorization !== healthAuthorization
		) {
			res.writeHead(401);
			res.end("unauthorized");
			return;
		}
		if (req.url?.startsWith("/global/event")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`data: ${JSON.stringify({ payload: { id: "1", type: "server.connected", properties: {} } })}\n\n`,
			);
			return;
		}
		const path = { state: "/", config: "/", worktree: "/", directory: "/" };
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(req.url === "/path" ? path : { healthy: true }));
	});

describe("startForegroundDaemon", () => {
	it("starts an Effect-backed foreground handle with isolated config", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-foreground-"));
		const configDir = join(root, "config");
		const staticDir = join(root, "static");
		const projectDir = join(root, "project");
		mkdirSync(staticDir);
		mkdirSync(projectDir);
		writeFileSync(join(staticDir, "index.html"), "<html>ok</html>", {
			flag: "w",
		});

		const daemon = await startForegroundDaemon({
			port: 0,
			configDir,
			socketPath: join(root, "relay.sock"),
			staticDir,
			tlsEnabled: false,
			smartDefault: false,
			logLevel: "error",
			logFormat: "json",
		});

		try {
			expect(daemon.port).toBeGreaterThan(0);
			expect(daemon.onboardingPort).toBeNull();

			const project = await daemon.addProject(projectDir);
			expect(project.slug).toBe("project");

			const status = await daemon.getStatus();
			expect(status.projectCount).toBe(1);
			expect(status.projects.map((p) => p.slug)).toEqual(["project"]);
			expect((await daemon.getProjects()).map((p) => p.slug)).toEqual([
				"project",
			]);
		} finally {
			await daemon.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("a SIGTERM stops the daemon and settles `stopped`", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-foreground-"));
		const staticDir = join(root, "static");
		const socketPath = join(root, "relay.sock");
		mkdirSync(staticDir);
		writeFileSync(join(staticDir, "index.html"), "<html>ok</html>");
		const daemon = await startForegroundDaemon({
			port: 0,
			configDir: join(root, "config"),
			socketPath,
			staticDir,
			tlsEnabled: false,
			smartDefault: false,
			logLevel: "error",
			logFormat: "json",
		});
		try {
			// Invokes the installed SIGTERM listeners without the default action.
			process.emit("SIGTERM");
			await daemon.stopped;
			expect(existsSync(socketPath)).toBe(false);
		} finally {
			await daemon.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps a setting the serving generation saved during Warm-up", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-foreground-overlap-"));
		const configDir = join(root, "config");
		const staticDir = join(root, "static");
		mkdirSync(configDir);
		mkdirSync(staticDir);
		writeFileSync(join(staticDir, "index.html"), "<html>ok</html>");
		const save = (autoSettleAfterDays: number) =>
			writeFileSync(
				join(configDir, "daemon.json"),
				JSON.stringify({ ...defaultDaemonConfig(), autoSettleAfterDays }),
			);
		save(1);
		let takeOver!: () => void;
		const tookOver = new Promise<void>((resolve) => {
			takeOver = resolve;
		});
		// A Keeper that says to take over only once the test lets it.
		const keeperLink = (socketPath: string) => {
			const link = selfListen(socketPath);
			return Layer.merge(
				link,
				Layer.effect(
					KeeperLink,
					Effect.gen(function* () {
						return KeeperLink.of({
							...(yield* KeeperLink),
							takeOver: Effect.promise(() => tookOver),
						});
					}),
				).pipe(Layer.provide(link)),
			);
		};
		const starting = startForegroundDaemon(
			{
				port: 0,
				configDir,
				socketPath: join(root, "relay.sock"),
				staticDir,
				tlsEnabled: false,
				smartDefault: false,
				logLevel: "error",
				logFormat: "json",
			},
			keeperLink,
		);
		// It read daemon.json before its first await; the serving one saves now.
		save(3);
		takeOver();
		const daemon = await starting;
		try {
			const saved = loadDaemonConfigResult(configDir);
			expect(Result.isSuccess(saved) && saved.success).toMatchObject({
				autoSettleAfterDays: 3,
			});
		} finally {
			await daemon.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("health-checks an opencodeUrl default instance only once it starts", async () => {
		const requests: string[] = [];
		const healthServer = fakeOpenCode(requests);
		const opencodePort = await listen(healthServer);
		const root = mkdtempSync(join(tmpdir(), "conduit-foreground-health-"));
		const configDir = join(root, "config");
		const staticDir = join(root, "static");
		const socketPath = join(root, "relay.sock");
		mkdirSync(staticDir);
		writeFileSync(join(staticDir, "index.html"), "<html>ok</html>", {
			flag: "w",
		});

		const daemon = await startForegroundDaemon({
			port: 0,
			configDir,
			socketPath,
			staticDir,
			opencodeUrl: `http://127.0.0.1:${opencodePort}`,
			tlsEnabled: false,
			smartDefault: false,
			logLevel: "error",
			logFormat: "json",
		});

		try {
			expect(await daemon.getInstances()).toEqual([
				expect.objectContaining({ id: "opencode", status: "stopped" }),
				expect.objectContaining({ id: "claude", driver: "claude" }),
			]);
			expect(requests).toEqual([]);
			await sendRpcRequest(socketPath, {
				_tag: "StartInstance",
				instanceId: "opencode",
			});
			await vi.waitFor(async () => {
				expect(await daemon.getInstances()).toEqual([
					expect.objectContaining({
						id: "opencode",
						managed: false,
						port: opencodePort,
						status: "healthy",
					}),
					expect.objectContaining({ id: "claude", driver: "claude" }),
				]);
			});
		} finally {
			await daemon.stop();
			healthServer.closeAllConnections();
			await closeServer(healthServer);
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("authenticates default instance health checks with OpenCode credentials", async () => {
		const previousPassword = process.env["OPENCODE_SERVER_PASSWORD"];
		const previousUsername = process.env["OPENCODE_SERVER_USERNAME"];
		const previousStartupPassword = ENV.opencodePassword;
		const previousStartupUsername = ENV.opencodeUsername;

		try {
			process.env["OPENCODE_SERVER_PASSWORD"] = "health-secret";
			process.env["OPENCODE_SERVER_USERNAME"] = "opencode";
			Object.assign(ENV, {
				opencodePassword: "health-secret",
				opencodeUsername: "opencode",
			});

			const healthServer = fakeOpenCode(
				[],
				expectedBasicAuth("opencode", "health-secret"),
			);
			const opencodePort = await listen(healthServer);
			const root = mkdtempSync(
				join(tmpdir(), "conduit-foreground-auth-health-"),
			);
			const configDir = join(root, "config");
			const staticDir = join(root, "static");
			const socketPath = join(root, "relay.sock");
			mkdirSync(staticDir);
			writeFileSync(join(staticDir, "index.html"), "<html>ok</html>", {
				flag: "w",
			});

			const daemon = await startForegroundDaemon({
				port: 0,
				configDir,
				socketPath,
				staticDir,
				opencodeUrl: `http://127.0.0.1:${opencodePort}`,
				tlsEnabled: false,
				smartDefault: false,
				logLevel: "error",
				logFormat: "json",
			});

			try {
				await sendRpcRequest(socketPath, {
					_tag: "StartInstance",
					instanceId: "opencode",
				});
				await vi.waitFor(async () => {
					expect(await daemon.getInstances()).toEqual([
						expect.objectContaining({
							id: "opencode",
							managed: false,
							port: opencodePort,
							status: "healthy",
						}),
						expect.objectContaining({ id: "claude", driver: "claude" }),
					]);
				});
			} finally {
				await daemon.stop();
				healthServer.closeAllConnections();
				await closeServer(healthServer);
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			Object.assign(ENV, {
				opencodePassword: previousStartupPassword,
				opencodeUsername: previousStartupUsername,
			});
			if (previousPassword === undefined) {
				delete process.env["OPENCODE_SERVER_PASSWORD"];
			} else {
				process.env["OPENCODE_SERVER_PASSWORD"] = previousPassword;
			}
			if (previousUsername === undefined) {
				delete process.env["OPENCODE_SERVER_USERNAME"];
			} else {
				process.env["OPENCODE_SERVER_USERNAME"] = previousUsername;
			}
		}
	});

	it("serves instance lifecycle commands through the foreground RPC socket", async () => {
		const root = mkdtempSync(join(tmpdir(), "conduit-foreground-rpc-"));
		const configDir = join(root, "config");
		const staticDir = join(root, "static");
		const socketPath = join(root, "relay.sock");
		mkdirSync(staticDir);
		writeFileSync(join(staticDir, "index.html"), "<html>ok</html>", {
			flag: "w",
		});

		const daemon = await startForegroundDaemon({
			port: 0,
			configDir,
			socketPath,
			staticDir,
			tlsEnabled: false,
			smartDefault: false,
			logLevel: "error",
			logFormat: "json",
		});

		try {
			const addResult = await sendRpcRequest(socketPath, {
				_tag: "AddInstance",
				name: "Alt Provider",
				port: 4555,
				managed: false,
				url: "http://127.0.0.1:4555",
			});
			const added = addResult.instances.find(
				(instance) => instance.id === addResult.addedInstanceId,
			);
			expect(added).toBeDefined();
			if (added === undefined)
				throw new Error("Added instance missing from RPC response");
			expect(added).toMatchObject({
				id: "alt-provider",
				name: "Alt Provider",
				port: 4555,
				managed: false,
				status: "starting",
			});

			const updateResult = await sendRpcRequest(socketPath, {
				_tag: "UpdateInstance",
				instanceId: added.id,
				name: "Renamed Provider",
				port: 4556,
			});
			expect(
				updateResult.instances.find((instance) => instance.id === added.id),
			).toMatchObject({
				id: added.id,
				name: "Renamed Provider",
				port: 4556,
			});

			const stopResult = await sendRpcRequest(socketPath, {
				_tag: "StopInstance",
				instanceId: added.id,
			});
			expect(stopResult.instances).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: added.id, status: "stopped" }),
					expect.objectContaining({ id: "claude", driver: "claude" }),
				]),
			);

			const statusResult = await sendRpcRequest(socketPath, {
				_tag: "GetInstanceStatus",
				instanceId: added.id,
			});
			expect(statusResult.instance).toMatchObject({
				id: added.id,
				status: "stopped",
			});

			const listResult = await sendRpcRequest(socketPath, {
				_tag: "GetInstances",
			});
			expect(listResult.instances).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						id: added.id,
						name: "Renamed Provider",
						status: "stopped",
					}),
					expect.objectContaining({ id: "claude", driver: "claude" }),
				]),
			);

			const removeResult = await sendRpcRequest(socketPath, {
				_tag: "RemoveInstance",
				instanceId: added.id,
			});
			expect(removeResult.instances).toEqual([
				expect.objectContaining({ id: "claude", driver: "claude" }),
			]);
			expect(await daemon.getInstances()).toEqual([
				expect.objectContaining({ id: "claude", driver: "claude" }),
			]);
		} finally {
			await daemon.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
