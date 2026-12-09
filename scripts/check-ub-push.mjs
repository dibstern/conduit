#!/usr/bin/env node
/**
 * pre-push gate: `pnpm check:ub` on each commit pushed to main, run in a clean
 * worktree of that commit, so this checkout's uncommitted and untracked files
 * (often another session's) cannot change the result. Reads git's pre-push
 * refs on stdin: "<local ref> <local sha> <remote ref> <remote sha>".
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Git exports these to hooks; left set, they point every git call in the
// temporary worktree back at this checkout.
const env = { ...process.env };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"])
	delete env[name];

const git = (...args) =>
	execFileSync("git", args, {
		encoding: "utf8",
		env,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
const root = git("rev-parse", "--show-toplevel");

let failed = false;
for (const line of readFileSync(0, "utf8").split("\n").filter(Boolean)) {
	const [, sha, remoteRef] = line.split(" ");
	if (remoteRef !== "refs/heads/main" || /^0+$/.test(sha)) continue;
	// check:ub scores what changed since the merge-base with main. Without a
	// change to src or the baseline it has nothing to score or guard.
	const base = git("merge-base", sha, "origin/main");
	const changed = spawnSync(
		"git",
		[
			"diff",
			"--quiet",
			base,
			sha,
			"--",
			"src",
			"scripts/check-ub.baseline.json",
		],
		{ env },
	);
	if (changed.status === 0) continue;

	const dir = mkdtempSync(join(tmpdir(), "check-ub-push-"));
	git("worktree", "add", "--detach", "--quiet", dir, sha);
	try {
		symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
		console.error(
			`check:ub: scoring ${sha.slice(0, 10)} before it lands on main`,
		);
		const result = spawnSync("node", ["scripts/check-ub.mjs"], {
			cwd: dir,
			stdio: ["ignore", "inherit", "inherit"],
			env: {
				...env,
				// mise trusts each checkout's mise.toml by path; this one is new.
				MISE_TRUSTED_CONFIG_PATHS: dir,
				// The symlinked install was made for this checkout's lockfile.
				npm_config_verify_deps_before_run: "false",
				pnpm_config_verify_deps_before_run: "false",
			},
		});
		if (result.status !== 0) failed = true;
	} finally {
		git("worktree", "remove", "--force", dir);
	}
}
if (failed) {
	console.error("check:ub: push to main refused. Fix the failures above.");
	process.exit(1);
}
