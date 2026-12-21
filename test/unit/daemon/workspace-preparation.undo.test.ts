/*
 * How undo can fail, written before the tests. Undo gets only the intent, read
 * back from storage, so it must find out from Git and the disk what exists:
 * - The launch stopped after claiming its folder, before writing its branch:
 *   the empty folder is left behind.
 * - It stopped after writing the branch, before adding the worktree: the
 *   folder and a branch nobody checks out are left behind.
 * - It stopped while Git was checking out: the worktree is registered and
 *   locked "initializing", and its folder is half written. A plain
 *   `worktree remove` refuses it.
 * - It stopped after Git registered the worktree, before Git set its HEAD:
 *   Git lists it with HEAD 0000, detached and locked "initializing", and even
 *   `worktree remove --force --force` refuses it as not a repository. Its
 *   folder holds only Git's `.git` file. `git worktree prune` would also
 *   remove other worktrees' stale entries, which are not this launch's.
 * - It finished: the whole worktree and its branch are left behind.
 * - Undo already ran: deleting the branch again fails, removing the worktree
 *   again fails, so a second undo would report an error. Anything missing
 *   counts as done.
 * - Someone deleted the branch while its worktree stays: the branch's reflog
 *   goes with it, so the checkout must be found from Git's worktree list (the
 *   intent's path on the intent's branch), not from the reflog.
 * - Someone moved the branch after the launch created it: deleting it loses
 *   their commits. Only a branch whose newest reflog entry is the intent's
 *   creation marker is deleted.
 * - Someone else made a branch of the same name: it holds no creation marker,
 *   so neither it nor a folder at the intent's path is touched.
 * - Someone else takes the folder or the branch between reserve and
 *   materialize: materialize fails, and the undo it runs must keep theirs.
 * - Two launches planned the same branch and path, and this one lost the
 *   folder's mkdir while the winner's `worktree add` runs or after it is done:
 *   the intent's path on the intent's branch is the winner's. Only the mkdir's
 *   winner writes the branch, so a branch that exists without this intent's
 *   marker anywhere in its reflog (later commits push it back, not out) makes
 *   the checkout there someone else's, registered or not yet started. Neither
 *   materialize's own undo nor a later undo from storage may remove it. The
 *   winner's still-empty folder may go: Git recreates a missing target.
 * - A crash leaves a claimed folder and no branch, or a branch carrying this
 *   intent's marker: both are still this launch's to undo.
 * - Reserve writes something before materialize: undo after a failed reserve
 *   would be needed. Reserve must only read, and an invalid base fails there.
 */
import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { makeWorktreeLive } from "../../../src/lib/domain/daemon/Layers/worktree-layer.js";
import {
	materialize,
	reserveNewWorktree,
	reserveScratch,
	undo,
} from "../../../src/lib/domain/daemon/Services/workspace-preparation.js";
import type { WorktreeServiceTag } from "../../../src/lib/domain/daemon/Services/worktree-service.js";
import { worktreeFixture } from "./worktree-service-fixture.js";

