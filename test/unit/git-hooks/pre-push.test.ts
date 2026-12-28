import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const hooks = fileURLToPath(new URL("../../../.beads/hooks", import.meta.url));

/**
 * Real pushes through the real hook: a bare remote, a checkout on main and a
 * worktree on its own branch. Neither has scripts/check-ub-push.mjs, like a
 * checkout from before that driver existed. `bd` is a stub that logs its stdin.
 */
describe("pre-push hook: only local main reaches the remote's main", () => {
	let sandbox: string;
	let checkout: string;
	let worktree: string;
	let env: NodeJS.ProcessEnv;

	const git = (cwd: string, ...args: string[]) =>
		spawnSync("git", args, { cwd, encoding: "utf8", env });
	const must = (cwd: string, ...args: string[]) => {
		const result = git(cwd, ...args);
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	const commit = (cwd: string, message: string) => {
		must(cwd, "commit", "--quiet", "--allow-empty", "-m", message);
		return must(cwd, "rev-parse", "HEAD");
	};
	const remote = (branch: string) =>
		must(checkout, "ls-remote", "origin", `refs/heads/${branch}`).split(
			"\t",
		)[0];

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), "conduit-pre-push-"));
		checkout = join(sandbox, "checkout");
		worktree = join(sandbox, "worktree");
		const bin = join(sandbox, "bin");
		mkdirSync(bin);
		symlinkSync("/usr/bin/true", join(bin, "mise"));
		writeFileSync(join(bin, "bd"), `#!/bin/sh\ncat >>"${sandbox}/bd.log"\n`);
		chmodSync(join(bin, "bd"), 0o755);
		// A push run from a hook inherits GIT_DIR, which would aim this at conduit.
		const inherited = Object.entries(process.env).filter(
			([key]) => !key.startsWith("GIT_"),
		);
		env = {
			...Object.fromEntries(inherited),
			PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.com",
		};
		must(sandbox, "init", "--quiet", "--bare", "remote.git");
		// Otherwise the remote refuses the delete by itself.
		must(
			join(sandbox, "remote.git"),
			"config",
			"receive.denyDeleteCurrent",
			"ignore",
		);
		must(sandbox, "init", "--quiet", "-b", "main", checkout);
		must(checkout, "remote", "add", "origin", join(sandbox, "remote.git"));
		commit(checkout, "first");
		must(checkout, "push", "--quiet", "origin", "main");
		must(checkout, "config", "core.hooksPath", hooks);
		must(checkout, "worktree", "add", "--quiet", "-b", "work", worktree);
	});
	afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

	it("refuses a worktree commit that is not on local main, even with CHECK_UB=0", () => {
		const before = remote("main");
		commit(worktree, "straight to the remote");
		env["CHECK_UB"] = "0";

		const push = git(worktree, "push", "origin", "HEAD:main");

		expect(push.status).not.toBe(0);
		expect(push.stderr).toContain("git push origin main");
		expect(remote("main")).toBe(before);
	});

	it("refuses to delete the remote's main", () => {
		const before = remote("main");
		expect(git(worktree, "push", "origin", ":main").status).not.toBe(0);
		expect(remote("main")).toBe(before);
	});

	it("pushes local main from a worktree once the work has landed there", () => {
		const landed = commit(worktree, "landed");
		must(checkout, "merge", "--quiet", "--ff-only", "work");

		must(worktree, "push", "origin", "main");

		expect(remote("main")).toBe(landed);
		expect(readFileSync(join(sandbox, "bd.log"), "utf8")).toContain(
			`refs/heads/main ${landed} refs/heads/main`,
		);
	});

	it("leaves other branches alone", () => {
		const sha = commit(worktree, "side work");
		must(worktree, "push", "origin", "work");
		expect(remote("work")).toBe(sha);
	});
});
