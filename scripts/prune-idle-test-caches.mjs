#!/usr/bin/env node
// Vitest's module caches never shrink, so a worktree whose session has gone
// quiet keeps gigabytes of them. Remove the test caches of every worktree of
// this repo that nothing has written to for three days. Runs in the background
// from the SessionStart hook in .claude/settings.json.
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { join, sep } from "node:path";

const CACHES = [
	"node_modules/.vite-ub",
	"node_modules/.vitest-cache",
	"node_modules/.vite-guards",
	"node_modules/.cache/conduit-page-browser",
];
const IDLE_MS = 3 * 86_400_000;

// Idle when nothing anywhere in the cache changed: vitest rewrites results.json
// in place three folders down. A file that vanishes mid-walk counts as recent.
function idle(dir, since) {
	return [".", ...readdirSync(dir, { recursive: true })].every(
		(name) =>
			(lstatSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ??
				Number.POSITIVE_INFINITY) < since,
	);
}

const realModules = (dir) => {
	try {
		return realpathSync(join(dir, "node_modules"));
	} catch {
		return undefined;
	}
};

// Vitest creates its cache folder once per run, so removing it mid-run fails
// that run. Throws when the check cannot run, which skips the prune.
function vitestFolders() {
	const pgrep = spawnSync("pgrep", ["-f", "vitest"], { encoding: "utf8" });
	if (pgrep.status === 1) return [];
	if (pgrep.status !== 0) throw new Error("pgrep failed");
	const pids = pgrep.stdout.split("\n").filter(Boolean);
	if (process.platform === "linux")
		return pids.flatMap((pid) => {
			try {
				return [readlinkSync(`/proc/${pid}/cwd`)];
			} catch {
				return [];
			}
		});
	// lsof exits 1 when a listed process has already exited; its output stands.
	const lsof = spawnSync(
		"lsof",
		["-a", "-p", pids.join(","), "-d", "cwd", "-Fn"],
		{ encoding: "utf8" },
	);
	if (lsof.error || lsof.status > 1) throw new Error("lsof failed");
	return lsof.stdout
		.split("\n")
		.filter((line) => line.startsWith("n"))
		.map((line) => line.slice(1));
}

const worktrees = execFileSync("git", ["worktree", "list", "--porcelain"], {
	encoding: "utf8",
})
	.split("\n")
	.filter((line) => line.startsWith("worktree "))
	.map((line) => line.slice("worktree ".length))
	.filter((path) => existsSync(path))
	.map((path) => realpathSync(path));
const since = Date.now() - IDLE_MS;
let busy;
for (const worktree of worktrees) {
	const idleCaches = CACHES.map((cache) => join(worktree, cache)).filter(
		(dir) => existsSync(dir) && idle(dir, since),
	);
	if (idleCaches.length === 0) continue;
	busy ??= vitestFolders();
	// A worktree can symlink node_modules to another checkout's, so a run in
	// either one uses the same caches.
	const modules = realModules(worktree);
	if (
		busy.some(
			(cwd) =>
				cwd === worktree ||
				cwd.startsWith(worktree + sep) ||
				realModules(cwd) === modules,
		)
	)
		continue;
	for (const dir of idleCaches) {
		rmSync(dir, { recursive: true, force: true });
		console.log(`removed ${dir}`);
	}
}
