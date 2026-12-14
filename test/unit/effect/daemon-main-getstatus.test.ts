import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result as Either } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TlsCerts } from "../../../src/lib/cli/tls.js";

import {
	type DaemonConfig,
	loadDaemonConfigResult,
	saveDaemonConfig,
} from "../../../src/lib/daemon/config-persistence.js";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import type { ForegroundDaemonHandle } from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";
import { startForegroundDaemon } from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";
import { writeEventStore } from "../../helpers/persistence-factories.js";
import { makeTestTlsCerts } from "../../helpers/tls-cert-fixture.js";

const ensureCertsMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/lib/cli/tls.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../../src/lib/cli/tls.js")>();
	return {
		...actual,
		ensureCerts: ensureCertsMock,
		getTailscaleIP: vi.fn(() => null),
		getAllIPs: vi.fn(() => []),
	};
});

const fixtureCerts: TlsCerts = makeTestTlsCerts();

async function waitForPersistedConfig(
	configDir: string,
	predicate: (config: DaemonConfig) => boolean,
): Promise<DaemonConfig> {
	return vi.waitFor(
		() => {
			const config = Either.getOrThrowWith(
				loadDaemonConfigResult(configDir),
				(error) => error,
			);
			if (config && predicate(config)) return config;
			throw new Error(
				`Timed out waiting for persisted config: ${JSON.stringify(config)}`,
			);
		},
		{ timeout: 1_000 },
	);
}

describe("daemon main runtime config status", () => {
	let tmpDir: string;
	let daemon: ForegroundDaemonHandle | null;

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "conduit-daemon-main-status-"));
		daemon = null;
		vi.clearAllMocks();
		ensureCertsMock.mockResolvedValue(fixtureCerts);
	});

	afterEach(async () => {
		try {
			await daemon?.stop();
		} catch {
			// ignore failed startup or restart shutdown races
		}
		await rm(tmpDir, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 20,
		});
	});

	it("reports TLS success with 0.0.0.0 host and the actual bound port", async () => {
		daemon = await startForegroundDaemon({
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			staticDir: tmpDir,
			port: 0,
			tlsEnabled: true,
			smartDefault: false,
		});

		const status = await daemon.getStatus();
		expect(status.tlsEnabled).toBe(true);
		expect(status.host).toBe("0.0.0.0");
		expect(status.port).toBeGreaterThan(0);
		expect(daemon.port).toBe(status.port);
	});

	it("reports TLS disabled with the explicit loopback host", async () => {
		daemon = await startForegroundDaemon({
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			staticDir: tmpDir,
			port: 0,
			host: "127.0.0.1",
			tlsEnabled: false,
			smartDefault: false,
		});

		const status = await daemon.getStatus();
		expect(status.tlsEnabled).toBe(false);
		expect(status.host).toBe("127.0.0.1");
		expect(status.port).toBeGreaterThan(0);
		expect(daemon.port).toBe(status.port);
		expect(ensureCertsMock).not.toHaveBeenCalled();
	});

	it("preserves TLS and keep-awake config through restart and persistence", async () => {
		const socketPath = join(tmpDir, "relay.sock");

		daemon = await startForegroundDaemon({
			configDir: tmpDir,
			socketPath,
			staticDir: tmpDir,
			port: 0,
			tlsEnabled: false,
			smartDefault: false,
		});

		const response = await sendRpcRequest(socketPath, {
			_tag: "RestartWithConfig",
		});

		expect(response).toEqual({ ok: true });
		await daemon.stopped;
		daemon = await startForegroundDaemon({
			configDir: tmpDir,
			socketPath,
			staticDir: tmpDir,
			port: 0,
			smartDefault: false,
		});
		expect((await daemon.getStatus()).tlsEnabled).toBe(false);
		expect((await daemon.getStatus()).keepAwake).toBe(false);
		const persisted = await waitForPersistedConfig(
			tmpDir,
			(config) => config.tls === false,
		);
		expect(persisted.tls).toBe(false);
	});

	it("keeps keep-awake startup config in the runtime-backed ref and persisted config", async () => {
		daemon = await startForegroundDaemon({
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			staticDir: tmpDir,
			port: 0,
			tlsEnabled: false,
			smartDefault: false,
			keepAwake: true,
			keepAwakeCommand: "printf",
			keepAwakeArgs: ["awake"],
		});

		const status = await daemon.getStatus();
		expect(status.keepAwake).toBe(true);

		await daemon.stop();
		daemon = null;

		const persisted = Either.getOrThrowWith(
			loadDaemonConfigResult(tmpDir),
			(error) => error,
		);
		expect(persisted?.keepAwake).toBe(true);
		expect(persisted?.keepAwakeCommand).toBe("printf");
		expect(persisted?.keepAwakeArgs).toEqual(["awake"]);
	});

	it("reads session counts from the daemon store without persisting them", async () => {
		const projectPath = join(tmpDir, "persisted-project");

		await saveDaemonConfig(
			{
				pid: 123,
				port: 0,
				pinHash: null,
				tls: false,
				debug: false,
				keepAwake: false,
				projects: [
					{
						path: projectPath,
						folders: [projectPath],
						slug: "persisted-project",
						title: "Persisted Project",
						addedAt: 456,
					},
				],
				instances: [],
			},
			tmpDir,
		);
		writeEventStore(
			join(tmpDir, "events.db"),
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				for (let i = 0; i < 7; i++)
					yield* sql`INSERT INTO sessions (id, provider, created_at, updated_at, project_id)
					VALUES (${`persisted-${i}`}, 'claude', 1, 1, 'persisted-project')`;
			}),
		);

		daemon = await startForegroundDaemon({
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			staticDir: tmpDir,
			port: 0,
			tlsEnabled: false,
			smartDefault: false,
		});

		const status = await daemon.getStatus();
		expect(status.sessionCount).toBe(7);

		await daemon.stop();
		daemon = null;

		const persisted = Either.getOrThrowWith(
			loadDaemonConfigResult(tmpDir),
			(error) => error,
		);
		expect(persisted).not.toHaveProperty("dismissedPaths");
		expect(persisted?.projects).toContainEqual(
			expect.objectContaining({
				slug: "persisted-project",
			}),
		);
		expect(persisted?.projects[0]).not.toHaveProperty("sessionCount");
	});

	it("keeps a removed project removed across restart and accepts an explicit re-add", async () => {
		const projectPath = join(tmpDir, "project");
		await mkdir(projectPath);
		const canonicalProjectPath = await realpath(projectPath);
		const options = {
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			staticDir: tmpDir,
			port: 0,
			tlsEnabled: false,
			smartDefault: false,
		};
		daemon = await startForegroundDaemon(options);
		const project = await daemon.addProject(projectPath);
		expect(
			(await daemon.getProjects()).map((entry) => entry.folders[0]),
		).toEqual([canonicalProjectPath]);
		await daemon.removeProject(project.slug);
		await daemon.stop();
		expect(
			Either.getOrThrowWith(loadDaemonConfigResult(tmpDir), (error) => error)
				?.projects,
		).toEqual([]);
		daemon = await startForegroundDaemon(options);
		expect(await daemon.getProjects()).toEqual([]);
		const added = await daemon.addProject(projectPath);
		expect(added.folders[0]).toBe(canonicalProjectPath);
		expect(await daemon.getProjects()).toEqual([added]);
		await daemon.stop();
		daemon = null;
		expect(
			Either.getOrThrowWith(loadDaemonConfigResult(tmpDir), (error) => error)
				?.projects,
		).toEqual([
			expect.objectContaining({ path: canonicalProjectPath, slug: added.slug }),
		]);
	});
});
