#!/usr/bin/env node
// Screenshot baselines are most of a checkout's size, and every worktree holds
// its own copy. On macOS, replace this worktree's baselines that match the main
// checkout's with APFS clones, which share disk blocks until either copy is
// written. Git and the tests still see ordinary files. Runs from post-checkout
// for new worktrees, and from conduit.json's setupScript because Conduit runs
// git with hooks off.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

if (process.platform !== "darwin") process.exit(0);

const git = (cwd, ...args) =>
	execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
const here = git(".", "rev-parse", "--show-toplevel").trim();
// The main worktree is always listed first.
const main = git(".", "worktree", "list", "--porcelain")
	.split("\n")[0]
	.slice("worktree ".length);
if (main === here) process.exit(0);

// Path to blob id for PNGs whose file still matches the index.
const cleanBlobs = (cwd) => {
	const dirty = new Set(
		git(cwd, "diff", "--name-only", "-z", "--", "*.png").split("\0"),
	);
	return new Map(
		git(cwd, "ls-files", "-s", "-z", "--", "*.png")
			.split("\0")
			.filter(Boolean)
			.map((line) => {
				const tab = line.indexOf("\t");
				return [line.slice(tab + 1), line.slice(0, tab).split(" ")[1]];
			})
			.filter(([path]) => !dirty.has(path)),
	);
};
const mainBlobs = cleanBlobs(main);
const byFolder = Map.groupBy(
	[...cleanBlobs(here)]
		.filter(([path, blob]) => mainBlobs.get(path) === blob)
		.map(([path]) => path),
	dirname,
);

// Clones go to the worktree's private git folder first, so a killed run leaves
// nothing in the checkout and every file is swapped in by one atomic rename.
const staging = join(
	git(".", "rev-parse", "--absolute-git-dir").trim(),
	"clone-baselines",
);
let cloned = 0;
for (const [folder, paths] of byFolder) {
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging);
	try {
		for (let i = 0; i < paths.length; i += 500) {
			const chunk = paths.slice(i, i + 500);
			execFileSync("cp", [
				"-c",
				...chunk.map((path) => join(main, path)),
				staging,
			]);
			for (const path of chunk)
				renameSync(join(staging, basename(path)), join(here, path));
			cloned += chunk.length;
		}
	} catch (error) {
		console.error(`clone-baselines: skipped ${folder}: ${error.message}`);
	}
}
rmSync(staging, { recursive: true, force: true });
console.log(
	`clone-baselines: ${cloned} baselines now share the main checkout's disk blocks`,
);
