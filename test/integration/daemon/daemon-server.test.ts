//
// Extracted from test/unit/daemon/daemon.test.ts — these tests start real
// HTTP servers and make real network requests, making them too slow for the
// unit test suite (~15s total). Run via `pnpm test:integration`.
//
// Covers:
// - Lazy RPC activation and project status while project starts run or fail
// - Rejection of removed per-project socket paths
// - WS upgrade rejection for non-matching URLs
// - Instance status broadcast and health checking

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
	afterEach,
	assert,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import {
	type ForegroundDaemonHandle,
	startForegroundDaemon,
} from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";

function makeTmpDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function cleanTmpDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// ignore
	}
}

const PROJECT_STARTUP =
	"../../../src/lib/domain/daemon/Layers/project-startup.js";

/** A fresh daemon module graph whose projects start with `startProject`. */
async function withProjectStart(
	startProject: () => Effect.Effect<void, Error>,
) {
	vi.resetModules();
	vi.doMock(PROJECT_STARTUP, () => ({ startProject }));
	const foreground = await import(
		"../../../src/lib/domain/daemon/Layers/daemon-foreground.js"
	);
	return foreground.startForegroundDaemon;
}

function daemonOpts(tmpDir: string, port = 0) {
	return {
		configDir: tmpDir,
		socketPath: join(tmpDir, "relay.sock"),
		port,
		smartDefault: false,
	};
}

describe("daemon project readiness and socket routing", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = makeTmpDir("daemon-ws-upgrade-");
	});

	afterEach(() => {
		vi.doUnmock(PROJECT_STARTUP);
		cleanTmpDir(tmpDir);
	});

	it("reports a registering project as ready after its start finishes", async () => {
		let releaseStart!: () => void;
		const startGate = new Promise<void>((resolve) => {
			releaseStart = resolve;
		});
		const startProjectMock = vi.fn(() => Effect.promise(() => startGate));
		const startDaemon = await withProjectStart(startProjectMock);
		const slug = "ws-test-app";
		const projectDir = join(tmpDir, slug);
		mkdirSync(projectDir, { recursive: true });
		let d: ForegroundDaemonHandle | null = null;

		try {
			d = await startDaemon({
				...daemonOpts(tmpDir),
				opencodeUrl: "http://localhost:4096",
			});
			const runningDaemon = d;

			await runningDaemon.addProject(projectDir);
			const registering = await sendRpcRequest(join(tmpDir, "relay.sock"), {
				_tag: "GetStatus",
			});
			expect(
				registering.projects.find((project) => project.slug === slug)?.status,
			).toBe("registering");
			expect(startProjectMock).not.toHaveBeenCalled();
			let attachmentSettled = false;
			const attachment = sendRpcRequest(join(tmpDir, "relay.sock"), {
				_tag: "GetCommands",
				projectSlug: slug,
			}).finally(() => {
				attachmentSettled = true;
			});

			await vi.waitFor(() => {
				expect(startProjectMock).toHaveBeenCalledOnce();
			});
			expect(attachmentSettled).toBe(false);
			expect(
				(await runningDaemon.getStatus()).projects.find(
					(project) => project.slug === slug,
				)?.status,
			).toBe("registering");

			releaseStart();
			expect(await attachment).toMatchObject({ projectSlug: slug });

			await vi.waitFor(async () => {
				expect(
					(await runningDaemon.getStatus()).projects.find(
						(project) => project.slug === slug,
					)?.status,
				).toBe("ready");
			});
			const ready = await sendRpcRequest(join(tmpDir, "relay.sock"), {
				_tag: "GetStatus",
			});
			expect(
				ready.projects.find((project) => project.slug === slug)?.status,
			).toBe("ready");
		} finally {
			releaseStart();
			await d?.stop();
		}
	});

	it.each([
		"/p/ghost/ws",
		"/p/ghost/rpc",
	])("rejects removed socket path %s", async (path) => {
		const d = await startForegroundDaemon(daemonOpts(tmpDir));
		const port = d.port;

		try {
			const error = await new Promise<Error>((resolve) => {
				const req = http.request({
					hostname: "127.0.0.1",
					port,
					path,
					headers: {
						Connection: "Upgrade",
						Upgrade: "websocket",
						"Sec-WebSocket-Version": "13",
						"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
					},
				});
				const timeout = setTimeout(() => {
					req.destroy();
					resolve(new Error("timed out"));
				}, 5000);
				req.on("error", (err) => {
					clearTimeout(timeout);
					resolve(err);
				});
				req.end();
			});

			// Socket should be destroyed by the daemon (connection reset or closed)
			expect(error).toMatchObject({ code: "ECONNRESET" });
		} finally {
			await d.stop();
		}
	});

	it("reports a failed project start while daemon RPC remains available", async () => {
		const startProjectMock = vi.fn(() =>
			Effect.fail(new Error("Project startup failed")),
		);
		const startDaemon = await withProjectStart(startProjectMock);
		const slug = "error-app";
		let d: ForegroundDaemonHandle | null = null;

		try {
			d = await startDaemon(daemonOpts(tmpDir));
			const directory = join(tmpDir, slug);
			mkdirSync(directory);
			await d.addProject(directory);
			expect(startProjectMock).not.toHaveBeenCalled();
			await expect(
				sendRpcRequest(join(tmpDir, "relay.sock"), {
					_tag: "GetCommands",
					projectSlug: slug,
				}),
			).rejects.toMatchObject({
				_tag: "WsRpcError",
				message: expect.stringContaining(`Project "${slug}" unavailable`),
			});
			expect(startProjectMock).toHaveBeenCalledOnce();
			const runningDaemon = d;
			await vi.waitFor(async () => {
				const project = (await runningDaemon.getStatus()).projects.find(
					(entry) => entry.slug === slug,
				);
				expect(project?.status).toBe("error");
			});
			const failed = await sendRpcRequest(join(tmpDir, "relay.sock"), {
				_tag: "GetStatus",
			});
			expect(
				failed.projects.find((project) => project.slug === slug)?.status,
			).toBe("error");
		} finally {
			await d?.stop();
		}
	});

	it("WS upgrade on a path other than /rpc destroys socket", async () => {
		const d = await startForegroundDaemon(daemonOpts(tmpDir));
		const port = d.port;

		try {
			const error = await new Promise<Error>((resolve) => {
				const req = http.request({
					hostname: "127.0.0.1",
					port,
					path: "/invalid",
					headers: {
						Connection: "Upgrade",
						Upgrade: "websocket",
						"Sec-WebSocket-Version": "13",
						"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
					},
				});
				const timeout = setTimeout(() => {
					req.destroy();
					resolve(new Error("timed out"));
				}, 5000);
				req.on("error", (err) => {
					clearTimeout(timeout);
					resolve(err);
				});
				req.end();
			});

			expect(error).toBeDefined();
		} finally {
			await d.stop();
		}
	});
});

