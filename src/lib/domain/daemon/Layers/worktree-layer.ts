import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
	access,
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	rm,
	rmdir,
	writeFile,
} from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	type Cause,
	Effect,
	Fiber,
	Layer,
	Option,
	Queue,
	Result,
	Semaphore,
	Stream,
} from "effect";
import { SCRATCH_FOLDER } from "../../../contracts/scratch-project.js";
import type {
	BranchPlan,
	PlannedCheckout,
	SessionWorktreeOwnership,
	WorktreeIntent,
} from "../../../contracts/session-workspace.js";
import {
	type WorkspaceMissing,
	WorktreeBranchRenameError,
	type WorktreeCleanup,
	WorktreeCreationError,
	WorktreeRecoveryError,
} from "../../../contracts/worktree.js";
import * as Failure from "../../../effect/failure-classification.js";
import { Subprocess, type SubprocessError } from "../Services/subprocess.js";
import {
	type CreatedWorktrees,
	type LaunchStepReport,
	type WorktreeFolder,
	type WorktreeService,
	WorktreeServiceTag,
	type WorktreeSetupResult,
	type WorktreeSetupUpdate,
} from "../Services/worktree-service.js";

const hasCode = (cause: unknown, code: string) =>
	typeof cause === "object" &&
	cause !== null &&
	"code" in cause &&
	cause.code === code;

/** Resolve symlink ancestors even when the requested child has not been created. */
const realPathWithMissingChildren = (path: string): string => {
	let ancestor = resolve(path);
	const children: string[] = [];
	for (;;) {
		try {
			return join(realpathSync(ancestor), ...children.reverse());
		} catch (cause) {
			if (!hasCode(cause, "ENOENT") && !hasCode(cause, "ENOTDIR")) throw cause;
			const parent = dirname(ancestor);
			if (parent === ancestor) throw cause;
			children.push(basename(ancestor));
			ancestor = parent;
		}
	}
};

export const worktreesRoot = (configDir: string) =>
	realPathWithMissingChildren(join(configDir, "worktrees"));

