#!/usr/bin/env node
// Screenshot baselines are most of a checkout's size, and every worktree holds
// its own copy. On macOS, replace each worktree's baselines that match the main
// checkout's with APFS clones, which share disk blocks until either copy is
// written. Git and the tests still see ordinary files. Runs in the background
// from the SessionStart hook in .claude/settings.json: Claude Code and Conduit
// both run git with hooks off, so nothing fires when they create a worktree.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

if (process.platform !== "darwin") process.exit(0);

const git = (cwd, ...args) =>
	execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
// The main worktree is always listed first.
const [main, ...worktrees] = git(".", "worktree", "list", "--porcelain")
	.split("\n")
	.filter((line) => line.startsWith("worktree "))
	.map((line) => line.slice("worktree ".length));

const blobs = (cwd) =>
	new Map(
		git(cwd, "ls-files", "-s", "-z", "--", "*.png")
			.split("\0")
			.filter(Boolean)
			.map((line) => {
				const tab = line.indexOf("\t");
				return [line.slice(tab + 1), line.slice(0, tab).split(" ")[1]];
			}),
	);
// Git's id for a file's content. A swapped-in clone leaves the worktree's
// index stale, so asking git diff instead would re-read every clone each run.
const blobId = (file) => {
	const data = readFileSync(file);
	return createHash("sha1")
		.update(`blob ${data.length}\0`)
		.update(data)
		.digest("hex");
};
const mainBlobs = blobs(main);

function cloneInto(worktree) {
	const todo = [...blobs(worktree)].flatMap(([path, blob]) => {
		if (mainBlobs.get(path) !== blob) return [];
		const target = join(worktree, path);
		// Stat before reading, so a write after the read changes the stat and
		// the file is left alone.
		const stat = statSync(target, { throwIfNoEntry: false });
		const source = statSync(join(main, path), { throwIfNoEntry: false });
		// A clone keeps its source's mtime, so this file is already shared.
		const shared =
			stat?.mtimeMs === source?.mtimeMs && stat?.size === source?.size;
		if (!stat || !source || shared || blobId(target) !== blob) return [];
		return [{ path, blob, stat }];
	});
	if (todo.length === 0) return 0;

	// Clones go to the worktree's private git folder first, so a killed run
	// leaves nothing in the checkout and each file is swapped in by one rename.
	const staging = mkdtempSync(
		join(git(worktree, "rev-parse", "--absolute-git-dir").trim(), "clones-"),
	);
	let cloned = 0;
	try {
		for (const folder of Map.groupBy(todo, ({ path }) =>
			dirname(path),
		).values()) {
			for (let i = 0; i < folder.length; i += 500) {
				const chunk = folder.slice(i, i + 500);
				execFileSync("cp", [
					"-c",
					...chunk.map(({ path }) => join(main, path)),
					staging,
				]);
				for (const { path, blob, stat } of chunk) {
					const clone = join(staging, basename(path));
					const target = join(worktree, path);
					// The main checkout's file may have changed since it was
					// listed, and the worktree's since it was read. Stat last,
					// so the check sits right before the rename.
					if (blobId(clone) === blob) {
						const now = statSync(target, { throwIfNoEntry: false });
						if (now?.ino === stat.ino && now.ctimeMs === stat.ctimeMs) {
							renameSync(clone, target);
							cloned++;
							continue;
						}
					}
					rmSync(clone);
				}
			}
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return cloned;
}

let cloned = 0;
for (const worktree of worktrees.filter((path) => existsSync(path))) {
	try {
		cloned += cloneInto(worktree);
	} catch (error) {
		console.error(`clone-baselines: skipped ${worktree}: ${error.message}`);
	}
}
console.log(
	`clone-baselines: cloned ${cloned} baselines from the main checkout`,
);
