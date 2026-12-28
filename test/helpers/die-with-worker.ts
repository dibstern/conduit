import { type ChildProcess, spawn } from "node:child_process";

/**
 * Kill `child` when this process ends, even when it is killed and runs no
 * teardown. Call it right after the spawn. Returns the watcher process, or
 * nothing when the child never started.
 *
 * The watcher reads a pipe that only this process writes to. The system closes
 * that pipe however this process ends, and then the watcher kills the child.
 */
export function dieWithWorker(child: ChildProcess): ChildProcess | undefined {
	if (!child.pid) return undefined;
	const watcher = spawn("sh", ["-c", `read -r _; kill -9 ${child.pid}`], {
		stdio: ["pipe", "ignore", "ignore"],
		// Its own process group, so Ctrl-C on the test run doesn't end it first.
		detached: true,
	});
	watcher.unref();
	// The number may be reused once the child is gone.
	child.once("exit", () => watcher.kill("SIGKILL"));
	return watcher;
}