describe("Workspace Preparation undo for a new worktree", () => {
	const context = worktreeFixture();
	const { git, repositoryState } = context;
	const run = <A, E>(effect: Effect.Effect<A, E, WorktreeServiceTag>) =>
		Effect.runPromise(
			effect.pipe(Effect.provide(makeWorktreeLive(context.configDir))),
		);
	const failureOf = async <A, E>(
		effect: Effect.Effect<A, E, WorktreeServiceTag>,
	) => {
		const result = await run(Effect.result(effect));
		if (Result.isSuccess(result)) throw new Error("Expected a failure");
		return result.failure;
	};
	const reserve = (base?: string) =>
		reserveNewWorktree({
			projectSlug: context.folder.projectSlug,
			sessionId: context.folder.sessionId,
			folders: [context.repository],
			...(base !== undefined && { base }),
		});
	const reserved = async () => {
		const intent = await run(reserve());
		const [checkout] = intent.worktree.checkouts;
		if (!checkout) throw new Error("Expected one planned checkout");
		return {
			intent,
			checkout,
			ref: `refs/heads/${intent.worktree.branchName}`,
		};
	};
	const writeBranch = (
		{ worktree }: Awaited<ReturnType<typeof reserved>>["intent"],
		head: string,
	) =>
		git(
			"update-ref",
			"--create-reflog",
			"-m",
			worktree.creationMarker,
			`refs/heads/${worktree.branchName}`,
			head,
			"",
		);
	/** Undoes an intent read back from storage, twice; both runs must succeed. */
	const undoTwice = async (
		intent: Awaited<ReturnType<typeof reserved>>["intent"],
	) => {
		const stored: typeof intent = JSON.parse(JSON.stringify(intent));
		await run(undo(stored));
		await run(undo(stored));
	};
	const branchExists = (ref: string) =>
		git("for-each-ref", "--format=%(refname)", ref) === ref;
	/** Claims and branches like materialize, then SIGKILLs `worktree add` once something it runs prints "gate held". */
	const killWorktreeAddWhenHeld = async (
		{ intent, checkout }: Awaited<ReturnType<typeof reserved>>,
		hooksPath: string,
	) => {
		mkdirSync(checkout.path, { recursive: true });
		writeBranch(intent, checkout.head);
		const child = spawn(
			context.actualGit,
			[
				"-c",
				`core.hooksPath=${hooksPath}`,
				"worktree",
				"add",
				"--",
				checkout.path,
				intent.worktree.branchName,
			],
			{
				cwd: context.repository,
				detached: true,
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		const exited = new Promise((resolve) => child.once("exit", resolve));
		await new Promise<void>((resolve, reject) => {
			let stderr = "";
			child.stderr?.on("data", (chunk) => {
				stderr += chunk;
				if (stderr.includes("gate held")) resolve();
			});
			child.once("exit", () =>
				reject(new Error(`Git finished before the gate: ${stderr}`)),
			);
		});
		expect(git("worktree", "list", "--porcelain")).toContain(
			`worktree ${checkout.path}\n`,
		);
		expect(existsSync(join(checkout.path, ".git"))).toBe(true);
		if (child.pid === undefined) throw new Error("Git did not start");
		process.kill(-child.pid, "SIGKILL");
		await exited;
	};

	it("reserve reads only, and an invalid base fails there", async () => {
		const before = repositoryState();
		const { intent, checkout, ref } = await reserved();
		expect(repositoryState()).toEqual(before);
		expect(readdirSync(context.configDir)).toEqual([]);
		expect(existsSync(checkout.path)).toBe(false);
		expect(
			git("log", "-g", "--ignore-missing", "--format=%gs", ref, "--"),
		).toBe("");
		expect(intent.worktree.creationMarker).toMatch(
			/^conduit: created session worktree /,
		);
		expect(intent.directory).toBe(
			intent.worktree.worktrees[context.repository],
		);

		expect((await failureOf(reserve("missing-base"))).reason).toBe(
			"invalid-branch",
		);
		expect(repositoryState()).toEqual(before);
		expect(readdirSync(context.configDir)).toEqual([]);
	});

	it.each([
		{
			state: "folder claimed with no branch",
			reach: async ({ checkout }: Awaited<ReturnType<typeof reserved>>) => {
				mkdirSync(checkout.path, { recursive: true });
			},
		},
		{
			state: "branch with no worktree",
			reach: async ({
				intent,
				checkout,
			}: Awaited<ReturnType<typeof reserved>>) => {
				mkdirSync(checkout.path, { recursive: true });
				writeBranch(intent, checkout.head);
			},
		},
		{
			state: "worktree registered mid-checkout",
			reach: async (prepared: Awaited<ReturnType<typeof reserved>>) => {
				// The smudge filter holds Git inside its checkout, as Conduit runs it.
				await killWorktreeAddWhenHeld(prepared, "/dev/null");
				expect(git("worktree", "list", "--porcelain")).toContain(
					`worktree ${prepared.checkout.path}\nHEAD ${prepared.checkout.head}\nbranch ${prepared.ref}\nlocked initializing\n`,
				);
			},
		},
		{
			state: "worktree registered before Git set its HEAD",
			reach: async (prepared: Awaited<ReturnType<typeof reserved>>) => {
				// Conduit's Git runs no hooks; this one holds Git just before its first ref write, HEAD.
				const hooks = join(context.fixture, "hooks");
				mkdirSync(hooks);
				writeFileSync(
					join(hooks, "reference-transaction"),
					"#!/bin/sh\necho gate held >&2\nexec sleep 600\n",
					{ mode: 0o755 },
				);
				await killWorktreeAddWhenHeld(prepared, hooks);
				expect(git("worktree", "list", "--porcelain")).toContain(
					`worktree ${prepared.checkout.path}\nHEAD ${"0".repeat(40)}\ndetached\nlocked initializing\n`,
				);
				expect(readdirSync(prepared.checkout.path)).toEqual([".git"]);
			},
		},
		{
			state: "full worktree",
			reach: async ({ intent }: Awaited<ReturnType<typeof reserved>>) => {
				await run(materialize(intent));
			},
		},
		{
			state: "worktree whose branch is gone",
			reach: async ({ intent, ref }: Awaited<ReturnType<typeof reserved>>) => {
				await run(materialize(intent));
				git("update-ref", "-d", ref);
			},
		},
		{
			state: "already undone",
			reach: async ({ intent }: Awaited<ReturnType<typeof reserved>>) => {
				await run(materialize(intent));
				await run(undo(intent));
			},
		},
	])("undoes $state twice, leaving nothing it created", async ({
		state,
		reach,
	}) => {
		// Another worktree's stale entry, which `git worktree prune` would remove.
		const elsewhere = join(context.fixture, "elsewhere");
		git("worktree", "add", "-q", "--detach", elsewhere);
		rmSync(elsewhere, { recursive: true });
		if (state === "worktree registered mid-checkout") {
			writeFileSync(
				join(context.repository, ".gitattributes"),
				"* filter=gate\n",
			);
			git("add", ".gitattributes");
			git("commit", "-qm", "Gate checkouts");
			git(
				"config",
				"filter.gate.smudge",
				"sh -c 'echo gate held >&2; exec sleep 600'",
			);
		}
		const before = repositoryState();
		const prepared = await reserved();
		await reach(prepared);

		await undoTwice(prepared.intent);

		expect(repositoryState()).toEqual(before);
		expect(existsSync(prepared.checkout.path)).toBe(false);
		expect(branchExists(prepared.ref)).toBe(false);
	});

	it("keeps a branch moved after creation, and removes its worktree", async () => {
		const { intent, checkout, ref } = await reserved();
		await run(materialize(intent));
		git("-C", checkout.path, "commit", "-q", "--allow-empty", "-m", "Moved");
		const moved = git("rev-parse", ref);

		await undoTwice(intent);

		expect(git("rev-parse", ref)).toBe(moved);
		expect(git("worktree", "list", "--porcelain")).not.toContain(checkout.path);
		expect(existsSync(checkout.path)).toBe(false);
	});

	it("keeps another creator's branch and folder at the intent's names", async () => {
		const { intent, checkout, ref } = await reserved();
		git("branch", intent.worktree.branchName);
		const head = git("rev-parse", ref);
		mkdirSync(checkout.path, { recursive: true });
		writeFileSync(join(checkout.path, "keep.txt"), "keep\n");

		await undoTwice(intent);

		expect(git("rev-parse", ref)).toBe(head);
		expect(existsSync(join(checkout.path, "keep.txt"))).toBe(true);
	});

	it("keeps the worktree of a launch that won the same branch and path", async () => {
		// One gated file holds the winner inside `worktree add` until the test releases it.
		const held = join(context.fixture, "held");
		const release = join(context.fixture, "release");
		execFileSync("mkfifo", [held, release]);
		writeFileSync(
			join(context.repository, ".gitattributes"),
			"gated.txt filter=gate\n",
		);
		writeFileSync(join(context.repository, "gated.txt"), "gated\n");
		git("add", ".gitattributes", "gated.txt");
		git("commit", "-qm", "Gate one file");
		git(
			"config",
			"filter.gate.smudge",
			`sh -c 'echo held > "${held}"; cat "${release}" > /dev/null; exec cat'`,
		);
		const winner = await reserved();
		const loser = await reserved();
		expect(loser.ref).toBe(winner.ref);
		expect(loser.checkout.path).toBe(winner.checkout.path);

		const winning = run(materialize(winner.intent));
		await readFile(held);
		expect(git("worktree", "list", "--porcelain")).toContain(
			`worktree ${winner.checkout.path}\nHEAD ${winner.checkout.head}\nbranch ${winner.ref}\nlocked initializing`,
		);
		expect(await failureOf(materialize(loser.intent))).toMatchObject({
			reason: "target-exists",
		});
		await writeFile(release, "go\n");
		await winning;
		await undoTwice(loser.intent);

		const worktrees = git("worktree", "list", "--porcelain");
		expect(worktrees).toContain(
			`worktree ${winner.checkout.path}\nHEAD ${winner.checkout.head}\nbranch ${winner.ref}`,
		);
		expect(worktrees).not.toContain("locked");
		expect(readFileSync(join(winner.checkout.path, "gated.txt"), "utf8")).toBe(
			"gated\n",
		);
		expect(git("rev-parse", winner.ref)).toBe(winner.checkout.head);
	});

	it.each([
		{
			taken: "folder",
			take: ({ checkout }: Awaited<ReturnType<typeof reserved>>) => {
				mkdirSync(checkout.path, { recursive: true });
				writeFileSync(join(checkout.path, "keep.txt"), "keep\n");
			},
			reason: "target-exists",
		},
		{
			taken: "branch",
			take: ({ intent }: Awaited<ReturnType<typeof reserved>>) => {
				git("branch", intent.worktree.branchName);
			},
			reason: "branch-exists",
		},
	])("fails when another creator takes the $taken first, and keeps it", async ({
		taken,
		take,
		reason,
	}) => {
		const prepared = await reserved();
		const { intent, checkout, ref } = prepared;
		take(prepared);
		const before = repositoryState();

		expect(await failureOf(materialize(intent))).toMatchObject({ reason });

		expect(repositoryState()).toEqual(before);
		expect(existsSync(join(checkout.path, "keep.txt"))).toBe(
			taken === "folder",
		);
		expect(existsSync(checkout.path)).toBe(taken === "folder");
		expect(branchExists(ref)).toBe(taken === "branch");
	});
});

/*
 * A scratch folder is the session's alone, but undo reads only the intent, so
 * it cannot tell the folder it made from one already there:
 * - Its mkdir found a folder already there: undo must keep it and what is inside.
 * - The launch ended before mkdir, or undo already ran: missing is done.
 * - Mkdir ran and nothing ran in it: the empty folder is removed.
 */
describe("Workspace Preparation undo for a scratch folder", () => {
	const context = worktreeFixture();
	const run = <A, E>(effect: Effect.Effect<A, E, WorktreeServiceTag>) =>
		Effect.runPromise(
			effect.pipe(Effect.provide(makeWorktreeLive(context.configDir))),
		);
	const scratch = () =>
		run(reserveScratch(context.configDir, context.folder.sessionId));

	it("removes the empty folder it made, and a second undo is done", async () => {
		const intent = await scratch();
		await run(materialize(intent));
		expect(existsSync(intent.directory)).toBe(true);

		await run(undo(intent));
		await run(undo(intent));

		expect(existsSync(intent.directory)).toBe(false);
	});

	it("keeps a folder that was already there, and everything in it", async () => {
		const intent = await scratch();
		mkdirSync(intent.directory);
		writeFileSync(join(intent.directory, "keep.txt"), "keep\n");

		expect(await run(Effect.flip(materialize(intent)))).toBeDefined();
		await run(undo(intent));

		expect(readdirSync(intent.directory)).toEqual(["keep.txt"]);
	});
});
