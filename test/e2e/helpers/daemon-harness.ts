// Starts a real foreground daemon pointed at a real OpenCode
// instance. Unlike E2EHarness, which runs the daemon in-process, this
// provides the full daemon experience: project routing, instance management,
// health polling, and the session list. Browser tests connect to the daemon's
// own HTTP server.
//
// Requires:
//   - OpenCode running at localhost:4096 (or OPENCODE_URL)
//   - OPENCODE_SERVER_PASSWORD set (for auth-aware health checks)
//   - Project built (`pnpm run build`) — daemon serves dist/frontend/

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	type ForegroundDaemonHandle,
	startForegroundDaemon,
} from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";
import { stopPtyHost } from "../../../src/lib/terminal/pty-host-client.js";
import {
	captureExistingChildren,
	stopDaemonAndAssertNoSurvivors,
} from "./daemon-survivors.js";

const OPENCODE_URL = process.env["OPENCODE_URL"] ?? "http://localhost:4096";

export interface DaemonHarness {
	/** The running daemon handle */
	daemon: ForegroundDaemonHandle;
	/** The daemon's HTTP port (OS-assigned) */
	port: number;
	/** Base URL for Playwright navigation (e.g. "http://127.0.0.1:54321") */
	baseUrl: string;
	/** The slug of the added project */
	projectSlug: string;
	/** Full project URL (e.g. "http://127.0.0.1:54321/?p=conduit") */
	projectUrl: string;
	/** Project URL path (e.g. "/?p=conduit") */
	projectPath: string;
	/** Stop daemon and clean up temp directories */
	stop(): Promise<void>;
}

export interface DaemonHarnessOptions {
	/** OpenCode server URL (default: OPENCODE_URL env or http://localhost:4096) */
	opencodeUrl?: string;
	/** Directory to register as a project (default: process.cwd()) */
	projectDir?: string;
	/** Max ms to wait for healthy instance (default: 15_000) */
	healthTimeout?: number;
}

/** Check whether the OpenCode server is reachable (any HTTP response counts). */
export async function isOpenCodeReachable(url?: string): Promise<boolean> {
	try {
		await fetch(`${url ?? OPENCODE_URL}/health`, {
			signal: AbortSignal.timeout(3_000),
		});
		// Any response (200, 401, etc.) means the server is reachable
		return true;
	} catch {
		return false;
	}
}

/** Check whether OPENCODE_SERVER_PASSWORD is available. */
export function hasOpenCodePassword(): boolean {
	return !!process.env["OPENCODE_SERVER_PASSWORD"];
}

/**
 * Create a daemon E2E harness pointed at a real OpenCode instance.
 *
 * Starts a daemon with:
 * - Ephemeral port (port: 0)
 * - Temp directory for config/socket/pid/log
 * - Built frontend from dist/frontend/
 * - One project registered (cwd by default)
 * - Waits for the default instance to become healthy
 *
 * Call `stop()` to tear down the daemon and clean up temp files.
 */
export async function createDaemonHarness(
	opts?: DaemonHarnessOptions,
): Promise<DaemonHarness> {
	const opencodeUrl = opts?.opencodeUrl ?? OPENCODE_URL;
	const projectDir = opts?.projectDir ?? process.cwd();
	const healthTimeout = opts?.healthTimeout ?? 15_000;
	const staticDir = resolve(import.meta.dirname, "../../../dist/frontend");

	// Create temp directory for daemon config, socket, PID file, and logs
	const tmpDir = mkdtempSync(join(tmpdir(), "e2e-daemon-"));
	// The user has already answered the avatar question, so the first-run
	// dialog stays shut over the specs that are not about it.
	writeFileSync(
		join(tmpDir, "daemon.json"),
		JSON.stringify({
			pid: 0,
			port: 0,
			pinHash: null,
			tls: false,
			debug: false,
			keepAwake: false,
			projects: [],
			avatar: { kind: "initial" },
		}),
	);

	const existingChildren = captureExistingChildren();
	const daemon = await startForegroundDaemon({
		port: 0,
		host: "127.0.0.1",
		configDir: tmpDir,
		socketPath: join(tmpDir, "relay.sock"),
		opencodeUrl,
		staticDir,
		logLevel: "error",
	});

	// Register a project so the browser has a route to navigate to
	const project = await daemon.addProject(projectDir);
	const projectSlug = project.slug;

	// Wait for the default instance to become healthy.
	await waitForHealthy(daemon, healthTimeout);

	const port = daemon.port;
	const baseUrl = `http://127.0.0.1:${port}`;
	const projectPath = `/?p=${encodeURIComponent(projectSlug)}`;
	const projectUrl = `${baseUrl}${projectPath}`;

	return {
		daemon,
		port,
		baseUrl,
		projectSlug,
		projectUrl,
		projectPath,
		async stop(): Promise<void> {
			await stopDaemonAndAssertNoSurvivors(async () => {
				try {
					await daemon.stop();
				} finally {
					await stopPtyHost({ configDir: tmpDir, force: true });
				}
			}, existingChildren);
			try {
				rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// best-effort cleanup
			}
		},
	};
}

/** Poll daemon instances until at least one is healthy. */
async function waitForHealthy(
	daemon: ForegroundDaemonHandle,
	timeoutMs: number,
): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const instances = await daemon.getInstances();
		if (instances.some((i: { status: string }) => i.status === "healthy"))
			return;
		await new Promise((r) => setTimeout(r, 250));
	}
	const status = (await daemon.getInstances())[0]?.status ?? "no instance";
	throw new Error(
		`Daemon instance did not become healthy within ${timeoutMs}ms (status: ${status})`,
	);
}