/** Session folders Conduit owns: worktrees and No-project folders. Neither can join a project. */
export const isConduitWorktreePath = (configDir: string, candidate: string) => {
	const roots = ["worktrees", SCRATCH_FOLDER].flatMap((name) => [
		resolve(configDir, name),
		realPathWithMissingChildren(join(configDir, name)),
	]);
	const paths = [resolve(candidate), realPathWithMissingChildren(candidate)];
	return roots.some((root) =>
		paths.some((path) => {
			const child = relative(root, path);
			return (
				child === "" ||
				(!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`))
			);
		}),
	);
};

const branchConflicts = (branches: ReadonlySet<string>, candidate: string) =>
	[...branches].some(
		(branch) =>
			branch === candidate ||
			branch.startsWith(`${candidate}/`) ||
			candidate.startsWith(`${branch}/`),
	);

const generatedBranchName = (label: string, branches: ReadonlySet<string>) => {
	const baseName = `${branches.has("conduit") ? "conduit-session-" : "conduit/session-"}${label}`;
	let name = baseName;
	for (let suffix = 2; branchConflicts(branches, name); suffix++)
		name = `${baseName}-${suffix}`;
	return name;
};

type Git = (
	folder: string,
	args: readonly string[],
	input?: string,
	onStderr?: (chunk: Buffer) => void,
) => Effect.Effect<string, WorktreeCreationError>;

// Git redraws progress in place after a bare CR; a terminal shows only the last frame.
const redrawnProgress = /[^\r\n]*\r(?!\n)/g;

const gitFailure =
	(folder: string, args: readonly string[], timeoutMs: number) =>
	(cause: SubprocessError) =>
		new WorktreeCreationError({
			path: folder,
			reason: "git-failed",
			message:
				cause.code === "ENOENT"
					? "Git executable was not found. Install Git to create a worktree."
					: cause.reason === "timeout"
						? `Git ${args[0]} timed out after ${Math.round(timeoutMs / 1_000)}s`
						: `Git ${args[0]} failed: ${(cause.stderr.replace(redrawnProgress, "").trim() || cause.message).slice(0, 2_000)}`,
		});

const gitExitFailure = (
	folder: string,
	args: readonly string[],
	result: { readonly stderr: string; readonly exitCode: number },
) =>
	new WorktreeCreationError({
		path: folder,
		reason: "git-failed",
		message: `Git ${args[0]} failed: ${(result.stderr.replace(redrawnProgress, "").trim() || `Command exited with code ${result.exitCode}`).slice(0, 2_000)}`,
	});

/**
 * `branch`'s commit on its upstream (its configured remote, else origin), fetched
 * into the remote-tracking ref alone so no local branch moves.
 */
const fetchUpstream = (git: Git, source: string, branch: string) =>
	Effect.gen(function* () {
		const [remote, remoteRef] = (yield* git(source, [
			"for-each-ref",
			"--format=%(upstream:remotename)%09%(upstream:remoteref)",
			`refs/heads/${branch}`,
		])).split("\t");
		const name = remote || "origin";
		const ref = remoteRef || `refs/heads/${branch}`;
		const tracking = `refs/remotes/${name}/${ref.replace(/^refs\/heads\//, "")}`;
		yield* git(source, [
			"fetch",
			"--quiet",
			"--no-tags",
			"--no-write-fetch-head",
			// An empty refmap stops remote.<name>.fetch from also updating, say, local branches.
			"--refmap=",
			"--",
			name,
			`+${ref}:${tracking}`,
		]);
		return yield* git(source, [
			"rev-parse",
			"--verify",
			`${tracking}^{commit}`,
		]);
	});

/**
 * With `fromOrigin`, starts each checkout from its base branch's fetched upstream
 * commit. A failed fetch keeps the local commit and warns; the launch goes on.
 */
const startFromOrigin = (
	git: Git,
	checkouts: readonly PlannedCheckout[],
	fromOrigin: boolean,
	report: LaunchStepReport,
) =>
	Effect.gen(function* () {
		if (!fromOrigin) return checkouts;
		// The base names the fetch on the rail ("Fetching main…").
		yield* report("fetch", {
			status: "running",
			...(checkouts[0] && { detail: checkouts[0].base }),
		});
		const failures: string[] = [];
		const started = yield* Effect.forEach(checkouts, (checkout) =>
			fetchUpstream(git, checkout.folder, checkout.base).pipe(
				Effect.map((head) => ({ ...checkout, head })),
				Effect.catch((error) =>
					Effect.sync(() => {
						failures.push(error.message);
						return checkout;
					}),
				),
			),
		);
		yield* report(
			"fetch",
			failures.length === 0
				? { status: "done" }
				: { status: "warning", detail: `Started from local: ${failures[0]}` },
		);
		return started;
	});

/** Calls `onPercent` with each percent of Git's "Updating files" progress, across chunk boundaries. */
const checkoutPercents = (onPercent: (percent: number) => void) => {
	const decoder = new StringDecoder("utf8");
	let pending = "";
	return (chunk: Buffer) => {
		const lines = (pending + decoder.write(chunk)).split(/[\r\n]/);
		pending = lines.pop() ?? "";
		for (const line of lines) {
			const match = /Updating files:\s+(\d+)%/.exec(line);
			if (match) onPercent(Number(match[1]));
		}
	};
};

/**
 * Checks out each repository's worktree in turn. The percent is the mean across
 * checkouts, reported once per 5% step: Git prints every percent, and each
 * report re-sends the session row to every client.
 */
const checkOut = (
	git: Git,
	checkouts: readonly SessionWorktreeOwnership[],
	report: LaunchStepReport,
) =>
	Effect.gen(function* () {
		yield* report("checkout", { status: "running" });
		const percents = yield* Queue.unbounded<number, Cause.Done>();
		const reporting = yield* Stream.fromQueue(percents).pipe(
			Stream.changes,
			Stream.runForEach((percent) =>
				report("checkout", { status: "running", percent }),
			),
			Effect.forkChild,
		);
		yield* Effect.forEach(
			checkouts,
			(checkout, index) =>
				git(
					checkout.folder,
					["worktree", "add", "--", checkout.path, checkout.branchName],
					undefined,
					checkoutPercents((percent) =>
						Queue.offerUnsafe(
							percents,
							Math.floor((index * 100 + percent) / (checkouts.length * 5)) * 5,
						),
					),
				),
			{ discard: true },
		).pipe(
			// Every percent lands before the step's outcome does.
			Effect.ensuring(
				Queue.end(percents).pipe(Effect.andThen(Fiber.join(reporting))),
			),
		);
		yield* report("checkout", { status: "done" });
	});

/** Initializes the submodules of each checkout that declares any. A failure warns; the launch goes on. */
const updateSubmodules = (
	git: Git,
	checkouts: readonly SessionWorktreeOwnership[],
	report: LaunchStepReport,
) =>
	Effect.gen(function* () {
		const declared = yield* Effect.filter(checkouts, (checkout) =>
			Effect.promise(() =>
				access(join(checkout.path, ".gitmodules")).then(
					() => true,
					() => false,
				),
			),
		);
		if (declared.length === 0)
			return yield* report("submodules", { status: "skipped", detail: "none" });
		yield* report("submodules", { status: "running" });
		const failures: string[] = [];
		yield* Effect.forEach(
			declared,
			(checkout) =>
				git(checkout.path, ["submodule", "update", "--init"]).pipe(
					Effect.catch((error) =>
						Effect.sync(() => failures.push(error.message)),
					),
				),
			{ discard: true },
		);
		yield* report(
			"submodules",
			failures.length === 0
				? { status: "done" }
				: { status: "warning", detail: failures[0] },
		);
	});

const filesystem = <A>(path: string, operation: () => Promise<A>) =>
	Effect.tryPromise({
		try: operation,
		catch: (cause) =>
			new WorktreeCreationError({
				path,
				reason: "git-failed",
				message: `Could not prepare worktree path ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
			}),
	});

/** The branch's reflog, newest first; empty once the branch is gone. */
const branchReflog = (git: Git, folder: string, branchName: string) =>
	git(folder, [
		"log",
		"-g",
		"--ignore-missing",
		"--format=%H%x09%gs",
		`refs/heads/${branchName}`,
		"--",
	]).pipe(
		Effect.map((log) =>
			log
				.split("\n")
				.filter(Boolean)
				.map((entry) => ({
					commit: entry.slice(0, entry.indexOf("\t")),
					message: entry.slice(entry.indexOf("\t") + 1),
				})),
		),
	);

/** Removes a checkout's Git registration, if it has one, then its directory. */
const discardCheckout = (git: Git, folder: string, path: string) =>
	Effect.gen(function* () {
		const listed = yield* git(folder, [
			"worktree",
			"list",
			"--porcelain",
			"-z",
		]);
		if (listed.split("\0").includes(`worktree ${path}`))
			yield* git(folder, [
				"worktree",
				"remove",
				"--force",
				"--force",
				"--",
				path,
			]);
		yield* filesystem(path, () => rm(path, { recursive: true, force: true }));
	});

/** Runs `remove` on each item, newest first and past failures, and reports every failure as one. */
const removeEach = <A>(
	items: readonly A[],
	remove: (item: A) => Effect.Effect<void, WorktreeCreationError>,
) =>
	Effect.validate([...items].reverse(), remove).pipe(
		Effect.mapError(
			(errors) =>
				new WorktreeCreationError({
					path: errors[0].path,
					reason: errors[0].reason,
					message: errors.map((error) => error.message).join("; "),
				}),
		),
		Effect.asVoid,
		Effect.uninterruptible,
	);

/** The checkout's planned branch; absent, as every launch plans it, the intent's branch to create. */
const checkoutBranch = (
	intent: WorktreeIntent,
	checkout: PlannedCheckout,
): BranchPlan =>
	checkout.branch ?? {
		kind: "create",
		name: intent.branchName,
		creationMarker: intent.creationMarker,
	};

/** Creates a planned branch at the checkout's head, its creation marker its first reflog entry. */
const createBranch = (
	git: Git,
	checkout: PlannedCheckout,
	branch: BranchPlan & { readonly kind: "create" },
) =>
	// An empty expected old ref creates only when absent. Its reflog marker
	// proves ownership if Git writes the ref before failure or timeout.
	git(checkout.folder, [
		"update-ref",
		"--create-reflog",
		"-m",
		branch.creationMarker,
		`refs/heads/${branch.name}`,
		checkout.head,
		"",
	]).pipe(
		Effect.catch((failure) =>
			Effect.gen(function* () {
				const [latest] = yield* branchReflog(git, checkout.folder, branch.name);
				if (latest?.message === branch.creationMarker) return yield* failure;
				const branches = yield* git(checkout.folder, [
					"for-each-ref",
					"--format=%(refname:lstrip=2)",
					"refs/heads",
				]);
				return yield* branchConflicts(
					new Set(branches.split("\n")),
					branch.name,
				)
					? new WorktreeCreationError({
							path: checkout.folder,
							reason: "branch-exists",
							message: `Worktree branch already exists: ${branch.name}`,
						})
					: failure;
			}),
		),
	);

/** Claims the checkout's directory, then creates its branch if the intent plans one. */
const claimCheckout = (
	git: Git,
	intent: WorktreeIntent,
	checkout: PlannedCheckout,
) =>
	Effect.gen(function* () {
		const branch = checkoutBranch(intent, checkout);
		yield* filesystem(dirname(checkout.path), () =>
			mkdir(dirname(checkout.path), { recursive: true }),
		);
		// mkdir is the cross-instance ownership claim; Git accepts an existing empty directory.
		yield* Effect.tryPromise({
			try: () => mkdir(checkout.path),
			catch: (cause) =>
				new WorktreeCreationError({
					path: checkout.path,
					reason: hasCode(cause, "EEXIST") ? "target-exists" : "git-failed",
					message: hasCode(cause, "EEXIST")
						? `Worktree target already exists: ${checkout.path}`
						: `Could not create worktree directory: ${String(cause)}`,
				}),
		});
		if (branch.kind === "create") yield* createBranch(git, checkout, branch);
	});

/**
 * Removes the registration of a worktree Git was stopped from adding before it
 * set HEAD, which `worktree remove` refuses as no repository: the admin entries
 * whose gitdir names the folder's `.git` file, and that file while it links
 * back to one of them. `worktree prune` would also remove other worktrees'
 * stale entries.
 */
const unregisterUnstarted = (git: Git, folder: string, path: string) =>
	git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).pipe(
		Effect.flatMap((commonDir) =>
			filesystem(path, async () => {
				const admin = join(await realpath(commonDir), "worktrees");
				const gitFile = join(path, ".git");
				// Under worktree.useRelativePaths, each link is relative to the folder holding it.
				const link = (from: string, file: string) =>
					readFile(join(from, file), "utf8").then(
						(text) => resolve(from, text.replace(/^gitdir: /, "").trim()),
						() => undefined,
					);
				const entries: string[] = [];
				for (const id of await readdir(admin))
					if ((await link(join(admin, id), "gitdir")) === gitFile)
						entries.push(join(admin, id));
				// Missing after an interrupted undo; linking elsewhere, another checkout's.
				const linked = await link(path, ".git");
				if (linked !== undefined && entries.includes(linked)) await rm(gitFile);
				for (const entry of entries) {
					// Git lists an entry while its gitdir lasts, so it goes last and a retry finds the rest.
					for (const name of await readdir(entry))
						if (name !== "gitdir")
							await rm(join(entry, name), { recursive: true, force: true });
					await rm(entry, { recursive: true, force: true });
				}
			}),
		),
	);

/**
 * Git's worktree fields at a checkout's path if the path is this launch's, and
 * the branch's newest reflog entry. Only the launch that won the path's mkdir
 * writes a created branch, so while it exists without its creation marker the
 * path is a concurrent creator's, and nothing Git lists there is this launch's.
 * Commits since push the marker back; they cannot remove it. A reused branch
 * proves nothing, so its path is taken as this launch's.
 */
const claimedRegistration = (
	git: Git,
	branch: BranchPlan,
	checkout: PlannedCheckout,
) =>
	Effect.gen(function* () {
		// Listed first: a creator's registration seen here already had its branch when the ref is read.
		const listed = yield* git(checkout.folder, [
			"worktree",
			"list",
			"--porcelain",
			"-z",
		]);
		const ref = `refs/heads/${branch.name}`;
		const reflog = yield* branchReflog(git, checkout.folder, branch.name);
		const refs = yield* git(checkout.folder, [
			"for-each-ref",
			"--format=%(refname)",
			ref,
		]);
		const claimed =
			branch.kind === "reuse" ||
			!refs.split("\n").includes(ref) ||
			reflog.some(({ message }) => message === branch.creationMarker);
		return {
			fields: claimed
				? (listed
						.split("\0\0")
						.map((worktree) => worktree.split("\0"))
						.find((worktree) =>
							worktree.includes(`worktree ${checkout.path}`),
						) ?? [])
				: [],
			latest: reflog[0],
		};
	});

/**
 * Removes what exists of one planned checkout. On a path this launch claimed,
 * a worktree Git lists there on the intent's branch is this launch's, even once
 * the branch is gone. So is one listed there with no HEAD, if the path is
 * Conduit's: Git was stopped before checking anything out. Otherwise only its
 * empty directory may go; Git recreates a missing target for its creator.
 */
const undoCheckout = (
	git: Git,
	configDir: string,
	intent: WorktreeIntent,
	checkout: PlannedCheckout,
) =>
	Effect.gen(function* () {
		const branch = checkoutBranch(intent, checkout);
		const { fields, latest } = yield* claimedRegistration(
			git,
			branch,
			checkout,
		);
		if (fields.includes(`branch refs/heads/${branch.name}`))
			yield* discardCheckout(git, checkout.folder, checkout.path);
		else {
			if (
				fields.some((field) => /^HEAD 0+$/.test(field)) &&
				fields.includes("detached") &&
				isConduitWorktreePath(configDir, checkout.path)
			)
				yield* unregisterUnstarted(git, checkout.folder, checkout.path);
			yield* filesystem(checkout.path, () =>
				rmdir(checkout.path).catch((cause: unknown) => {
					// Missing is done; anything inside is someone else's.
					if (
						!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].some((code) =>
							hasCode(cause, code),
						)
					)
						throw cause;
				}),
			);
		}
		// Only a created branch is this launch's, and one moved since has newer entries.
		if (branch.kind === "create" && latest?.message === branch.creationMarker)
			yield* git(checkout.folder, [
				"update-ref",
				"-d",
				`refs/heads/${branch.name}`,
				latest.commit,
			]);
	});

const undoIntent = (git: Git, configDir: string, intent: WorktreeIntent) =>
	removeEach(intent.checkouts, (checkout) =>
		undoCheckout(git, configDir, intent, checkout),
	);

/** A held note: one held before c1sda.1 has no intent. */
type HeldWorktrees = Omit<CreatedWorktrees, "intent"> &
	Partial<Pick<CreatedWorktrees, "intent">>;

/** A held note's undo. One without an intent cannot prove its branches, so they stay. */
const undoHeld = (git: Git, configDir: string, created: HeldWorktrees) =>
	created.intent
		? undoIntent(git, configDir, created.intent)
		: removeEach(created.ownership, (owned) =>
				discardCheckout(git, owned.folder, owned.path),
			);

/** Initialized submodules beneath a checkout, nested ones included, relative to it. */
const initializedSubmodules = (git: Git, path: string) =>
	git(path, [
		"submodule",
		"foreach",
		"--quiet",
		"--recursive",
		'printf "%s\\0" "$displaypath"',
	]).pipe(Effect.map((listed) => listed.split("\0").filter(Boolean)));

/** The first ignored file outside dependency trees that this cleanup would delete. */
const ignoredFile = (
	git: Git,
	path: string,
	keepWhen: WorktreeCleanup["keepWhen"],
) =>
	keepWhen === "any-local-files"
		? git(path, [
				"ls-files",
				"--others",
				"--ignored",
				"--exclude-standard",
				"--directory",
				"-z",
			]).pipe(
				Effect.map((ignored) =>
					ignored
						.split("\0")
						.find(
							(entry) => entry !== "" && !/(^|\/)node_modules\/$/.test(entry),
						),
				),
			)
		: Effect.succeed(undefined);

/** A submodule repository under a worktree's git dir, labelled like its path. */
type ModuleRepository = { readonly name: string; readonly gitDir: string };

/**
 * Whether removal would delete a repository the submodule checks do not cover. The
 * checkout and each initialized submodule link to theirs with a .git file; a .git
 * directory anywhere is a repository of its own.
 */
const containsNestedRepository = async (
	root: string,
	submodules: readonly string[],
) => {
	const checkouts = new Set([
		root,
		...submodules.map((submodule) => join(root, submodule)),
	]);
	const directories = [root];
	for (
		let directory = directories.pop();
		directory !== undefined;
		directory = directories.pop()
	)
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			if (entry.name === ".git") {
				if (entry.isDirectory() || !checkouts.has(directory)) return true;
			}
			// Do not traverse symlinks or dependency trees.
			else if (entry.isDirectory() && entry.name !== "node_modules")
				directories.push(join(directory, entry.name));
		}
	return false;
};

/** Every repository under a worktree's modules dir, nested ones included. */
const findModuleRepositories = async (modules: string) => {
	const repositories: ModuleRepository[] = [];
	const directories = [modules];
	for (
		let directory = directories.pop();
		directory !== undefined;
		directory = directories.pop()
	) {
		const entries = await readdir(directory, { withFileTypes: true }).catch(
			(cause: unknown) => {
				if (hasCode(cause, "ENOENT")) return [];
				throw cause;
			},
		);
		// Submodule names may hold slashes, so a repository can sit several levels down.
		if (entries.some((entry) => entry.name === "HEAD" && entry.isFile())) {
			repositories.push({
				name: relative(modules, directory).split("/modules/").join("/"),
				gitDir: directory,
			});
			directories.push(join(directory, "modules"));
		} else
			for (const entry of entries)
				if (entry.isDirectory()) directories.push(join(directory, entry.name));
	}
	return repositories;
};

/** Whether the index tells Git to ignore changes to some file (assume-unchanged or skip-worktree). */
const hidesChanges = (git: Git, path: string) =>
	git(path, ["ls-files", "-v", "-z"]).pipe(
		Effect.map((index) =>
			index.split("\0").some((entry) => /^[Sa-z] /.test(entry)),
		),
	);

/** Untracked files inside submodules are local files too, so only tracked-changes cleanup ignores them. */
const statusArgs = (keepWhen: WorktreeCleanup["keepWhen"]) =>
	keepWhen === "tracked-changes"
		? ["--untracked-files=no", "--ignore-submodules=untracked"]
		: ["--untracked-files=all", "--ignore-submodules=none"];

/**
 * Why removing a linked worktree would lose work in one of its submodules. Forced
 * removal deletes every repository under the worktree's git dir, including ones
 * no longer checked out, so history is checked per repository.
 */
const submoduleKeepReason = (
	git: Git,
	path: string,
	submodules: readonly string[],
	repositories: readonly ModuleRepository[],
	keepWhen: WorktreeCleanup["keepWhen"],
) =>
	Effect.gen(function* () {
		for (const submodule of submodules) {
			const directory = join(path, submodule);
			if (yield* hidesChanges(git, directory))
				return `Submodule ${submodule} has files Git is told to ignore changes in`;
			if (
				yield* git(directory, [
					"status",
					"--porcelain",
					...statusArgs(keepWhen),
				])
			)
				return `Submodule ${submodule} has uncommitted changes`;
			const file = yield* ignoredFile(git, directory, keepWhen);
			if (file !== undefined)
				return `Submodule ${submodule} has ignored files (${file})`;
		}
		for (const repository of repositories)
			if (
				// Local branches, stashes, detached and reflog-only commits; with no remote, every commit.
				// The work tree override lets Git open a repository whose checkout is gone.
				yield* git(repository.gitDir, [
					"--work-tree=.",
					"rev-list",
					"-n",
					"1",
					"--all",
					"--reflog",
					"--not",
					"--remotes",
				])
			)
				return `Submodule ${repository.name} has commits not on a remote`;
		return undefined;
	});

/** Why `remove` keeps a checkout. Run right before removal: forcing past submodules skips Git's own recheck. */
const removalKeepReason = (
	git: Git,
	path: string,
	submodules: readonly string[],
	repositories: readonly ModuleRepository[],
	nestedRepository: Effect.Effect<boolean, WorktreeCreationError>,
) =>
	Effect.gen(function* () {
		if (repositories.length > 0) {
			if (yield* hidesChanges(git, path))
				return "Worktree kept because it has files Git is told to ignore changes in.";
			if (yield* nestedRepository)
				return "Worktree kept because it contains a nested Git repository.";
			const submodule = yield* submoduleKeepReason(
				git,
				path,
				submodules,
				repositories,
				"uncommitted-changes",
			);
			if (submodule) return `Worktree kept: ${submodule}.`;
		}
		if (
			yield* git(path, [
				"status",
				"--porcelain",
				...statusArgs("uncommitted-changes"),
			])
		)
			return "Worktree kept because it has uncommitted changes.";
		return undefined;
	});

/** Forces only past Git's refusal of submodule repositories, which callers must check first. */
const removeWorktree = (
	git: Git,
	folder: string,
	path: string,
	force: boolean,
) =>
	git(folder, [
		// Pin untracked protection even if the repository disables it in Git config.
		"-c",
		"status.showUntrackedFiles=normal",
		"worktree",
		"remove",
		...(force ? ["--force"] : []),
		"--",
		path,
	]);

/** An attempt's checkout path: the first is unnumbered, later ones add -2, -3 like branch names. */
export const ownedWorktreePath = (
	configDir: string,
	folder: WorktreeFolder,
	attempt = 1,
) => {
	const key = (value: string) =>
		encodeURIComponent(value).replaceAll(".", "%2E");
	const label =
		basename(folder.path).replace(/[^a-zA-Z0-9_-]/g, "-") || "folder";
	const hash = createHash("sha256")
		.update(resolve(folder.path))
		.digest("hex")
		.slice(0, 12);
	return join(
		worktreesRoot(configDir),
		key(folder.projectSlug),
		key(folder.sessionId),
		`${label}-${hash}${attempt > 1 ? `-${attempt}` : ""}`,
	);
};

/** Whether `path` is the folder's checkout path from any attempt. */
const isOwnedWorktreePath = (
	configDir: string,
	folder: WorktreeFolder,
	path: string,
) => {
	const first = ownedWorktreePath(configDir, folder);
	return (
		path === first ||
		(path.startsWith(first) &&
			/^-(?:[2-9]|[1-9]\d+)$/.test(path.slice(first.length)))
	);
};

export const makeWorktreeLive = (
	configDir: string,
	options: {
		readonly gitExecutable?: string;
		readonly gitTimeoutMs?: number;
		/** `worktree add` and `submodule update` write a whole tree, which takes far longer in a large repo. */
		readonly checkoutTimeoutMs?: number;
		readonly setupTimeoutMs?: number;
	} = {},
) =>
	Layer.effect(
		WorktreeServiceTag,
		Effect.gen(function* () {
			const subprocess = yield* Subprocess;
			const checkoutUse = Semaphore.makeUnsafe(1);
			const runSetup: WorktreeService["runSetup"] = (cwd, script, env) =>
				Stream.callback<WorktreeSetupUpdate>((emit) =>
					Effect.gen(function* () {
						const timeoutMs = options.setupTimeoutMs ?? 10 * 60_000;
						const limit = 64 * 1024;
						let capturedBytes = 0;
						let truncated = false;
						const decoder = new StringDecoder("utf8");
						const output = (text: string) => {
							if (text)
								Queue.offerUnsafe(emit, { _tag: "output", output: text });
						};
						const collect = (chunk: Buffer) => {
							if (truncated) return;
							const remaining = limit - capturedBytes;
							const accepted = chunk.subarray(0, remaining);
							capturedBytes += accepted.length;
							output(decoder.write(accepted));
							if (chunk.length > remaining) {
								truncated = true;
								output("\n[Setup output truncated after 64 KiB]\n");
							}
						};
						// Pipe EOF owns cleanup after abrupt daemon death. Only the watchdog
						// retains stdin; exec preserves the setup process group for cancellation.
						const result = yield* Effect.result(
							subprocess.run(
								"/bin/sh",
								[
									"-c",
									`exec 2>&1
exec 3<&0
(
  while IFS= read -r setup_line; do :; done
  kill -KILL 0
) <&3 3<&- >/dev/null 2>&1 &
exec 3<&- </dev/null
if [ -n "$1" ] && command -v "$1" >/dev/null 2>&1; then exec "$1" -lc "$2"; else exec /bin/sh -c "$2"; fi`,
									"conduit-setup",
									env["SHELL"]?.trim() ?? "",
									script,
								],
								{
									cwd,
									env,
									timeoutMs,
									onStdout: collect,
									captureOutput: false,
									keepStdinOpen: true,
									killProcessGroup: true,
									killSignal: "SIGKILL",
								},
							),
						);
						if (!truncated) output(decoder.end());
						const finished: WorktreeSetupResult = Result.isSuccess(result)
							? {
									_tag: "finished",
									status:
										result.success.exitCode === 0 ? "succeeded" : "failed",
									exitCode: result.success.exitCode,
								}
							: result.failure.reason === "timeout"
								? {
										_tag: "finished",
										status: "timed_out",
										message: `Setup script timed out after ${timeoutMs}ms.`,
									}
								: {
										_tag: "finished",
										status: "failed",
										message:
											result.failure.reason === "signal"
												? `Setup script terminated by ${result.failure.signal ?? "an unknown signal"}.`
												: `Could not start setup script: ${result.failure.cause instanceof Error ? result.failure.cause.message : result.failure.message}`,
									};
						Queue.offerUnsafe(emit, finished);
						Queue.endUnsafe(emit);
					}),
				);
			const git: Git = (folder, args, input, onStderr) => {
				const timeoutMs = ["worktree add", "submodule update"].includes(
					args.slice(0, 2).join(" "),
				)
					? (options.checkoutTimeoutMs ?? 10 * 60_000)
					: (options.gitTimeoutMs ?? 30_000);
				const env: NodeJS.ProcessEnv = { ...process.env };
				for (const name of Object.keys(env))
					if (name.startsWith("GIT_")) delete env[name];
				env["GIT_TERMINAL_PROMPT"] = "0";
				env["GIT_OPTIONAL_LOCKS"] = "0";
				env["LC_ALL"] = "C";
				// Without a delay, even a short checkout writes its percent for the launch to read.
				env["GIT_PROGRESS_DELAY"] = "0";
				return subprocess
					.run(
						options.gitExecutable ?? "git",
						["-c", "core.hooksPath=/dev/null", ...args],
						{
							cwd: folder,
							env,
							timeoutMs,
							maxBuffer: 1_048_576,
							...(input !== undefined && { input }),
							onStderr,
						},
					)
					.pipe(
						Effect.mapError(gitFailure(folder, args, timeoutMs)),
						Effect.flatMap((result) =>
							result.exitCode === 0
								? Effect.succeed(result.stdout.trim())
								: Effect.fail(gitExitFailure(folder, args, result)),
						),
					);
			};
			const recoveryError = (
				error: WorktreeCreationError | WorktreeRecoveryError,
			) =>
				error instanceof WorktreeRecoveryError
					? error
					: new WorktreeRecoveryError({
							path: error.path,
							reason: "git-failed",
							message: error.message,
						});
			const pathStat = (path: string) =>
				filesystem(path, async () => {
					try {
						return await lstat(path);
					} catch (cause) {
						if (hasCode(cause, "ENOENT") || hasCode(cause, "ENOTDIR"))
							return undefined;
						throw cause;
					}
				});
			// Git refuses removal while the worktree's git dir holds any of these.
			const moduleRepositories = (path: string) =>
				Effect.gen(function* () {
					const modules = join(
						yield* git(path, ["rev-parse", "--absolute-git-dir"]),
						"modules",
					);
					return yield* filesystem(modules, () =>
						findModuleRepositories(modules),
					);
				});
			const renameBranch: WorktreeService["renameBranch"] = (
				ownership,
				newName,
			) =>
				Effect.gen(function* () {
					const checkouts = [
						...new Map(ownership.map((owned) => [owned.path, owned])).values(),
					];
					const failure = (
						owned: SessionWorktreeOwnership,
						reason: WorktreeBranchRenameError["reason"],
						message: string,
					) =>
						new WorktreeBranchRenameError({
							folder: owned.folder,
							reason,
							message,
						});
					const runGit = (
						owned: SessionWorktreeOwnership,
						args: readonly string[],
					) =>
						git(owned.path, args).pipe(
							Effect.mapError((error) =>
								failure(owned, "git-failed", error.message),
							),
						);
					for (const owned of checkouts) {
						const folder = yield* Effect.try({
							try: () => ({
								path: owned.folder,
								projectSlug: decodeURIComponent(
									basename(dirname(dirname(owned.path))),
								),
								sessionId: decodeURIComponent(basename(dirname(owned.path))),
							}),
							catch: (cause) =>
								failure(
									owned,
									"not-owned",
									`Invalid owned worktree path: ${String(cause)}`,
								),
						});
						const checkout = yield* readOwned(folder, owned).pipe(
							Effect.mapError((error) =>
								failure(
									owned,
									error.reason === "not-owned" ? "not-owned" : "git-failed",
									error.message,
								),
							),
						);
						if (checkout.missing)
							return yield* failure(
								owned,
								"worktree-missing",
								`Worktree missing: ${owned.path}`,
							);
						const validated = yield* runGit(owned, [
							"check-ref-format",
							"--branch",
							newName,
						]).pipe(
							Effect.mapError((error) =>
								/not a valid branch name|usage: git check-ref-format/.test(
									error.message,
								)
									? failure(
											owned,
											"invalid-name",
											`Invalid branch name: ${newName}`,
										)
									: error,
							),
						);
						// Git expands @{-1}; a user-supplied branch name must be literal.
						if (validated !== newName)
							return yield* failure(
								owned,
								"invalid-name",
								`Invalid branch name: ${newName}`,
							);
						const branches = new Set(
							(yield* runGit(owned, [
								"for-each-ref",
								"--format=%(refname)",
								"refs/heads",
							]))
								.split("\n")
								.map((ref) => ref.replace(/^refs\/heads\//, "")),
						);
						branches.delete(owned.branchName);
						if (
							newName !== owned.branchName &&
							branchConflicts(branches, newName)
						)
							return yield* failure(
								owned,
								"already-exists",
								`Branch already exists or conflicts with an existing branch: ${newName}`,
							);
						const head = yield* runGit(owned, [
							"symbolic-ref",
							"--quiet",
							"HEAD",
						]).pipe(
							Effect.catch((error) =>
								/Git symbolic-ref failed:/.test(error.message)
									? failure(
											owned,
											"head-mismatch",
											`HEAD is not on the owned branch ${owned.branchName}`,
										)
									: Effect.fail(error),
							),
						);
						if (head !== `refs/heads/${owned.branchName}`)
							return yield* failure(
								owned,
								"head-mismatch",
								`HEAD is not on the owned branch ${owned.branchName}`,
							);
					}
					const attempted: SessionWorktreeOwnership[] = [];
					return yield* Effect.gen(function* () {
						for (const owned of checkouts) {
							if (owned.branchName === newName) continue;
							attempted.push(owned);
							yield* runGit(owned, ["branch", "-m", owned.branchName, newName]);
						}
					}).pipe(
						Effect.catchCause((cause) =>
							Effect.gen(function* () {
								const errors: string[] = [];
								for (const owned of attempted.reverse()) {
									const rollback = yield* Effect.result(
										Effect.gen(function* () {
											// A timed-out Git command may have completed its rename.
											const head = yield* runGit(owned, [
												"symbolic-ref",
												"--quiet",
												"HEAD",
											]);
											// Git moves the ref before updating worktree HEADs. A HEAD.lock
											// failure can leave HEAD on the old, now absent branch.
											const refs = new Set(
												(yield* runGit(owned, [
													"for-each-ref",
													"--format=%(refname)",
													`refs/heads/${owned.branchName}`,
													`refs/heads/${newName}`,
												])).split("\n"),
											);
											const oldExists = refs.has(
												`refs/heads/${owned.branchName}`,
											);
											const newExists = refs.has(`refs/heads/${newName}`);
											if (
												head === `refs/heads/${owned.branchName}` &&
												oldExists &&
												!newExists
											)
												return;
											if (
												oldExists ||
												!newExists ||
												(head !== `refs/heads/${newName}` &&
													head !== `refs/heads/${owned.branchName}`)
											)
												return yield* failure(
													owned,
													"head-mismatch",
													"Branch refs or HEAD changed during branch rename rollback",
												);
											yield* runGit(owned, [
												"branch",
												"-m",
												newName,
												owned.branchName,
											]);
										}),
									);
									if (Result.isFailure(rollback))
										errors.push(`${owned.folder}: ${rollback.failure.message}`);
								}
								if (errors.length > 0) {
									const original = Failure.firstFailure(cause);
									return yield* new WorktreeBranchRenameError({
										folder:
											original._tag === "Some"
												? original.value.folder
												: (attempted[0]?.folder ?? ""),
										reason: "git-failed",
										message: `${original._tag === "Some" ? original.value.message : Failure.renderCause(cause)}. Branch rollback failed: ${errors.join("; ")}`,
									});
								}
								return yield* Effect.failCause(cause);
							}).pipe(Effect.uninterruptible),
						),
					);
				});
			const readRecovery = (
				folder: WorktreeFolder,
				directory?: string,
				workspaceFolders: readonly string[] = [folder.path],
				recordedBranch?: string,
			) =>
				Effect.gen(function* () {
					const source = yield* filesystem(folder.path, async () =>
						realPathWithMissingChildren(folder.path),
					);
					// A project's subfolder may disappear from main while still existing
					// on the session branch. Read its refs through the nearest ancestor.
					let ancestor = source;
					while (!(yield* pathStat(ancestor))?.isDirectory()) {
						const parent = dirname(ancestor);
						if (parent === ancestor)
							return yield* new WorktreeRecoveryError({
								path: source,
								reason: "git-failed",
								message:
									"Could not locate the main repository for this worktree.",
							});
						ancestor = parent;
					}
					const root = yield* git(ancestor, ["rev-parse", "--show-toplevel"]);
					const subfolder = relative(root, source);
					const owned = yield* Effect.try({
						try: () => ownedWorktreePath(configDir, folder),
						catch: (cause) =>
							new WorktreeRecoveryError({
								path: directory ?? folder.path,
								reason: "not-owned",
								message: `Could not resolve the owned worktree path: ${String(cause)}`,
							}),
					});
					const mapped = resolve(directory ?? join(owned, subfolder));
					const path = resolve(
						mapped,
						...subfolder
							.split(sep)
							.filter(Boolean)
							.map(() => ".."),
					);
					// Forks share the parent's mapping. Validate that recorded owner's path
					// rather than inventing a checkout under the fork's id.
					const isOwned = yield* Effect.try({
						try: () =>
							workspaceFolders.some((ownerFolder) =>
								isOwnedWorktreePath(
									configDir,
									{
										...folder,
										path: ownerFolder,
										sessionId: decodeURIComponent(basename(dirname(path))),
									},
									path,
								),
							),
						catch: (cause) =>
							new WorktreeRecoveryError({
								path: mapped,
								reason: "not-owned",
								message: `Invalid owned worktree path: ${String(cause)}`,
							}),
					});
					if (!isOwned || mapped !== join(path, subfolder))
						return yield* new WorktreeRecoveryError({
							path: mapped,
							reason: "not-owned",
							message:
								"Could not recreate worktree: the recorded folder is not a Conduit-owned worktree.",
						});
					const listed = yield* git(root, [
						"worktree",
						"list",
						"--porcelain",
						"-z",
					]);
					const entries = listed.split("\0\0");
					const entry = entries.find((entry) =>
						entry.split("\0").includes(`worktree ${path}`),
					);
					const targetStat = yield* pathStat(path);
					const markerStat = yield* pathStat(join(path, ".git"));
					const directoryStat = yield* pathStat(mapped);
					const usable = Boolean(
						entry &&
							targetStat?.isDirectory() &&
							!targetStat.isSymbolicLink() &&
							markerStat?.isFile() &&
							directoryStat?.isDirectory() &&
							(yield* filesystem(path, () => realpath(path))) === path &&
							(yield* git(mapped, ["rev-parse", "--show-toplevel"])) === path,
					);
					const branch =
						entry
							?.split("\0")
							.find((field) => field.startsWith("branch refs/heads/"))
							?.slice(18) ?? recordedBranch;
					const refs =
						branch && !usable
							? (yield* git(root, [
									"for-each-ref",
									"--format=%(refname)",
									"refs/heads",
								])).split("\n")
							: [];
					// --force is needed for this path's prunable registration, but must
					// not bypass Git's protection of another checkout on this branch.
					const branchInUse =
						branch && !usable
							? yield* Effect.findFirst(entries, (other) => {
									const fields = other.split("\0");
									const otherPath = fields
										.find((field) => field.startsWith("worktree "))
										?.slice(9);
									return otherPath &&
										otherPath !== path &&
										fields.includes(`branch refs/heads/${branch}`)
										? pathStat(otherPath).pipe(Effect.map(Boolean))
										: Effect.succeed(false);
								}).pipe(Effect.map(Option.isSome))
							: false;
					const reason = !branch
						? ("branch-unknown" as const)
						: !usable && !refs.includes(`refs/heads/${branch}`)
							? ("branch-missing" as const)
							: branchInUse
								? ("branch-in-use" as const)
								: undefined;
					return {
						source: root,
						path,
						directory: mapped,
						usable,
						branch,
						reason,
					};
				}).pipe(Effect.mapError(recoveryError));
			const inspectMissing: WorktreeService["inspectMissing"] = (
				folder,
				directory,
				workspaceFolders,
				recordedBranch,
			) =>
				readRecovery(folder, directory, workspaceFolders, recordedBranch).pipe(
					Effect.map((state): WorkspaceMissing | undefined =>
						state.usable
							? undefined
							: {
									path: state.directory,
									...(state.branch ? { branch: state.branch } : {}),
									canRecreate: state.reason === undefined,
									...(state.reason ? { reason: state.reason } : {}),
								},
					),
				);
			const recreate: WorktreeService["recreate"] = (
				folder,
				directory,
				workspaceFolders,
				recordedBranch,
			) =>
				Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						const state = yield* restore(
							readRecovery(folder, directory, workspaceFolders, recordedBranch),
						);
						if (yield* pathStat(state.path))
							return yield* new WorktreeRecoveryError({
								path: state.path,
								reason: "target-exists",
								message: `Could not recreate worktree: the target is already occupied: ${state.path}`,
							});
						if (!state.branch || state.reason)
							return yield* new WorktreeRecoveryError({
								path: state.directory,
								reason: state.reason ?? "branch-unknown",
								message:
									state.reason === "branch-missing"
										? `Could not recreate worktree: branch "${state.branch}" no longer exists. Continue in main folder instead.`
										: state.reason === "branch-in-use"
											? `Could not recreate worktree: branch "${state.branch}" is checked out in another worktree. Continue in main folder instead.`
											: "Could not recreate worktree: Git no longer records its branch. Continue in main folder instead.",
							});
						yield* filesystem(dirname(state.path), () =>
							mkdir(dirname(state.path), { recursive: true }),
						);
						// Claim only an absent path, including refusing dangling symlinks.
						yield* Effect.tryPromise({
							try: () => mkdir(state.path),
							catch: (cause) =>
								new WorktreeRecoveryError({
									path: state.path,
									reason: hasCode(cause, "EEXIST")
										? "target-exists"
										: "git-failed",
									message: `Could not recreate worktree: ${hasCode(cause, "EEXIST") ? "the target is already occupied" : String(cause)}`,
								}),
						});
						// --force permits reusing this branch's prunable registration. It
						// neither makes a new branch nor prunes unrelated worktrees.
						return yield* git(state.source, [
							"worktree",
							"add",
							"--force",
							"--",
							state.path,
							state.branch,
						]).pipe(
							Effect.andThen(restore(Effect.succeed(state.directory))),
							Effect.catchCause((cause) =>
								// Keep the branch and registration available for another attempt.
								filesystem(state.path, () =>
									rm(state.path, { recursive: true, force: true }),
								).pipe(Effect.andThen(Effect.failCause(cause))),
							),
						);
					}),
				).pipe(Effect.mapError(recoveryError));
			const recreateAll: WorktreeService["recreateAll"] = (folders) =>
				Effect.uninterruptibleMask((restore) => {
					const recreated: { folder: string; path: string }[] = [];
					const workspaceFolders = folders.map(({ folder }) => folder.path);
					return Effect.forEach(
						folders,
						({ folder, directory, recordedBranch }) =>
							Effect.gen(function* () {
								const state = yield* restore(
									readRecovery(
										folder,
										directory,
										workspaceFolders,
										recordedBranch,
									),
								);
								if (state.usable) return;
								yield* restore(
									recreate(folder, directory, workspaceFolders, recordedBranch),
								);
								recreated.push({ folder: folder.path, path: state.path });
							}).pipe(
								Effect.mapError(
									(error) =>
										new WorktreeRecoveryError({
											path: error.path,
											reason: error.reason,
											message: `Folder "${folder.path}": ${error.message}`,
										}),
								),
							),
						{ discard: true },
					).pipe(
						Effect.catchCause((cause) =>
							Effect.gen(function* () {
								// Retain prunable registrations and branch refs, just as single
								// checkout recovery does on failure, so another attempt can retry.
								const cleanup = yield* Effect.result(
									Effect.validate(
										[...recreated].reverse(),
										({ folder, path }) =>
											filesystem(path, () =>
												rm(path, { recursive: true, force: true }),
											).pipe(
												Effect.mapError(
													(error) => `Folder "${folder}": ${error.message}`,
												),
											),
									),
								);
								if (Result.isFailure(cleanup)) {
									const failure = Failure.firstFailure(cause);
									return yield* new WorktreeRecoveryError({
										path:
											failure._tag === "Some"
												? failure.value.path
												: (recreated[0]?.path ?? ""),
										reason: "git-failed",
										message: `${failure._tag === "Some" ? failure.value.message : Failure.renderCause(cause)}. Worktree rollback failed: ${cleanup.failure.join("; ")}`,
									});
								}
								return yield* Effect.failCause(cause);
							}),
						),
					);
				});
			const creationBase = (source: string, branch: string) =>
				git(source, [
					"reflog",
					"show",
					"--format=%H%x00%gs",
					`refs/heads/${branch}`,
				]).pipe(
					Effect.map((log) => {
						const [head, message] = (log.split("\n").at(-1) ?? "").split("\0");
						return message?.startsWith("conduit: created session worktree ")
							? head
							: undefined;
					}),
					Effect.orElseSucceed(() => undefined),
				);
			const legacyOwnership: WorktreeService["legacyOwnership"] = (
				folder,
				directory,
			) =>
				Effect.gen(function* () {
					const state = yield* readRecovery(folder, directory);
					// A fork's inherited path belongs to its parent, even though its origin is Conduit.
					if (
						!isOwnedWorktreePath(configDir, folder, state.path) ||
						!state.branch
					)
						return undefined;
					const head = yield* creationBase(state.source, state.branch);
					return head
						? {
								folder: folder.path,
								path: state.path,
								branchName: state.branch,
								head,
							}
						: undefined;
				}).pipe(Effect.mapError(recoveryError));
			const readOwned = (
				folder: WorktreeFolder,
				owned: SessionWorktreeOwnership,
			) =>
				Effect.gen(function* () {
					const path = resolve(owned.path);
					if (
						folder.path !== owned.folder ||
						!(yield* filesystem(owned.path, async () =>
							isOwnedWorktreePath(configDir, folder, path),
						)) ||
						(yield* filesystem(owned.path, async () =>
							realPathWithMissingChildren(owned.path),
						)) !== path
					)
						return yield* new WorktreeRecoveryError({
							path: owned.path,
							reason: "not-owned",
							message:
								"The recorded checkout is not this session's Conduit-created worktree.",
						});
					let source = owned.folder;
					while (!(yield* pathStat(source))?.isDirectory()) {
						const parent = dirname(source);
						if (parent === source)
							return yield* new WorktreeRecoveryError({
								path: owned.path,
								reason: "git-failed",
								message: "Could not locate the original worktree repository.",
							});
						source = parent;
					}
					const root = yield* git(source, ["rev-parse", "--show-toplevel"]);
					const stat = yield* pathStat(owned.path);
					if (!stat) return { source: root, missing: true };
					const registered = (yield* git(root, [
						"worktree",
						"list",
						"--porcelain",
						"-z",
					]))
						.split("\0\0")
						.some((entry) =>
							entry.split("\0").includes(`worktree ${owned.path}`),
						);
					if (
						!registered ||
						!stat.isDirectory() ||
						stat.isSymbolicLink() ||
						!(yield* pathStat(join(owned.path, ".git")))?.isFile() ||
						(yield* git(owned.path, ["rev-parse", "--show-toplevel"])) !==
							owned.path ||
						(yield* git(owned.path, [
							"rev-parse",
							"--path-format=absolute",
							"--git-common-dir",
						])) !==
							(yield* git(root, [
								"rev-parse",
								"--path-format=absolute",
								"--git-common-dir",
							]))
					)
						return yield* new WorktreeRecoveryError({
							path: owned.path,
							reason: "not-owned",
							message:
								"The owned path is no longer the registered checkout of its original repository.",
						});
					return { source: root, missing: false };
				}).pipe(Effect.mapError(recoveryError));
			const defaultBranches = (source: string) =>
				Effect.gen(function* () {
					const branches: { ref: string; head: string }[] = [];
					const remote = yield* git(source, [
						"symbolic-ref",
						"-q",
						"refs/remotes/origin/HEAD",
					]).pipe(Effect.orElseSucceed(() => undefined));
					for (const ref of [
						...(remote ? [remote] : []),
						"refs/heads/main",
						"refs/heads/master",
					]) {
						const head = yield* git(source, [
							"rev-parse",
							"--verify",
							`${ref}^{commit}`,
						]).pipe(Effect.orElseSucceed(() => undefined));
						if (head) branches.push({ ref, head });
					}
					return branches;
				});
			const mergedDefault = (
				source: string,
				head: string,
				defaults: readonly { ref: string; head: string }[],
			) =>
				Effect.gen(function* () {
					for (const main of defaults) {
						const merged = yield* git(source, [
							"merge-base",
							"--is-ancestor",
							head,
							main.head,
						]).pipe(
							Effect.as(true),
							Effect.orElseSucceed(() => false),
						);
						if (merged) return main;
					}
					return undefined;
				});
			const inspectRemoval: WorktreeService["inspectRemoval"] = (
				folder,
				owned,
			) =>
				Effect.gen(function* () {
					const state = yield* readOwned(folder, owned);
					if (state.missing) return [];
					const reasons: string[] = [];
					if (
						yield* git(owned.path, [
							"status",
							"--porcelain",
							"--untracked-files=all",
						])
					)
						reasons.push("Uncommitted changes");
					const upstream = yield* git(owned.path, [
						"rev-parse",
						"--verify",
						"@{upstream}^{commit}",
					]).pipe(Effect.orElseSucceed(() => undefined));
					const ahead = yield* git(owned.path, [
						"rev-list",
						"--count",
						`${upstream ?? owned.head}..HEAD`,
					]);
					const defaults = yield* defaultBranches(state.source);
					const main = yield* mergedDefault(owned.path, "HEAD", defaults);
					if (!main && Number(ahead) > 0) reasons.push("Unpushed commits");
					if (defaults.length === 0) reasons.push("Unknown default branch");
					else if (!main)
						reasons.push("Commits not merged into the default branch");
					return reasons;
				}).pipe(Effect.mapError(recoveryError));
			const remove: WorktreeService["remove"] = (folder, owned, inUse) =>
				Effect.gen(function* () {
					const state = yield* readOwned(folder, owned);
					// Automatic cleanup can remove the checkout while retaining its owned branch.
					if (
						!state.missing &&
						!(yield* git(owned.path, ["branch", "--show-current"]))
					) {
						const defaults = yield* defaultBranches(state.source);
						if (!(yield* mergedDefault(owned.path, "HEAD", defaults)))
							return yield* new WorktreeRecoveryError({
								path: owned.path,
								reason: "git-failed",
								message:
									"Worktree kept because detached commits are not known to be merged into the default branch.",
							});
					}
					if (inUse && (yield* inUse))
						return yield* new WorktreeRecoveryError({
							path: owned.path,
							reason: "branch-in-use",
							message: "Worktree kept because another session uses it.",
						});
					if (!state.missing) {
						const submodules = yield* initializedSubmodules(git, owned.path);
						const repositories = yield* moduleRepositories(owned.path);
						const kept = yield* removalKeepReason(
							git,
							owned.path,
							submodules,
							repositories,
							filesystem(owned.path, () =>
								containsNestedRepository(owned.path, submodules),
							),
						);
						if (kept)
							return yield* new WorktreeRecoveryError({
								path: owned.path,
								reason: "git-failed",
								message: kept,
							});
						yield* removeWorktree(
							git,
							state.source,
							owned.path,
							repositories.length > 0,
						);
					}
					// Never infer ref ownership from whichever user branch happens to be checked out.
					if (
						(yield* creationBase(state.source, owned.branchName)) !== owned.head
					)
						return;
					const tip = yield* git(state.source, [
						"rev-parse",
						"--verify",
						`refs/heads/${owned.branchName}^{commit}`,
					]).pipe(Effect.orElseSucceed(() => undefined));
					const defaults = yield* defaultBranches(state.source);
					if (
						!tip ||
						defaults.some(
							({ ref }) =>
								`refs/heads/${owned.branchName}` === ref ||
								owned.branchName ===
									ref.replace(/^refs\/remotes\/origin\//, ""),
						)
					)
						return;
					const main = yield* mergedDefault(state.source, tip, defaults);
					if (!main) return;
					const listed = yield* git(state.source, [
						"worktree",
						"list",
						"--porcelain",
						"-z",
					]);
					if (
						listed.split("\0").includes(`branch refs/heads/${owned.branchName}`)
					)
						return;
					// Both tips are compared in one ref transaction. Concurrent commits or a moved default
					// branch keep the owned branch instead of deleting work checked after the merge proof.
					yield* git(
						state.source,
						["update-ref", "--stdin"],
						`start\nverify ${main.ref} ${main.head}\ndelete refs/heads/${owned.branchName} ${tip}\nprepare\ncommit\n`,
					);
				}).pipe(Effect.mapError(recoveryError));
			// Also reports whether removal must force past Git's refusal of initialized submodules.
			const inspectCheckout = (
				...[folder, owned, keepWhen]: Parameters<
					WorktreeService["inspectCheckoutCleanup"]
				>
			) =>
				Effect.gen(function* () {
					const stat = yield* pathStat(owned.path);
					if (!stat) return { keepReason: "Checkout is missing" };
					if (stat.isSymbolicLink())
						return { keepReason: "Checkout is a symlink" };
					if (
						!stat.isDirectory() ||
						!(yield* pathStat(join(owned.path, ".git")))?.isFile()
					)
						return { keepReason: "Not a linked worktree" };
					const state = yield* readOwned(folder, owned).pipe(
						Effect.catchIf(
							(error) => error.reason === "not-owned",
							() => Effect.succeed(undefined),
						),
					);
					if (!state)
						return { keepReason: "Not the recorded Conduit-owned checkout" };
					if (state.missing) return { keepReason: "Checkout is missing" };
					if (
						(yield* git(owned.path, ["branch", "--show-current"])) !==
						owned.branchName
					)
						return {
							keepReason: "Branch differs from the recorded owned branch",
						};
					if (yield* hidesChanges(git, owned.path))
						return {
							keepReason: "Has files Git is told to ignore changes in",
						};
					const submodules = yield* initializedSubmodules(git, owned.path);
					const repositories = yield* moduleRepositories(owned.path);
					const nestedRepository = yield* filesystem(owned.path, () =>
						containsNestedRepository(owned.path, submodules),
					);
					if (nestedRepository)
						return { keepReason: "Contains a nested Git repository" };
					const submoduleReason = yield* submoduleKeepReason(
						git,
						owned.path,
						submodules,
						repositories,
						keepWhen,
					);
					if (submoduleReason) return { keepReason: submoduleReason };
					const status = yield* git(owned.path, [
						"status",
						"--porcelain=v1",
						"-z",
						...statusArgs(keepWhen),
					]);
					const records = status.split("\0").filter(Boolean);
					let count = 0;
					for (let i = 0; i < records.length; i++) {
						count++;
						if (/^[RC]|^.[RC]/.test(records[i] ?? "")) i++;
					}
					if (count > 0)
						return {
							keepReason: `Has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`,
						};
					const file = yield* ignoredFile(git, owned.path, keepWhen);
					if (file !== undefined)
						return { keepReason: `Has ignored files (${file})` };
					return {
						head: yield* git(owned.path, ["rev-parse", "--verify", "HEAD"]),
						forceRemoval: repositories.length > 0,
					};
				}).pipe(Effect.mapError(recoveryError));
			const removeCheckout: WorktreeService["removeCheckout"] = (
				folder,
				owned,
				keepWhen,
				head,
				changed,
			) =>
				Effect.gen(function* () {
					const latest = yield* inspectCheckout(folder, owned, keepWhen);
					if (latest.keepReason) return latest.keepReason;
					if (latest.head !== head || (yield* changed))
						return "Changed during check";
					if (latest.forceRemoval) {
						// --force skips Git's own recheck, so recheck after the slow changed guard.
						const final = yield* inspectCheckout(folder, owned, keepWhen);
						if (final.keepReason) return final.keepReason;
						if (final.head !== head) return "Changed during check";
					}
					// Nothing slow may sit between inspection and a forced removal, which
					// deletes the files clean would anyway.
					if (keepWhen === "tracked-changes" && !latest.forceRemoval)
						yield* git(owned.path, ["clean", "-ffdx"]);
					yield* removeWorktree(
						git,
						owned.folder,
						owned.path,
						latest.forceRemoval,
					);
					return undefined;
				}).pipe(
					Effect.mapError((error) =>
						error instanceof WorktreeCreationError
							? recoveryError(error)
							: error,
					),
				);
			const plan: WorktreeService["plan"] = (
				folders,
				baseBranches,
				requestedBranch,
				report = () => Effect.void,
				fromOrigin = false,
			) =>
				Effect.gen(function* () {
					if (!fromOrigin) yield* report("fetch", { status: "skipped" });
					const discovered = yield* Effect.forEach(folders, (folder) =>
						Effect.gen(function* () {
							const baseBranch = baseBranches?.[folder.path];
							const source = yield* filesystem(folder.path, () =>
								realpath(folder.path),
							);
							const insideWorkTree = yield* git(source, [
								"rev-parse",
								"--is-inside-work-tree",
							]).pipe(
								Effect.catchIf(
									(error) => error.message.includes("not a git repository"),
									() => Effect.succeed("false"),
								),
							);
							if (insideWorkTree !== "true") {
								if (baseBranch !== undefined)
									return yield* new WorktreeCreationError({
										path: folder.path,
										reason: "unsupported-project",
										message: "A worktree base requires a Git project folder.",
									});
								return undefined;
							}
							const rootPath = yield* git(source, [
								"rev-parse",
								"--show-toplevel",
							]);
							const root = yield* filesystem(rootPath, () =>
								realpath(rootPath),
							);
							const commonPath = yield* git(source, [
								"rev-parse",
								"--path-format=absolute",
								"--git-common-dir",
							]);
							const commonDir = yield* filesystem(commonPath, () =>
								realpath(commonPath),
							);
							const currentBranch = yield* git(source, [
								"branch",
								"--show-current",
							]);
							if (!currentBranch && baseBranch === undefined)
								return yield* new WorktreeCreationError({
									path: folder.path,
									reason: "detached-head",
									message:
										"The project folder has detached HEAD. Check out a branch before creating a worktree.",
								});
							// Snapshot the committed base. Staged, unstaged and untracked edits stay in source.
							const head = yield* baseBranch === undefined
								? git(source, ["rev-parse", "--verify", "HEAD^{commit}"])
								: git(source, [
										"show-ref",
										"--verify",
										"--hash",
										`refs/heads/${baseBranch}`,
									]).pipe(
										Effect.flatMap((ref) =>
											git(source, ["rev-parse", "--verify", `${ref}^{commit}`]),
										),
										Effect.mapError(
											() =>
												new WorktreeCreationError({
													path: folder.path,
													reason: "invalid-branch",
													message: `Local base branch does not exist or is invalid: ${baseBranch}`,
												}),
										),
									);
							if (requestedBranch !== undefined) {
								const valid = yield* git(source, [
									"check-ref-format",
									"--branch",
									requestedBranch,
								]).pipe(
									Effect.mapError(
										() =>
											new WorktreeCreationError({
												path: folder.path,
												reason: "invalid-branch",
												message: `Invalid worktree branch name: ${requestedBranch}`,
											}),
									),
								);
								if (valid !== requestedBranch)
									return yield* new WorktreeCreationError({
										path: folder.path,
										reason: "invalid-branch",
										message: `Invalid worktree branch name: ${requestedBranch}`,
									});
							}
							const branches = new Set(
								(yield* git(source, [
									"for-each-ref",
									"--format=%(refname:lstrip=2)",
									"refs/heads",
								])).split("\n"),
							);
							if (
								requestedBranch !== undefined &&
								branchConflicts(branches, requestedBranch)
							)
								return yield* new WorktreeCreationError({
									path: folder.path,
									reason: "branch-exists",
									message: `Worktree branch already exists: ${requestedBranch}`,
								});
							// Anything already at a candidate, even an empty folder, is someone else's.
							const path = yield* Effect.tryPromise({
								try: async () => {
									for (let attempt = 1; ; attempt++) {
										const candidate = ownedWorktreePath(
											configDir,
											folder,
											attempt,
										);
										if (
											!(await lstat(candidate).then(
												() => true,
												() => false,
											))
										)
											return candidate;
									}
								},
								catch: (cause) =>
									new WorktreeCreationError({
										path: configDir,
										reason: "git-failed",
										message: `Could not resolve the worktrees root: ${String(cause)}`,
									}),
							});
							return {
								folder,
								source,
								root,
								commonDir,
								branch: baseBranch ?? currentBranch,
								head,
								branches,
								path,
							};
						}),
					);
					const targets = discovered.filter((target) => target !== undefined);
					const first = targets[0];
					if (!first)
						return yield* new WorktreeCreationError({
							path: folders[0]?.path ?? "",
							reason: "unsupported-project",
							message: "New worktree requires at least one Git folder.",
						});
					const label =
						first.folder.sessionId
							.replace(/[^a-zA-Z0-9-]/g, "-")
							.replace(/^-+|-+$/g, "")
							.slice(0, 12) || "new";
					const branchName =
						requestedBranch ??
						generatedBranchName(
							label,
							new Set(targets.flatMap((target) => [...target.branches])),
						);
					const checkouts = new Map<string, PlannedCheckout>();
					const worktrees: Record<string, string> = {};
					for (const target of targets) {
						// Folders of one repository share its checkout; Git permits a branch
						// to be checked out only once in the same common directory.
						const checkout = checkouts.get(target.commonDir) ?? {
							folder: target.source,
							path: target.path,
							base: target.branch,
							head: target.head,
						};
						if (checkout.head !== target.head)
							return yield* new WorktreeCreationError({
								path: target.folder.path,
								reason: "unsupported-project",
								message:
									"Folders sharing a repository have different base commits. Choose matching checkouts before creating a worktree.",
							});
						checkouts.set(target.commonDir, checkout);
						worktrees[target.folder.path] = join(
							checkout.path,
							relative(target.root, target.source),
						);
					}
					return {
						branchName,
						creationMarker: `conduit: created session worktree ${randomUUID()}`,
						fromOrigin,
						worktrees,
						checkouts: [...checkouts.values()],
					};
				});
			const undo: WorktreeService["undo"] = (intent) =>
				undoIntent(git, configDir, intent);
			const rollback: WorktreeService["rollback"] = (created) =>
				undo(created.intent);
			const materialize: WorktreeService["materialize"] = (
				intent,
				report = () => Effect.void,
			) =>
				Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						// Nothing is claimed yet, so a slow fetch stays interruptible.
						const checkouts = yield* restore(
							startFromOrigin(git, intent.checkouts, intent.fromOrigin, report),
						);
						yield* report("branch", { status: "running" });
						for (const checkout of checkouts)
							yield* claimCheckout(git, intent, checkout);
						yield* report("branch", { status: "done" });
						const ownership = checkouts.map((checkout) => ({
							folder: checkout.folder,
							path: checkout.path,
							branchName: checkoutBranch(intent, checkout).name,
							head: checkout.head,
						}));
						// Every branch exists before any checkout, so each step reports once across folders.
						// Git's long steps stay interruptible: a stop kills Git, and the rollback below undoes the claim.
						yield* restore(checkOut(git, ownership, report));
						yield* restore(updateSubmodules(git, ownership, report));
						// Observe pending interruption before transferring all ownership to the caller.
						return yield* restore(
							Effect.succeed({
								branchName: intent.branchName,
								worktrees: intent.worktrees,
								ownership,
								intent,
							}),
						);
					}).pipe(
						Effect.catchCause((cause) => {
							const failure = Failure.firstFailure(cause);
							return undo(intent).pipe(
								Effect.mapError(
									(error) =>
										new WorktreeCreationError({
											path: error.path,
											reason: error.reason,
											message: `${failure._tag === "Some" ? failure.value.message : Failure.renderCause(cause)}. Worktree rollback failed: ${error.message}`,
										}),
								),
								Effect.andThen(Effect.failCause(cause)),
							);
						}),
					),
				);
			const create: WorktreeService["create"] = (
				folders,
				baseBranches,
				branchName,
				report,
				fromOrigin,
			) =>
				plan(folders, baseBranches, branchName, report, fromOrigin).pipe(
					Effect.flatMap((intent) => materialize(intent, report)),
				);
			const held = join(worktreesRoot(configDir), ".held");
			const heldFile = (created: CreatedWorktrees) =>
				join(
					held,
					`${createHash("sha256")
						.update(created.ownership.map(({ path }) => path).join("\0"))
						.digest("hex")
						.slice(0, 16)}.json`,
				);
			// A launch with no checkouts has nothing to undo.
			const hold: WorktreeService["hold"] = (created) =>
				filesystem(held, async () => {
					if (created.ownership.length === 0) return;
					await mkdir(held, { recursive: true });
					await writeFile(heldFile(created), JSON.stringify(created));
				});
			const settle: WorktreeService["settle"] = (created) =>
				filesystem(held, () => rm(heldFile(created), { force: true }));
			const recoverHeld: WorktreeService["recoverHeld"] = (owns) =>
				Effect.gen(function* () {
					const names = yield* filesystem(held, () =>
						readdir(held).catch(() => []),
					);
					for (const name of names)
						yield* Effect.gen(function* () {
							const created: HeldWorktrees = JSON.parse(
								yield* filesystem(held, () =>
									readFile(join(held, name), "utf8"),
								),
							);
							if (!(yield* owns(created)))
								yield* undoHeld(git, configDir, created);
							yield* filesystem(held, () =>
								rm(join(held, name), { force: true }),
							);
						}).pipe(
							Effect.catchCause((cause) =>
								Effect.logWarning(
									"A held worktree launch could not be undone",
									{
										name,
										cause: Failure.renderCause(cause),
									},
								),
							),
						);
				}).pipe(
					Effect.catchCause((cause) =>
						Effect.logWarning("Held worktree launches could not be read", {
							cause: Failure.renderCause(cause),
						}),
					),
				);
			return {
				withCheckoutUse: checkoutUse.withPermits(1),
				renameBranch,
				runSetup,
				inspectCheckoutCleanup: inspectCheckout,
				removeCheckout,
				plan,
				materialize,
				undo,
				create,
				rollback,
				hold,
				settle,
				recoverHeld,
				inspectMissing,
				recreate,
				recreateAll,
				legacyOwnership,
				inspectRemoval,
				remove,
			} satisfies WorktreeService;
		}),
	);
