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
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const preCommitHook = join(repoRoot, ".beads/hooks/pre-commit");
const hookInstaller = join(repoRoot, "scripts/install-git-hooks.mjs");

function writeExecutable(path: string, content: string) {
	writeFileSync(path, content);
	chmodSync(path, 0o755);
}

/**
 * Creates `bin` with a silent `mise`. The gate loads the developer's real mise
 * toolchain before Lefthook; outside a mise project that resolution took
 * seconds under machine load and is not under test. A link to `true` also
 * avoids the first-exec cost of a new script.
 */
function makeStubBin(bin: string) {
	mkdirSync(bin);
	symlinkSync("/usr/bin/true", join(bin, "mise"));
}

function readLog(path: string) {
	return readFileSync(path, "utf8");
}

/**
 * An environment in which the hook can reach only the stubs in `bin`. A real
 * Lefthook would run `pnpm test`, which runs this file again, so every
 * inherited LEFTHOOK* setting is dropped and LEFTHOOK_BIN pins the stub.
 */
function stubbedHookEnv(
	bin: string,
	extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith("LEFTHOOK")),
	);
	return {
		...inherited,
		...extra,
		LEFTHOOK_BIN: join(bin, "lefthook"),
		PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
	};
}

describe("Beads pre-commit hook", () => {
	it("exits before running Beads when Lefthook fails", () => {
		const sandbox = mkdtempSync(join(tmpdir(), "conduit-pre-commit-"));
		const bin = join(sandbox, "bin");
		const log = join(sandbox, "hook.log");

		try {
			makeStubBin(bin);
			writeFileSync(log, "");
			writeExecutable(
				join(bin, "lefthook"),
				`#!/usr/bin/env sh
echo "lefthook $*" >> "$HOOK_LOG"
exit 42
`,
			);
			writeExecutable(
				join(bin, "bd"),
				`#!/usr/bin/env sh
echo "bd $*" >> "$HOOK_LOG"
exit 0
`,
			);

			const result = spawnSync("sh", [preCommitHook], {
				cwd: repoRoot,
				encoding: "utf8",
				env: stubbedHookEnv(bin, { HOOK_LOG: log }),
			});

			expect(result.status).toBe(42);
			expect(readLog(log)).toBe("lefthook run pre-commit\n");
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("runs Beads after Lefthook succeeds", () => {
		const sandbox = mkdtempSync(join(tmpdir(), "conduit-pre-commit-"));
		const bin = join(sandbox, "bin");
		const log = join(sandbox, "hook.log");

		try {
			makeStubBin(bin);
			writeFileSync(log, "");
			writeExecutable(
				join(bin, "lefthook"),
				`#!/usr/bin/env sh
echo "lefthook $*" >> "$HOOK_LOG"
exit 0
`,
			);
			writeExecutable(
				join(bin, "bd"),
				`#!/usr/bin/env sh
echo "bd $*" >> "$HOOK_LOG"
exit 0
`,
			);

			const result = spawnSync("sh", [preCommitHook], {
				cwd: repoRoot,
				encoding: "utf8",
				env: stubbedHookEnv(bin, { HOOK_LOG: log }),
			});

			expect(result.status).toBe(0);
			expect(readLog(log)).toBe(
				"lefthook run pre-commit\nbd hooks run pre-commit\n",
			);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("skips only Lefthook when LEFTHOOK is disabled", () => {
		const sandbox = mkdtempSync(join(tmpdir(), "conduit-pre-commit-"));
		const bin = join(sandbox, "bin");
		const log = join(sandbox, "hook.log");

		try {
			makeStubBin(bin);
			writeFileSync(log, "");
			writeExecutable(
				join(bin, "lefthook"),
				`#!/usr/bin/env sh
echo "lefthook $*" >> "$HOOK_LOG"
exit 42
`,
			);
			writeExecutable(
				join(bin, "bd"),
				`#!/usr/bin/env sh
echo "bd $*" >> "$HOOK_LOG"
exit 0
`,
			);

			const result = spawnSync("sh", [preCommitHook], {
				cwd: repoRoot,
				encoding: "utf8",
				env: stubbedHookEnv(bin, { HOOK_LOG: log, LEFTHOOK: "0" }),
			});

			expect(result.status).toBe(0);
			expect(readLog(log)).toBe("bd hooks run pre-commit\n");
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("repairs the Lefthook gate after Beads installs a Beads-only hook", () => {
		const sandbox = mkdtempSync(join(tmpdir(), "conduit-hook-install-"));
		const bin = join(sandbox, "bin");
		const log = join(sandbox, "hook.log");

		try {
			makeStubBin(bin);
			mkdirSync(join(sandbox, ".beads/hooks"), { recursive: true });
			writeFileSync(log, "");
			writeExecutable(
				join(bin, "bd"),
				`#!/usr/bin/env sh
cat > .beads/hooks/pre-commit <<'HOOK'
#!/usr/bin/env sh
# --- BEGIN BEADS INTEGRATION v1.0.4 ---
if command -v bd >/dev/null 2>&1; then
  bd hooks run pre-commit "$@"
fi
# --- END BEADS INTEGRATION v1.0.4 ---
HOOK
cat > .beads/hooks/pre-push <<'HOOK'
#!/usr/bin/env sh
# --- BEGIN BEADS INTEGRATION v1.0.4 ---
if command -v bd >/dev/null 2>&1; then
  bd hooks run pre-push "$@"
fi
# --- END BEADS INTEGRATION v1.0.4 ---
HOOK
chmod +x .beads/hooks/pre-commit .beads/hooks/pre-push
`,
			);
			writeExecutable(
				join(bin, "lefthook"),
				`#!/usr/bin/env sh
echo "lefthook $*" >> "$HOOK_LOG"
exit 42
`,
			);

			const install = spawnSync("node", [hookInstaller], {
				cwd: sandbox,
				encoding: "utf8",
				env: stubbedHookEnv(bin),
			});

			expect(install.status).toBe(0);

			const hook = join(sandbox, ".beads/hooks/pre-commit");
			const hookContent = readFileSync(hook, "utf8");
			expect(hookContent.indexOf("BEGIN CONDUIT LEFTHOOK GATE")).toBeLessThan(
				hookContent.indexOf("BEGIN BEADS INTEGRATION"),
			);
			const pushHook = readFileSync(
				join(sandbox, ".beads/hooks/pre-push"),
				"utf8",
			);
			expect(pushHook.indexOf("BEGIN CONDUIT CHECK:UB GATE")).toBeLessThan(
				pushHook.indexOf("BEGIN BEADS INTEGRATION"),
			);

			writeExecutable(
				join(bin, "bd"),
				`#!/usr/bin/env sh
echo "bd $*" >> "$HOOK_LOG"
exit 0
`,
			);

			const result = spawnSync("sh", [hook], {
				cwd: sandbox,
				encoding: "utf8",
				env: stubbedHookEnv(bin, { HOOK_LOG: log }),
			});

			expect(result.status).toBe(42);
			expect(readLog(log)).toBe("lefthook run pre-commit\n");
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});
});

describe("Beads pre-push hook", () => {
	const refs =
		"refs/heads/work 1111111111111111111111111111111111111111 refs/heads/main 2222222222222222222222222222222222222222\n";

	/**
	 * Runs the tracked pre-push hook with stubbed Beads and a stubbed check:ub
	 * driver exiting gateExit, or no driver at all when gateExit is undefined.
	 */
	function push(gateExit?: number) {
		const sandbox = mkdtempSync(join(tmpdir(), "conduit-pre-push-"));
		const bin = join(sandbox, "bin");
		const log = join(sandbox, "hook.log");
		try {
			makeStubBin(bin);
			mkdirSync(join(sandbox, "scripts"));
			// Local main is at the pushed commit, so the local main gate passes.
			writeExecutable(
				join(bin, "git"),
				"#!/bin/sh\necho 1111111111111111111111111111111111111111\n",
			);
			writeFileSync(log, "");
			if (gateExit !== undefined)
				writeFileSync(
					join(sandbox, "scripts/check-ub-push.mjs"),
					`import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(process.env.HOOK_LOG, "check-ub " + readFileSync(0, "utf8"));
process.exit(${gateExit});
`,
				);
			writeExecutable(
				join(bin, "bd"),
				`#!/usr/bin/env sh
echo "bd $*" >> "$HOOK_LOG"
cat >> "$HOOK_LOG"
`,
			);
			const result = spawnSync(
				"sh",
				[join(repoRoot, ".beads/hooks/pre-push")],
				{
					cwd: sandbox,
					encoding: "utf8",
					input: refs,
					env: stubbedHookEnv(bin, { HOOK_LOG: log }),
				},
			);
			return { status: result.status, log: readLog(log) };
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	}

	it("stops before Beads when check:ub fails", () => {
		expect(push(1)).toEqual({ status: 1, log: `check-ub ${refs}` });
	});

	it("skips check:ub in a checkout from before its driver existed", () => {
		expect(push()).toEqual({
			status: 0,
			log: `bd hooks run pre-push\n${refs}`,
		});
	});

	it("hands Beads git's refs after check:ub passes", () => {
		expect(push(0)).toEqual({
			status: 0,
			log: `check-ub ${refs}bd hooks run pre-push\n${refs}`,
		});
	});
});
