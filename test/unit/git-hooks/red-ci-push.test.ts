import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Ways this gate can fail:
// 1. A push to main goes through while main's latest finished CI run is red.
// 2. A cancelled or skipped run on top of a red one hides the red.
// 3. A green run on top of an older red one still refuses.
// 4. The push that fixes the red can never land, or lands with no ticket named.
// 5. A branch push, or a push with no network or no gh, is refused.

const driver = fileURLToPath(
	new URL("../../../scripts/check-ub-push.mjs", import.meta.url),
);

type Run = { conclusion: string; url: string };
const run = (conclusion: string): Run => ({
	conclusion,
	url: `https://ci.test/${conclusion}`,
});

describe("a push to main while its CI is red", () => {
	let sandbox: string;
	let sha: string;

	const git = (...args: string[]) =>
		spawnSync("git", args, { cwd: sandbox, encoding: "utf8" }).stdout.trim();

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), "conduit-red-ci-"));
		git("init", "--quiet");
		git(
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@test",
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			"base",
		);
		sha = git("rev-parse", "HEAD");
		// Nothing under src changed, so check:ub itself has nothing to score.
		git("update-ref", "refs/remotes/origin/main", sha);
	});
	afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

	/** Runs the driver with `gh` reporting `runs`, newest first, or failing. */
	function push(
		runs: Run[] | "offline",
		{ ref = "refs/heads/main", allow = "" } = {},
	) {
		const bin = join(sandbox, "bin");
		mkdirSync(bin, { recursive: true });
		const gh = join(bin, "gh");
		writeFileSync(
			gh,
			runs === "offline"
				? "#!/bin/sh\necho 'error connecting to api.github.com' >&2\nexit 1\n"
				: `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(runs)}\nJSON\n`,
		);
		chmodSync(gh, 0o755);
		const result = spawnSync(process.execPath, [driver], {
			cwd: sandbox,
			encoding: "utf8",
			input: `refs/heads/work ${sha} ${ref} ${sha}\n`,
			env: {
				...process.env,
				PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
				ALLOW_RED_CI: allow,
			},
		});
		return { status: result.status, stderr: result.stderr };
	}

	it("is refused, and names the red run", () => {
		const refused = push([run("failure"), run("success")]);
		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain("https://ci.test/failure");
	});

	it.each(["cancelled", "skipped"])("is refused under a %s run", (newer) => {
		expect(push([run(newer), run("failure")]).status).toBe(1);
	});

	it("is allowed once a newer run is green", () => {
		expect(push([run("success"), run("failure")]).status).toBe(0);
	});

	it("is allowed for the fix, but only with its ticket named", () => {
		const red = [run("failure")];
		expect(push(red, { allow: "1" }).status).toBe(1);
		expect(push(red, { allow: "conduit-test-rmjv" }).status).toBe(0);
	});

	it("leaves branch pushes and offline pushes alone", () => {
		expect(push([run("failure")], { ref: "refs/heads/work" }).status).toBe(0);
		const offline = push("offline");
		expect(offline.status).toBe(0);
		expect(offline.stderr).toContain("could not read main's CI");
	});
});
