import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { dieWithWorker } from "../../helpers/die-with-worker.js";

/** Get a random available port. */
async function getEphemeralPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			if (addr && typeof addr === "object") {
				const port = addr.port;
				srv.close(() => resolve(port));
			} else {
				srv.close(() => reject(new Error("Failed to get ephemeral port")));
			}
		});
		srv.on("error", reject);
	});
}

/** Wait for OpenCode to become healthy. */
async function waitForHealth(port: number, timeoutMs = 30_000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			// /global/health is the API probe; /health is the web UI, which
			// answers 200 for any path and so is ready before the API is.
			// A request sent while OpenCode starts can hang until undici's
			// 300 s header timeout, so each try gets its own deadline.
			const res = await fetch(`http://localhost:${port}/global/health`, {
				signal: AbortSignal.timeout(2_000),
			});
			if (res.ok) return;
		} catch {
			// Not ready yet
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(
		`OpenCode did not become healthy on port ${port} within ${timeoutMs}ms`,
	);
}

/**
 * OpenCode installs its plugin package from npm into every config folder that
 * lacks it, inside the server process. On a busy machine that froze the server
 * for minutes. A folder that already lists the package is left alone.
 */
function markPluginInstalled(configHome: string): void {
	const dir = path.join(configHome, "opencode");
	const dependencies = { "@opencode-ai/plugin": "*" };
	mkdirSync(path.join(dir, "node_modules"), { recursive: true });
	writeFileSync(
		path.join(dir, "package.json"),
		JSON.stringify({ dependencies }),
	);
	writeFileSync(
		path.join(dir, "package-lock.json"),
		JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies } } }),
	);
}

export interface SpawnedOpenCode {
	port: number;
	url: string;
	process: ChildProcess;
	tmpDir: string;
	/** Kill the process and clean up the temp directory. */
	stop(): void;
}

/**
 * Spawn an ephemeral OpenCode instance on a random port with an isolated
 * database directory. Call stop() to kill it and clean up.
 */
export async function spawnOpenCode(opts?: {
	timeoutMs?: number;
	env?: Record<string, string>;
}): Promise<SpawnedOpenCode> {
	const port = await getEphemeralPort();
	const tmpDir = mkdtempSync(path.join(tmpdir(), "opencode-e2e-"));
	const configHome = path.join(tmpDir, "config");
	markPluginInstalled(configHome);

	const proc = spawn("opencode", ["serve", "--port", String(port)], {
		env: {
			...process.env,
			XDG_DATA_HOME: tmpDir,
			// Isolate config so the ephemeral instance doesn't read the
			// user's ~/.config/opencode/ (which may set auth, providers, etc.)
			XDG_CONFIG_HOME: configHome,
			// This checkout's own .opencode folder would get the install too.
			OPENCODE_DISABLE_PROJECT_CONFIG: "1",
			// Disable auth — ephemeral instances are localhost-only and
			// short-lived. If the parent process has OPENCODE_SERVER_PASSWORD
			// set, the child would inherit it and reject unauthenticated
			// health checks from the spawner.
			OPENCODE_SERVER_PASSWORD: "",
			...opts?.env,
		},
		stdio: "pipe",
		detached: false,
	});

	dieWithWorker(proc);

	// Propagate spawn errors
	const spawnError = new Promise<never>((_, reject) => {
		proc.once("error", reject);
	});

	try {
		await Promise.race([
			waitForHealth(port, opts?.timeoutMs ?? 30_000),
			spawnError,
		]);
	} catch (err) {
		proc.kill("SIGTERM");
		rmSync(tmpDir, { recursive: true, force: true });
		throw err;
	}

	return {
		port,
		url: `http://localhost:${port}`,
		process: proc,
		tmpDir,
		stop() {
			proc.kill("SIGTERM");
			// Give it a moment to exit gracefully, then force
			setTimeout(() => {
				try {
					proc.kill("SIGKILL");
				} catch {}
			}, 3000);
			try {
				rmSync(tmpDir, { recursive: true, force: true });
			} catch {}
		},
	};
}