describe("instance status broadcast", () => {
	let tmpDir: string;
	let daemon: ForegroundDaemonHandle | null = null;

	beforeEach(() => {
		tmpDir = makeTmpDir("daemon-broadcast-");
	});

	afterEach(async () => {
		try {
			await daemon?.stop();
		} catch {
			// ignore
		}
		daemon = null;
		cleanTmpDir(tmpDir);
	});

	it("getInstances returns registered instances", async () => {
		daemon = await startForegroundDaemon({
			...daemonOpts(tmpDir),
			opencodeUrl: "http://localhost:4096",
		});
		const instances = await daemon.getInstances();
		expect(instances.length).toBeGreaterThan(0);
		const instance = instances[0];
		assert.exists(instance, "expected an OpenCode instance");
		expect(instance.id).toBe("opencode");
	});

	it("status_changed listener is wired (does not throw with no project open)", async () => {
		daemon = await startForegroundDaemon({
			...daemonOpts(tmpDir),
			opencodeUrl: "http://localhost:4096",
		});

		// The daemon wires status_changed events internally.
		// Verify getInstances works and the daemon was started successfully.
		const instances = await daemon.getInstances();
		expect(instances.map(({ id }) => id)).toEqual(["opencode", "claude"]);
		const instance = instances[0];
		assert.exists(instance, "expected an OpenCode instance");
		expect(instance.id).toBe("opencode");
	});

	it("health checker authenticates with real OpenCode server", async () => {
		// This test uses the real OpenCode server from OPENCODE_URL, falling back
		// to the historical default URL only when no explicit URL is configured.
		// OPENCODE_SERVER_PASSWORD must be set in the environment.
		// Without auth, OpenCode returns 401 and the instance stays unhealthy.
		// With the fix, the daemon injects auth headers into the health checker.

		const password = process.env["OPENCODE_SERVER_PASSWORD"];
		if (!password) {
			return;
		}
		const opencodeUrl = process.env["OPENCODE_URL"] ?? "http://localhost:4096";

		// Verify the server is actually there and requires auth.
		let noAuthRes: Response;
		try {
			noAuthRes = await fetch(`${opencodeUrl}/health`);
		} catch {
			return;
		}
		if (noAuthRes.ok) {
			// Server doesn't require auth — test is meaningless here
			return;
		}
		expect(noAuthRes.status).toBe(401);

		daemon = await startForegroundDaemon({
			...daemonOpts(tmpDir),
			opencodeUrl,
		});

		// External instances are probed on first use too.
		await sendRpcRequest(join(tmpDir, "relay.sock"), {
			_tag: "StartInstance",
			instanceId: "opencode",
		});
		await new Promise<void>((resolve) => {
			const check = setInterval(async () => {
				const inst = (await daemon?.getInstances())?.[0];
				if (inst && inst.status === "healthy") {
					clearInterval(check);
					resolve();
				}
			}, 200);
			setTimeout(() => {
				clearInterval(check);
				resolve();
			}, 15_000);
		});

		const instances = await daemon.getInstances();
		expect(instances.map(({ id }) => id)).toEqual(["opencode", "claude"]);
		const instance = instances[0];
		assert.exists(instance, "expected an OpenCode instance");
		expect(instance.id).toBe("opencode");
		expect(instance.status).toBe("healthy");
	}, 20_000);
});
