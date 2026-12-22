#!/usr/bin/env node

/**
 * Proves Worktree Closure end to end (conduit-test-c1sda.8).
 *
 * One isolated verify-conduit server and browser, the replayed Claude provider.
 * The script makes the empty harness project a git repo, then does everything
 * else through the UI: launch a session in a New worktree, delete that worktree
 * from the shell, send again and see the closure divider with the reply running
 * in the main folder, click New worktree and see the done divider.
 *
 * Usage: pnpm build && pnpm verify:worktree-closure
 * Writes test-results/worktree-closure/: per step a screenshot, an ARIA
 * snapshot and the session's workspace columns; events.json with the session's
 * workspace and New worktree events; summary.md with every check. Exits 1 if
 * any check fails.
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const CLI = ".agents/skills/verify-conduit/scripts/conduit-verify.mjs";
const OUT = "test-results/worktree-closure";
const run = `worktree-closure-${Date.now()}`;

const cli = (...args) => {
	try {
		return JSON.parse(
			execFileSync("node", [CLI, ...args, "--run", run], {
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			}),
		);
	} catch (error) {
		throw new Error(`${args[0]}: ${error.stdout || error.message}`);
	}
};

const until = async (what, probe, timeoutMs = 60_000) => {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const found = probe();
		if (found) return found;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
};

/** git with only the identity it needs, so the user's config and hooks stay out. */
const git = (cwd, ...args) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Conduit Verify",
			GIT_AUTHOR_EMAIL: "verify@conduit.invalid",
			GIT_COMMITTER_NAME: "Conduit Verify",
			GIT_COMMITTER_EMAIL: "verify@conduit.invalid",
		},
	}).trim();

const quote = (value) => `'${value.replaceAll("'", "''")}'`;

const columns = (sessionId) => {
	const [row] = cli(
		"store",
		"sql",
		`SELECT workspace, new_worktree, worktree_markers FROM sessions WHERE id = ${quote(sessionId)}`,
	);
	return Object.fromEntries(
		Object.entries(row).map(([key, value]) => [
			key,
			value === null ? null : JSON.parse(value),
		]),
	);
};

const events = (sessionId) =>
	cli(
		"store",
		"sql",
		`SELECT sequence, type, data, created_at AS createdAt FROM events
		WHERE session_id = ${quote(sessionId)}
		AND (type LIKE 'session.workspace%' OR type LIKE 'session.new_worktree%')
		ORDER BY sequence`,
	).map((event) => ({ ...event, data: JSON.parse(event.data) }));

const divider = (kind) =>
	cli(
		"eval",
		`() => document.querySelector('[data-testid="transcript-divider"][data-${kind}="true"]')?.textContent.replace(/\\s+/g, " ").trim() ?? null`,
	);

const checks = [];
const check = (what, ok, detail) => {
	checks.push({ what, ok: Boolean(ok), detail });
	if (!ok) throw new Error(`${what}: ${JSON.stringify(detail)}`);
};

const capture = (step, sessionId) => {
	cli("screenshot", "--file", join(OUT, `${step}.png`));
	cli("snapshot", "--file", join(OUT, `${step}.aria.yml`));
	if (sessionId)
		writeFileSync(
			join(OUT, `${step}.store.json`),
			`${JSON.stringify(columns(sessionId), null, "\t")}\n`,
		);
};

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

let sessionId;
let failure;
try {
	const { runDir } = cli("up");
	const { projectDir } = JSON.parse(
		readFileSync(join(runDir, "instance.json"), "utf8"),
	);
	// The harness project starts as an empty folder; a git repo with one commit is the least that offers New worktree.
	git(projectDir, "init", "-b", "main");
	git(projectDir, "commit", "--allow-empty", "-m", "Initial commit");
	cli("new-session");
	// The project's git state reaches the draft on its own; the start chip names the branch once it has.
	await until("the draft to see the git folder", () =>
		cli(
			"eval",
			`() => document.querySelector('[data-testid="draft-start-chip"]')?.textContent.includes("main")`,
		),
	);
	cli(
		"pick-model",
		"--harness",
		"claude",
		"--model",
		"opus",
		"--provider",
		"claude",
	);
	cli("click", '[data-testid="draft-start-chip"]');
	cli("click", 'role=menuitem[name="New worktree"]');
	const launched = cli("send", "Start in a worktree");
	sessionId = launched.sessionId;
	check(
		"the launch turn completes",
		launched.turnStatus === "completed",
		launched,
	);
	const worktree = columns(sessionId).workspace?.worktrees?.[projectDir];
	check(
		"the session works in a worktree of the project",
		worktree && existsSync(worktree),
		{ worktree },
	);
	capture("1-launched", sessionId);

	// The user deletes the worktree folder from a shell.
	execFileSync("rm", ["-rf", worktree]);
	const after = cli("send", "After the worktree closed");
	check(
		"the turn after the delete completes with a reply",
		after.turnStatus === "completed" && after.reply,
		after,
	);
	const closed = await until("the closure divider", () => divider("closure"));
	check(
		"the closure divider shows",
		closed.includes("Worktree closed · moved to main folder"),
		closed,
	);
	const moved = events(sessionId);
	const closure = moved.findLast(
		(event) => event.type === "session.workspace_changed",
	);
	check(
		"the store records the closure",
		closure?.data.cause === "missing" && closure.data.path === projectDir,
		closure?.data,
	);
	const started = moved.findLast(
		(event) => event.type === "session.workspace_started",
	);
	check(
		"the reply runs in the main folder",
		started &&
			started.sequence > closure.sequence &&
			started.data.path === projectDir,
		started?.data,
	);
	capture("2-closed", sessionId);

	cli("click", '[data-testid="transcript-divider-new-worktree"]');
	const done = await until("the done divider", () => divider("new-worktree"));
	const final = columns(sessionId);
	const fresh = final.workspace?.worktrees?.[projectDir];
	const branch =
		fresh && existsSync(fresh)
			? git(fresh, "branch", "--show-current")
			: undefined;
	check(
		"the done divider names the new branch",
		branch && done.includes(`Now in new worktree · ${branch}`),
		{ done, branch },
	);
	check(
		"the store records the move to a new folder",
		final.workspace.cause === "new-worktree" &&
			fresh !== worktree &&
			final.new_worktree === null,
		final,
	);
	capture("3-new-worktree", sessionId);
} catch (error) {
	failure = String(error.message ?? error);
	try {
		capture("failed", sessionId);
	} catch {
		// Nothing more to capture when the server never came up.
	}
} finally {
	try {
		if (sessionId)
			writeFileSync(
				join(OUT, "events.json"),
				`${JSON.stringify(events(sessionId), null, "\t")}\n`,
			);
	} catch (error) {
		failure ??= `events: ${error.message}`;
	}
	try {
		cli("down");
	} catch (error) {
		failure ??= `down: ${error.message}`;
	}
}

const summary = [
	`# Worktree Closure (${run})`,
	"",
	`session: ${sessionId ?? "none"}`,
	"",
	...checks.map(({ what, ok }) => `- [${ok ? "x" : " "}] ${what}`),
	...(failure ? ["", `FAILED: ${failure}`] : []),
];
writeFileSync(join(OUT, "summary.md"), `${summary.join("\n")}\n`);
console.log(summary.join("\n"));
process.exit(failure ? 1 : 0);
