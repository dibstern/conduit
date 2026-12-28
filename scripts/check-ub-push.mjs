#!/usr/bin/env node
/**
 * pre-push gate for main. First, main's latest finished CI run must be green
 * (see refuseWhileCiIsRed). Then `pnpm check:ub` runs on each pushed commit in
 * a clean worktree of that commit, so this checkout's uncommitted and untracked
 * files (often another session's) cannot change the result. Reads git's
 * pre-push refs on stdin: "<local ref> <local sha> <remote ref> <remote sha>".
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

/**
 * CI runs after a push, so it cannot stop a red commit from landing. This stops
 * the next one instead: failures left on main pile up until nobody can tell a
 * new one from an old one. ALLOW_RED_CI=<bead id> lets the fix through. With no
 * network or no gh the push goes ahead.
 */
function refuseWhileCiIsRed() {
	const listed = spawnSync(
		"gh",
		[
			"run",
			"list",
			"--workflow=ci.yml",
			"--branch=main",
			"--event=push",
			"--status=completed",
			"--limit=20",
			"--json=conclusion,url",
		],
		{ encoding: "utf8", env, timeout: 15_000 },
	);
	if (listed.status !== 0) {
		console.error("ci: could not read main's CI result; pushing without it");
		return;
	}
	// A cancelled or skipped run says nothing about the commit.
	const latest = JSON.parse(listed.stdout).find(
		({ conclusion }) => !["cancelled", "skipped"].includes(conclusion),
	);
	if (!latest || latest.conclusion === "success") return;
	const bead = process.env.ALLOW_RED_CI ?? "";
	if (/^conduit-test-\S+$/.test(bead)) {
		console.error(`ci: main is red (${latest.url}); allowed for ${bead}`);
		return;
	}
	console.error(
		`ci: push to main refused, its latest finished CI run is red:\n  ${latest.url}\n` +
			"Fix that first. Push the fix with ALLOW_RED_CI=<its bead id>.",
	);
	process.exit(1);
}

const pushes = readFileSync(0, "utf8")
	.split("\n")
	.map((line) => line.split(" "))
	.filter(
		([, sha, remoteRef]) =>
			remoteRef === "refs/heads/main" && !/^0+$/.test(sha),
	);
if (pushes.length > 0) refuseWhileCiIsRed();

let failed = false;
for (const [, sha] of pushes) {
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
