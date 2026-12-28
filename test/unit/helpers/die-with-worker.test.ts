// A server a test starts must not outlive the worker that started it.
//
// Ways this could fail:
// 1. The worker is killed outright (SIGKILL, a timeout, an interrupted run), so
//    no teardown runs and the server is left behind.
// 2. The worker exits right after asking a server that ignores SIGTERM to stop,
//    so its later SIGKILL never fires.
// 3. The watcher itself keeps the worker alive, or outlives the server and
//    later kills whatever process reused the number.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const helper = fileURLToPath(
	new URL("../../helpers/die-with-worker.ts", import.meta.url),
);
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("dieWithWorker", () => {
	let worker: ChildProcess | undefined;
	let started: number[] = [];

	afterEach(() => {
		worker?.kill("SIGKILL");
		for (const pid of started.filter(alive)) process.kill(pid, "SIGKILL");
		started = [];
	});

	/** A worker that starts a server deaf to SIGTERM, then runs `then`. */
	const startWorker = async (then: string) => {
		worker = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import { spawn } from "node:child_process";
				import { once } from "node:events";
				import { dieWithWorker } from ${JSON.stringify(helper)};
				const server = spawn(process.execPath, ["-e",
					"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')"],
					{ stdio: ["ignore", "pipe", "ignore"] });
				const watcher = dieWithWorker(server);
				await once(server.stdout, "data");
				console.log(JSON.stringify([server.pid, watcher.pid]));
				${then}`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		if (!worker.stdout) throw new Error("Missing worker output");
		const [line] = (await once(worker.stdout, "data")) as [Buffer];
		started = JSON.parse(line.toString()) as number[];
		return worker;
	};
	const allGone = () =>
		// test-waits-allow polling: these processes are not this one's children.
		vi.waitFor(() => expect(started.filter(alive)).toEqual([]), {
			timeout: 5_000,
			interval: 20,
		});

	it("kills the server when the worker is killed", async () => {
		const killed = await startWorker("setInterval(() => {}, 1000);");
		expect(started.every(alive)).toBe(true);
		killed.kill("SIGKILL");
		await allGone();
	});

	it("kills a server that ignored SIGTERM when the worker exits", async () => {
		await startWorker('server.kill("SIGTERM"); process.exit(0);');
		await allGone();
	});

	it("ends the watcher with the server and lets the worker exit", async () => {
		const exiting = await startWorker('server.kill("SIGKILL");');
		if (exiting.exitCode === null) await once(exiting, "exit");
		expect(exiting.exitCode).toBe(0);
		await allGone();
	});
});
