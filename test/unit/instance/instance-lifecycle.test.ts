import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result as Either } from "effect";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import {
	type DaemonConfig,
	loadDaemonConfigResult,
	saveDaemonConfig,
} from "../../../src/lib/daemon/config-persistence.js";
import {
	type ForegroundDaemonHandle,
	startForegroundDaemon,
} from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";

describe("instance lifecycle integration", () => {
	let tmpDir: string;
	let daemon: ForegroundDaemonHandle | null = null;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "instance-lifecycle-"));
	});

	afterEach(async () => {
		try {
			await daemon?.stop();
		} catch {
			// ignore
		}
		daemon = null;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("daemon with opencodeUrl creates default instance", async () => {
		daemon = await startForegroundDaemon({
			port: 0,
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			opencodeUrl: "http://localhost:4096",
			smartDefault: false,
		});
		const instances = await daemon.getInstances();
		expect(instances).toHaveLength(2);
		const instance = instances.find(({ id }) => id === "opencode");
		assert.exists(instance, "expected the default instance");
		expect(instance.id).toBe("opencode");
	});

	it("daemon without opencodeUrl keeps only the Claude default (smartDefault=false)", async () => {
		daemon = await startForegroundDaemon({
			port: 0,
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			smartDefault: false,
		});
		expect(await daemon.getInstances()).toEqual([
			expect.objectContaining({ id: "claude", driver: "claude" }),
		]);
	});

	it("persists instances in config via saveDaemonConfig", async () => {
		const config: DaemonConfig = {
			pid: 1,
			port: 2633,
			pinHash: null,
			tls: false,
			debug: false,
			keepAwake: false,
			projects: [
				{
					path: "/src/app",
					folders: ["/src/app"],
					slug: "app",
					addedAt: Date.now(),
				},
			],
			instances: [
				{ id: "personal", name: "Personal", port: 4096, managed: true },
				{ id: "work", name: "Work", port: 4097, managed: true },
			],
		};
		await saveDaemonConfig(config, tmpDir);

		const loaded = Either.getOrThrowWith(
			loadDaemonConfigResult(tmpDir),
			(error) => error,
		);
		expect(loaded).not.toBeNull();
		assert.exists(loaded, "expected the saved daemon configuration");
		expect(loaded.instances).toHaveLength(2);
		const [project] = loaded.projects;
		assert.exists(project, "expected the saved personal project");
		expect(project).not.toHaveProperty("instanceId");
	});

	it("addProject leaves a new project unbound", async () => {
		const projectDir = join(tmpDir, "lifecycle-test");
		mkdirSync(projectDir);
		daemon = await startForegroundDaemon({
			port: 0,
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			opencodeUrl: "http://localhost:4096",
			smartDefault: false,
		});
		const project = await daemon.addProject(projectDir);
		expect(project).not.toHaveProperty("instanceId");
	});
});
