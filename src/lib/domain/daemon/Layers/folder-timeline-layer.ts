import { createHash, randomUUID } from "node:crypto";
import {
	copyFile,
	mkdir,
	readdir,
	rename,
	rm,
	rmdir,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import {
	Clock,
	Deferred,
	Effect,
	Exit,
	Option,
	Result,
	Schema,
	type Scope,
	Semaphore,
} from "effect";
import type { RunChangesCaptured } from "../../../contracts/stored-event.js";
import * as Failure from "../../../effect/failure-classification.js";
import {
	FolderRestoreRefused,
	type FolderSnapshot,
	type FolderTimeline,
	FolderTimelineError,
	type RestoreFolder,
} from "../Services/folder-timeline.js";
import {
	Subprocess,
	SubprocessPriority,
	type SubprocessResult,
	type SubprocessService,
} from "../Services/subprocess.js";

/** Diff git work has its own deadline, above session git's 2s reads. */
const GIT_TIMEOUT_MS = 10_000;
const COLLECT_INTERVAL_MS = 5 * 60_000;
const GRACE_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** A start checkpoint delays the run, so it gets less than a full git deadline. */
const START_BUDGET_MS = 3_000;
/** A run that changes more paths than this records a gap instead. */
const MAX_CHANGES = 5_000;
const SESSION_REF = "refs/conduit/session";
const PINS = "refs/conduit/runs/";
/** A session's kept refs in a repository store: its checkpoints, then its receipts. */
const KEPT = "refs/conduit/sessions/";
const IDENTITY = {
	GIT_AUTHOR_NAME: "conduit",
	GIT_AUTHOR_EMAIL: "conduit@localhost",
	GIT_COMMITTER_NAME: "conduit",
	GIT_COMMITTER_EMAIL: "conduit@localhost",
};

/**
 * A pin is a commit whose subject names what a restart needs to capture its
 * run. Its tree is the folder's start tree, then its end tree once `end` is set.
 */
const Pin = Schema.Struct({
	sessionId: Schema.String,
	directories: Schema.Array(Schema.String),
	prefix: Schema.String,
	end: Schema.optionalKey(
		Schema.Struct({ start: Schema.String, shared: Schema.Boolean }),
	),
});
const decodePin = Schema.decodeUnknownOption(Schema.fromJsonString(Pin));
/** A Restore Receipt's subject: the move that restored the folder. */
const Receipt = Schema.Struct({
	sessionId: Schema.String,
	moveId: Schema.String,
	directory: Schema.String,
});
const decodeReceipt = Schema.decodeUnknownOption(
	Schema.fromJsonString(Receipt),
);

// Copied indexes must never split, monitor or trigger maintenance, and LFS
// filters would read or write the repository's .git/lfs.
const CONFIG = [
	"-c",
	"core.splitIndex=false",
	"-c",
	"splitIndex.sharedIndexExpire=never",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"gc.auto=0",
	"-c",
	"maintenance.auto=false",
	"-c",
	"filter.lfs.process=",
	"-c",
	"filter.lfs.clean=",
	"-c",
	"filter.lfs.smudge=",
	"-c",
	"filter.lfs.required=false",
];

export const baseEnv = () => {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
	for (const key of [
		"GIT_DIR",
		"GIT_INDEX_FILE",
		"GIT_WORK_TREE",
		"GIT_COMMON_DIR",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	])
		delete env[key];
	return env;
};

/**
 * Copies an index for git to work on. Racy-git: an mtime floored to the second
 * re-hashes same-second edits. A repository with no index yet rejects, and
 * leaves no copy, which git reads as empty.
 */
export const copyIndex = async (indexFile: string, copy: string) => {
	const { mtimeMs } = await stat(indexFile);
	await copyFile(indexFile, copy);
	const seconds = Math.floor(mtimeMs / 1000);
	await utimes(copy, seconds, seconds);
};

const fs = <A>(run: () => Promise<A>) =>
	Effect.tryPromise({
		try: run,
		catch: (cause) =>
			new FolderTimelineError({ reason: "failed", message: String(cause) }),
	});

/** Bytes of the files under `path`; 0 when it is gone. */
const bytesUnder = async (path: string) => {
	const entries = await readdir(path, {
		recursive: true,
		withFileTypes: true,
	}).catch(() => []);
	const sizes = await Promise.all(
		entries
			.filter((entry) => entry.isFile())
			.map((entry) =>
				stat(join(entry.parentPath, entry.name)).then(
					({ size }) => size,
					() => 0,
				),
			),
	);
	return sizes.reduce((total, size) => total + size, 0);
};

interface Repository {
	readonly indexFile: string;
	readonly store: string;
	readonly prefix: string;
}

type Gap = Extract<
	RunChangesCaptured["folders"][number],
	{ readonly gap: unknown }
>;
type Change = Extract<
	RunChangesCaptured["folders"][number],
	{ readonly changes: unknown }
>["changes"][number];

/** A run between its start and end checkpoints. */
interface LiveRun {
	readonly sessionId: string;
	readonly directories: readonly string[];
	readonly starts: Map<string, FolderSnapshot | Omit<Gap, "directory">>;
	/** Folders another session ran in while this run was live. */
	readonly shared: Set<string>;
	readonly done: Deferred.Deferred<void>;
	/** Set at the run's end; its capture may still be recording. */
	ended: boolean;
}

const gapOf = (error: FolderTimelineError) => ({
	gap: error.reason,
	message: error.message,
});

/**
 * `diff-tree -z --raw --numstat --no-renames`: status records with their paths,
 * then each path's line counts ("-" for a binary file, which gets none).
 */
function parseRaw(output: string): Change[] {
	const tokens = output.split("\0");
	const changes: Change[] = [];
	let at = 0;
	for (; tokens[at]?.startsWith(":"); at += 2) {
		const [beforeMode = "", afterMode = "", before = "", after = ""] =
			tokens[at]?.slice(1).split(" ") ?? [];
		const side = (mode: string, blob: string) =>
			/^0+$/.test(mode) ? null : { mode, blob };
		changes.push({
			path: tokens[at + 1] ?? "",
			before: side(beforeMode, before),
			after: side(afterMode, after),
		});
	}
	const counts = new Map(
		tokens.slice(at).flatMap((token) => {
			const match = /^(\d+)\t(\d+)\t(.*)$/s.exec(token);
			return match
				? [
						[
							match[3],
							{ insertions: Number(match[1]), deletions: Number(match[2]) },
						] as const,
					]
				: [];
		}),
	);
	return changes.map((change) => ({ ...change, ...counts.get(change.path) }));
}

/** Git in `cwd`: a folder, or a store for the timeline's `git`. */
type Git = (
	cwd: string,
	args: readonly string[],
	options?: {
		readonly input?: string;
		readonly env?: NodeJS.ProcessEnv;
		readonly maxBuffer?: number;
		readonly onStdout?: (chunk: Buffer) => void;
	},
) => Effect.Effect<SubprocessResult, FolderTimelineError>;
type Snapshot = (
	directory: string,
) => Effect.Effect<FolderSnapshot, FolderTimelineError>;
type End = readonly [
	directory: string,
	end: Result.Result<FolderSnapshot, FolderTimelineError>,
];

/** Moves the folder's pin to a commit of `tree` that says what it holds. */
const pin = (
	git: Git,
	store: string,
	ref: string,
	tree: string,
	content: typeof Pin.Type,
	parent: readonly string[] = [],
) =>
	git(store, ["commit-tree", tree, ...parent, "-m", JSON.stringify(content)], {
		env: IDENTITY,
	}).pipe(
		Effect.flatMap(({ stdout }) =>
			git(store, ["update-ref", ref, stdout.trim()]),
		),
	);

/** A test holds a restore or a materialize at `step`, so a test can stop the daemon there. */
const pause = (step: "receipt" | "deleted" | "written" | "materialized") =>
	Effect.suspend(() =>
		process.env["NODE_ENV"] === "test" &&
		process.env["CONDUIT_TEST_RESTORE_PAUSE_AT"] === step
			? Effect.never
			: Effect.void,
	);

const exists = (path: string) =>
	fs(() => stat(path)).pipe(
		Effect.as(true),
		Effect.orElseSucceed(() => false),
	);

/** Whether the folder is still there to restore. */
const present = (directory: string) =>
	Effect.promise(() =>
		stat(directory).then(
			(found) => found.isDirectory(),
			() => false,
		),
	);

/** Deletes folder-relative files, then the folders they leave empty. */
const remove = (directory: string, paths: readonly string[]) =>
	fs(async () => {
		for (const path of paths) {
			await rm(join(directory, path), { force: true });
			for (
				let parent = dirname(join(directory, path));
				parent.startsWith(`${directory}/`);
				parent = dirname(parent)
			)
				if (
					!(await rmdir(parent).then(
						() => true,
						() => false,
					))
				)
					break;
		}
	});

/** Marks the folders a new run shares with live runs of other sessions, on both sides. */
function markShared(runs: Iterable<LiveRun>, live: LiveRun) {
	for (const other of runs)
		if (!other.ended && other.sessionId !== live.sessionId)
			for (const directory of live.directories)
				if (other.directories.includes(directory)) {
					other.shared.add(directory);
					live.shared.add(directory);
				}
}

/** A tree of only the changed paths, as they were on one side of the run. */
const sparseTree = (
	git: Git,
	store: string,
	changes: readonly Change[],
	side: "before" | "after",
) =>
	Effect.gen(function* () {
		const index = join(store, `sparse-${randomUUID()}.index`);
		const env = { GIT_INDEX_FILE: index };
		return yield* Effect.gen(function* () {
			yield* git(store, ["update-index", "-z", "--index-info"], {
				env,
				input: changes
					.flatMap((change) => {
						const entry = change[side];
						return entry
							? [`${entry.mode} ${entry.blob}\t${change.path}\0`]
							: [];
					})
					.join(""),
			});
			return (yield* git(store, ["write-tree"], { env })).stdout.trim();
		}).pipe(Effect.ensuring(Effect.promise(() => rm(index, { force: true }))));
	});

const captureFolder = (
	git: Git,
	live: LiveRun,
	store: string,
	directory: string,
	end: Result.Result<FolderSnapshot, FolderTimelineError>,
) =>
	Effect.gen(function* (): Effect.fn.Return<
		RunChangesCaptured["folders"][number],
		FolderTimelineError
	> {
		const start = live.starts.get(directory) ?? {
			gap: "failed" as const,
			message: "The run had no start checkpoint",
		};
		if (!("store" in start)) return { directory, ...start };
		const { worktree } = yield* Effect.fromResult(end);
		const { stdout } = yield* git(start.store, [
			"diff-tree",
			"-r",
			"-z",
			"--raw",
			"--numstat",
			"--no-renames",
			...(start.prefix === "" ? [] : [`--relative=${start.prefix}`]),
			start.worktree,
			worktree,
		]);
		const changes = parseRaw(stdout);
		if (changes.length > MAX_CHANGES)
			return {
				directory,
				gap: "failed",
				message: `The run changed ${changes.length} files, more than ${MAX_CHANGES}`,
			};
		return {
			directory,
			before: yield* sparseTree(git, store, changes, "before"),
			after: yield* sparseTree(git, store, changes, "after"),
			shared: live.shared.has(directory),
			changes,
		};
	}).pipe(
		Effect.catch((error) => Effect.succeed({ directory, ...gapOf(error) })),
	);

/** Chains the capture under the session's ref and copies its objects into the store. */
const commitCapture = (git: Git, store: string, capture: RunChangesCaptured) =>
	Effect.gen(function* () {
		const trees = capture.folders.flatMap((folder, index) =>
			"changes" in folder
				? [
						`040000 tree ${folder.before}\t${index}-before`,
						`040000 tree ${folder.after}\t${index}-after`,
					]
				: [],
		);
		if (trees.length === 0) return;
		const root = (yield* git(store, ["mktree"], {
			input: `${trees.join("\n")}\n`,
		})).stdout.trim();
		const previous = yield* git(store, [
			"rev-parse",
			"--verify",
			"--quiet",
			SESSION_REF,
		]).pipe(
			Effect.map(({ stdout }) => stdout.trim()),
			Effect.orElseSucceed(() => ""),
		);
		const parent = previous === "" ? [] : ["-p", previous];
		const commit = (yield* git(
			store,
			["commit-tree", root, ...parent, "-m", capture.runId],
			{ env: IDENTITY },
		)).stdout.trim();
		// Without --local, objects borrowed through alternates are copied in.
		yield* git(
			store,
			["pack-objects", "--revs", "-q", join(store, "objects", "pack", "pack")],
			{ input: `${commit}\n${previous === "" ? "" : `^${previous}\n`}` },
		);
		yield* git(store, ["update-ref", SESSION_REF, commit, ...parent.slice(1)]);
	});

/** Creates the session's store, borrowing from every store its run's folders use. */
const openSessionStore = (
	run: Git,
	root: string,
	store: string,
	live: LiveRun,
) =>
	Effect.gen(function* () {
		const borrowed = [
			...new Set(
				[...live.starts.values()].flatMap((start) =>
					"store" in start ? [join(start.store, "objects")] : [],
				),
			),
		];
		if (!(yield* exists(store))) {
			yield* fs(() => mkdir(join(root, "sessions"), { recursive: true }));
			yield* run(root, ["init", "--bare", "--quiet", "--template=", store]);
		}
		// Captures are self-contained, so only this run needs borrowing.
		yield* fs(() =>
			writeFile(
				join(store, "objects", "info", "alternates"),
				borrowed.map((path) => `${path}\n`).join(""),
			),
		);
		return store;
	});

/** Pins a folder's start tree for the run, or records the gap that stopped it. */
const checkpointStart = (
	{ git, snapshot }: { readonly git: Git; readonly snapshot: Snapshot },
	runId: string,
	live: LiveRun,
	directory: string,
	index: number,
) =>
	Effect.gen(function* () {
		const start = yield* snapshot(directory);
		// The pin keeps the start tree's objects past the grace period. Folders
		// sharing a store each need their own.
		yield* pin(git, start.store, `${PINS}${runId}/${index}`, start.worktree, {
			sessionId: live.sessionId,
			directories: live.directories,
			prefix: start.prefix,
		});
		live.starts.set(directory, start);
	}).pipe(
		Effect.timeoutOrElse({
			duration: START_BUDGET_MS,
			orElse: () =>
				Effect.fail(
					new FolderTimelineError({
						reason: "timeout",
						message: `The start checkpoint took over ${START_BUDGET_MS}ms`,
					}),
				),
		}),
		Effect.catch((error) =>
			Effect.sync(() => live.starts.set(directory, gapOf(error))),
		),
	);

/** What one timeline's operations share. */
interface Timeline {
	readonly root: string;
	readonly scope: Scope.Scope;
	readonly run: Git;
	/** Git against a store. */
	readonly git: Git;
	readonly repositories: Map<string, Repository>;
	readonly inFlight: Map<
		string,
		Deferred.Deferred<FolderSnapshot, FolderTimelineError>
	>;
	/** Stores keep a sweep entry until a sweep runs a full grace after their last snapshot. */
	readonly touched: Map<string, number>;
	/** Worktrees of one repository share its store, so one creates it at a time. */
	readonly creating: Semaphore.Semaphore;
	swept: boolean;
	readonly runs: Map<string, LiveRun>;
	/** A session's captures and its forgetting write one store, one at a time. */
	readonly sessionLocks: Map<string, Semaphore.Semaphore>;
	/** A restore applies while no run takes a start checkpoint in its folders. */
	readonly folderLocks: Map<string, Semaphore.Semaphore>;
}

const lockFor = (locks: Map<string, Semaphore.Semaphore>, key: string) => {
	const known = locks.get(key);
	if (known) return known;
	const lock = Semaphore.makeUnsafe(1);
	locks.set(key, lock);
	return lock;
};

const hash = (text: string) =>
	createHash("sha256").update(text).digest("hex").slice(0, 16);

const sessionStore = (root: string, sessionId: string) =>
	join(root, "sessions", `${hash(sessionId)}.git`);

const checkpointRef = (sessionId: string, runId: string, directory: string) =>
	`${KEPT}${hash(sessionId)}/checkpoints/${runId}/${hash(directory)}`;

const receiptRef = (sessionId: string, moveId: string, directory: string) =>
	`${KEPT}${hash(sessionId)}/receipts/${moveId}/${hash(directory)}`;

const runGit = (
	subprocess: SubprocessService,
	cwd: string,
	args: readonly string[],
	{ env, maxBuffer = MAX_OUTPUT_BYTES, ...rest }: Parameters<Git>[2] = {},
) =>
	subprocess
		.run("git", ["--no-optional-locks", ...CONFIG, ...args], {
			cwd,
			env: { ...baseEnv(), ...env },
			timeoutMs: GIT_TIMEOUT_MS,
			maxBuffer,
			...rest,
		})
		.pipe(
			Effect.mapError(
				(error) =>
					new FolderTimelineError({
						reason: error.reason === "timeout" ? "timeout" : "failed",
						message: error.message,
					}),
			),
			Effect.flatMap((result) =>
				result.exitCode === 0
					? Effect.succeed(result)
					: Effect.fail(
							new FolderTimelineError({
								reason: "failed",
								message: result.stderr.trim() || `git ${args[0]} failed`,
							}),
						),
			),
		);

/** The repository stores under the timeline's root; none before the first. */
const listStores = (root: string) =>
	fs(() => readdir(root)).pipe(
		Effect.map((names) =>
			names
				.filter((name) => name.endsWith(".git"))
				.map((name) => join(root, name)),
		),
		Effect.orElseSucceed((): string[] => []),
	);

/** The store's `for-each-ref` lines under `prefix`; none when it cannot list them. */
const listRefs = (t: Timeline, store: string, format: string, prefix: string) =>
	t.git(store, ["for-each-ref", `--format=${format}`, prefix]).pipe(
		Effect.map(({ stdout }) => stdout.split("\n").filter((ref) => ref !== "")),
		Effect.orElseSucceed((): string[] => []),
	);

const deleteRefs = (t: Timeline, store: string, refs: readonly string[]) =>
	refs.length === 0
		? Effect.void
		: t
				.git(store, ["update-ref", "--stdin"], {
					input: refs.map((ref) => `delete ${ref}\n`).join(""),
				})
				.pipe(Effect.ignore);

const resolveRepository = Effect.fnUntraced(function* (
	t: Timeline,
	directory: string,
) {
	const known = t.repositories.get(directory);
	if (known) return known;
	const { stdout } = yield* t.run(directory, [
		"rev-parse",
		"--path-format=absolute",
		"--git-path",
		"index",
		"--git-common-dir",
		"--show-prefix",
	]);
	const [indexFile = "", commonDir = "", prefix = ""] = stdout.split("\n");
	const key = createHash("sha256").update(commonDir).digest("hex");
	const store = join(t.root, `${key.slice(0, 16)}.git`);
	yield* createStore(t, store, commonDir).pipe(t.creating.withPermits(1));
	const repository = { indexFile, store, prefix };
	t.repositories.set(directory, repository);
	return repository;
});

/** The store is named for its repository, so alternates never change once written. */
const createStore = (t: Timeline, store: string, commonDir: string) =>
	Effect.gen(function* () {
		const alternates = join(store, "objects", "info", "alternates");
		if (yield* exists(alternates)) return;
		yield* fs(() => mkdir(t.root, { recursive: true }));
		yield* t.run(t.root, ["init", "--bare", "--quiet", "--template=", store]);
		yield* fs(() => writeFile(alternates, `${join(commonDir, "objects")}\n`));
	});

const take = (
	t: Timeline,
	directory: string,
	pathspecs: readonly string[] = ["."],
) =>
	Effect.gen(function* () {
		const repository = yield* resolveRepository(t, directory);
		const temp = join(repository.store, `snapshot-${randomUUID()}.index`);
		const env = {
			GIT_INDEX_FILE: temp,
			GIT_OBJECT_DIRECTORY: join(repository.store, "objects"),
		};
		return yield* Effect.gen(function* () {
			yield* fs(() => copyIndex(repository.indexFile, temp)).pipe(
				Effect.ignore,
			);
			const index = (yield* t.run(directory, ["write-tree"], {
				env,
			})).stdout.trim();
			yield* t.run(directory, ["add", "--all", "--", ...pathspecs], { env });
			const worktree = (yield* t.run(directory, ["write-tree"], {
				env,
			})).stdout.trim();
			t.touched.set(repository.store, yield* Clock.currentTimeMillis);
			return {
				store: repository.store,
				prefix: repository.prefix,
				index,
				worktree,
			};
		}).pipe(Effect.ensuring(Effect.promise(() => rm(temp, { force: true }))));
	}).pipe(
		Effect.tapError(() => Effect.sync(() => t.repositories.delete(directory))),
	);

/** Stores left by earlier runs are swept once. */
const sweepLeftovers = (t: Timeline) =>
	Effect.gen(function* () {
		t.swept = true;
		for (const store of yield* listStores(t.root))
			if (!t.touched.has(store)) t.touched.set(store, 0);
	});

const pruneStore = (t: Timeline, store: string, expire: string) =>
	Effect.gen(function* () {
		// A pin outlives its run only when the daemon lost the run's end.
		const orphans = (yield* listRefs(t, store, "%(refname)", PINS)).filter(
			(ref) => !t.runs.has(ref.slice(PINS.length, ref.lastIndexOf("/"))),
		);
		yield* deleteRefs(t, store, orphans);
		yield* t.git(store, ["prune", `--expire=${expire}`]).pipe(Effect.ignore);
	});

const collect = (t: Timeline, graceMs: number) =>
	Effect.gen(function* () {
		if (!t.swept) yield* sweepLeftovers(t);
		const now = yield* Clock.currentTimeMillis;
		const expire =
			graceMs === 0 ? "now" : `${Math.ceil(graceMs / 1000)}.seconds.ago`;
		for (const [store, at] of [...t.touched]) {
			yield* pruneStore(t, store, expire);
			if (now - at >= graceMs) t.touched.delete(store);
		}
	});

const snapshot = (t: Timeline, directory: string, paths?: readonly string[]) =>
	Effect.gen(function* () {
		if (paths)
			return yield* take(
				t,
				directory,
				paths.map((path) => `:(literal)${path}`),
			);
		const running = t.inFlight.get(directory);
		if (running) return yield* Deferred.await(running);
		const deferred = yield* Deferred.make<
			FolderSnapshot,
			FolderTimelineError
		>();
		t.inFlight.set(directory, deferred);
		yield* take(t, directory).pipe(
			Effect.onExit((exit) =>
				Effect.sync(() => t.inFlight.delete(directory)).pipe(
					Effect.andThen(Deferred.done(deferred, exit)),
				),
			),
			Effect.forkIn(t.scope),
		);
		return yield* Deferred.await(deferred);
	});

/** Deletes the session's kept refs in every repository store. */
const dropKept = (t: Timeline, sessionId: string) =>
	Effect.gen(function* () {
		for (const store of yield* listStores(t.root))
			yield* deleteRefs(
				t,
				store,
				yield* listRefs(t, store, "%(refname)", `${KEPT}${hash(sessionId)}/`),
			);
	});

/** The object ids the refs reach. */
const reachable = (t: Timeline, store: string, from: readonly string[]) =>
	from.length === 0
		? Effect.succeed(new Set<string>())
		: t
				.git(store, ["rev-list", "--objects", "--stdin"], {
					input: `${from.join("\n")}\n`,
				})
				.pipe(
					// Each line is an object id, then its path for blobs and trees.
					Effect.map(({ stdout }) => new Set(stdout.match(/^\w+/gm))),
				);

/** Bytes of the store's loose objects that `counts` picks. */
const looseBytes = (store: string, counts: (id: string) => boolean) =>
	Effect.gen(function* () {
		const loose = yield* fs(() =>
			readdir(join(store, "objects"), {
				recursive: true,
				withFileTypes: true,
			}),
		);
		let total = 0;
		for (const entry of loose)
			if (
				entry.isFile() &&
				counts(`${entry.parentPath.slice(-2)}${entry.name}`)
			)
				total += (yield* fs(() => stat(join(entry.parentPath, entry.name))))
					.size;
		return total;
	});

/** `keptBytes` in one store; `alone` counts objects other refs share too. */
const storeKeptBytes = (
	t: Timeline,
	store: string,
	prefix: string,
	alone: boolean,
) =>
	Effect.gen(function* () {
		const refs = (yield* t.git(store, [
			"for-each-ref",
			"--format=%(refname)",
		])).stdout
			.split("\n")
			.filter((ref) => ref !== "");
		const mine = refs.filter((ref) => ref.startsWith(prefix));
		if (mine.length === 0) return 0;
		const others = alone
			? new Set<string>()
			: yield* reachable(
					t,
					store,
					refs.filter((ref) => !ref.startsWith(prefix)),
				);
		const held = yield* reachable(t, store, mine);
		return yield* looseBytes(store, (id) => held.has(id) && !others.has(id));
	});

/**
 * Bytes of the loose objects in the repository stores that a session's kept refs hold and
 * no other ref does: what eviction frees. Without a session, what every kept ref holds.
 * Objects borrowed from the user's repository are not loose here, so they never count.
 */
const keptBytes = (t: Timeline, sessionId?: string) =>
	Effect.gen(function* () {
		const prefix =
			sessionId === undefined ? KEPT : `${KEPT}${hash(sessionId)}/`;
		let total = 0;
		for (const store of yield* listStores(t.root))
			total += yield* storeKeptBytes(t, store, prefix, sessionId === undefined);
		return total;
	}).pipe(Effect.orElseSucceed(() => 0));

/** A kept ref's tree and its parent's tree, or nothing once it is gone. */
const readKept = (t: Timeline, store: string, ref: string) =>
	t.git(store, ["rev-parse", `${ref}^{tree}`, `${ref}^1^{tree}`]).pipe(
		Effect.map(({ stdout }) => {
			const [tree, parent] = stdout.trim().split("\n");
			return tree && parent ? { tree, parent } : undefined;
		}),
		Effect.orElseSucceed(() => undefined),
	);

/** Keeps `tree` under `ref`, its parent a commit of `parent`. */
const keep = (
	t: Timeline,
	store: string,
	ref: string,
	tree: string,
	parent: string,
	subject: string,
) =>
	Effect.gen(function* () {
		const base = (yield* t.git(store, ["commit-tree", parent, "-m", "target"], {
			env: IDENTITY,
		})).stdout.trim();
		const commit = (yield* t.git(
			store,
			["commit-tree", tree, "-p", base, "-m", subject],
			{ env: IDENTITY },
		)).stdout.trim();
		yield* t.git(store, ["update-ref", ref, commit]);
	});

const loosePath = (store: string, id: string) =>
	join(store, "objects", id.slice(0, 2), id.slice(2));

/** Writes each object `cat-file --batch` printed into the store, loose. */
const copyObjects = (t: Timeline, store: string, ids: readonly string[]) =>
	Effect.gen(function* () {
		const chunks: Buffer[] = [];
		yield* t.git(store, ["cat-file", "--batch"], {
			input: `${ids.join("\n")}\n`,
			onStdout: (chunk) => chunks.push(chunk),
		});
		const out = Buffer.concat(chunks);
		// Each object is "<id> <type> <size>\n<content>\n".
		for (let at = 0; at < out.length; ) {
			const eol = out.indexOf(10, at);
			const [id = "", type = "", size = ""] = out
				.toString("latin1", at, eol)
				.split(" ");
			if (type === "missing" || size === "")
				return yield* new FolderTimelineError({
					reason: "failed",
					message: `Object ${id} is missing`,
				});
			const end = eol + 1 + Number(size);
			const temp = join(store, "objects", `copy-${randomUUID()}`);
			yield* fs(() =>
				mkdir(dirname(loosePath(store, id)), { recursive: true }),
			);
			yield* fs(() =>
				writeFile(
					temp,
					deflateSync(
						Buffer.concat([
							Buffer.from(`${type} ${size}\0`),
							out.subarray(eol + 1, end),
						]),
					),
				),
			);
			yield* fs(() => rename(temp, loosePath(store, id)));
			at = end + 1;
		}
	});

/**
 * Copies into the store, loose, the objects `rev` reaches that it only borrows and that
 * the folder's HEAD tree does not hold, so a `git gc` in the repository cannot take a kept
 * tree's files (82tn.54). HEAD's objects stay borrowed: its reflog keeps them through a gc.
 * Loose copies count in `keptBytes` and are pruned once no kept ref holds them.
 */
const own = (t: Timeline, directory: string, store: string, rev: string) =>
	Effect.gen(function* () {
		const head = yield* t
			.run(directory, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"])
			.pipe(
				Effect.map(({ stdout }) => stdout.trim()),
				Effect.orElseSucceed(() => ""),
			);
		const reached = (yield* t.git(
			store,
			["rev-list", "--objects", "--no-object-names", "--stdin"],
			{ input: `${rev}\n${head === "" ? "" : `^${head}\n`}` },
		)).stdout.match(/^\w+/gm);
		const borrowed: string[] = [];
		for (const id of reached ?? [])
			if (!(yield* exists(loosePath(store, id)))) borrowed.push(id);
		if (borrowed.length > 0) yield* copyObjects(t, store, borrowed);
	});

/** The folder's paths (folder-relative) that differ between two trees; submodules excepted. */
const diff = (
	t: Timeline,
	store: string,
	prefix: string,
	from: string,
	to: string,
) =>
	t
		.git(store, [
			"diff-tree",
			"-r",
			"-z",
			"--raw",
			"--no-renames",
			...(prefix === "" ? [] : [`--relative=${prefix}`]),
			from,
			to,
		])
		.pipe(
			Effect.map(({ stdout }) =>
				parseRaw(stdout).filter(
					({ before, after }) =>
						before?.mode !== "160000" && after?.mode !== "160000",
				),
			),
		);

/**
 * A fresh snapshot against a move from `from` to `to`: the planned paths
 * still as planned are written, those already at `to` are skipped, and any
 * other planned path changed since the plan.
 */
const classify = (t: Timeline, directory: string, from: string, to: string) =>
	Effect.gen(function* () {
		const now = yield* take(t, directory);
		const [planned, pending, moved] = yield* Effect.all(
			[
				diff(t, now.store, now.prefix, from, to),
				diff(t, now.store, now.prefix, now.worktree, to),
				diff(t, now.store, now.prefix, now.worktree, from),
			],
			{ concurrency: "unbounded" },
		);
		const plannedPaths = new Set(planned.map(({ path }) => path));
		const movedPaths = new Set(moved.map(({ path }) => path));
		const changes = pending.filter(({ path }) => plannedPaths.has(path));
		return {
			now,
			writes: changes.filter(({ path }) => !movedPaths.has(path)),
			conflicts: changes
				.filter(({ path }) => movedPaths.has(path))
				.map(({ path }) => path),
		};
	});

/** Writes folder-relative paths as `tree` holds them, through an index of its own. */
const checkout = (
	t: Timeline,
	directory: string,
	store: string,
	tree: string,
	paths: readonly string[],
) =>
	paths.length === 0
		? Effect.void
		: Effect.suspend(() => {
				const index = join(store, `restore-${randomUUID()}.index`);
				const env = {
					GIT_INDEX_FILE: index,
					GIT_OBJECT_DIRECTORY: join(store, "objects"),
				};
				return t.run(directory, ["read-tree", tree], { env }).pipe(
					Effect.andThen(
						t.run(directory, ["checkout-index", "-f", "-z", "--stdin"], {
							env,
							input: paths.map((path) => `${path}\0`).join(""),
						}),
					),
					Effect.ensuring(Effect.promise(() => rm(index, { force: true }))),
				);
			});

const deletes = (writes: readonly Change[]) =>
	writes.filter(({ after }) => after === null).map(({ path }) => path);

const updates = (writes: readonly Change[]) =>
	writes.filter(({ after }) => after !== null).map(({ path }) => path);

/** Deletes, then writes, the paths that move the folder to `to`. */
const apply = (
	t: Timeline,
	directory: string,
	store: string,
	to: string,
	writes: readonly Change[],
) =>
	remove(directory, deletes(writes)).pipe(
		Effect.andThen(checkout(t, directory, store, to, updates(writes))),
	);

/** Moves the folder's paths still at `from` to `to`, leaving any other change be. */
const putBack = (t: Timeline, directory: string, from: string, to: string) =>
	Effect.gen(function* () {
		if (!(yield* present(directory))) return;
		const { now, writes } = yield* classify(t, directory, from, to);
		yield* apply(t, directory, now.store, to, writes);
	});

const unpin = (t: Timeline, runId: string, live: LiveRun) =>
	Effect.forEach(live.directories, (directory, index) => {
		const start = live.starts.get(directory);
		return start && "store" in start
			? t
					.git(start.store, ["update-ref", "-d", `${PINS}${runId}/${index}`])
					.pipe(Effect.ignore)
			: Effect.void;
	});

const drop = (t: Timeline, runId: string) =>
	Effect.gen(function* () {
		const live = t.runs.get(runId);
		if (!live) return;
		yield* unpin(t, runId, live);
		t.runs.delete(runId);
		yield* Deferred.succeed(live.done, undefined);
	});

const newRun = (sessionId: string, directories: readonly string[]) =>
	Effect.map(
		Deferred.make<void>(),
		(done): LiveRun => ({
			sessionId,
			directories,
			starts: new Map(),
			shared: new Set(),
			done,
			ended: false,
		}),
	);

/** The run's capture, saved in its session's store; a capture the store cannot save still says why each folder is missing. */
const saveCapture = (
	t: Timeline,
	runId: string,
	live: LiveRun,
	ends: readonly End[],
) =>
	Effect.gen(function* () {
		const store = yield* openSessionStore(
			t.run,
			t.root,
			sessionStore(t.root, live.sessionId),
			live,
		);
		const capture = {
			runId,
			folders: yield* Effect.forEach(
				ends,
				([directory, end]) => captureFolder(t.git, live, store, directory, end),
				{ concurrency: "unbounded" },
			),
		};
		yield* commitCapture(t.git, store, capture);
		return capture;
	}).pipe(
		Effect.catch((error) =>
			Effect.succeed({
				runId,
				folders: live.directories.map((directory) => ({
					directory,
					...gapOf(error),
					message: `Saving the capture failed: ${error.message}`,
				})),
			}),
		),
	);

/**
 * The end pin (its parent the start pin) outlives the run as the folder's
 * checkpoint, for head moves with files.
 */
const keepCheckpoint = (
	t: Timeline,
	runId: string,
	live: LiveRun,
	directory: string,
	index: number,
) => {
	const start = live.starts.get(directory);
	const ref = checkpointRef(live.sessionId, runId, directory);
	return start && "store" in start
		? t.git(start.store, ["update-ref", ref, `${PINS}${runId}/${index}`]).pipe(
				Effect.andThen(own(t, directory, start.store, ref)),
				Effect.catch((error) =>
					Effect.logWarning("Checkpoint not kept whole", {
						directory,
						error,
					}),
				),
			)
		: Effect.void;
};

/** Copies the run's changes into its session's store and records them. */
const capture = <E>(
	t: Timeline,
	runId: string,
	live: LiveRun,
	ends: readonly End[],
	record: (
		sessionId: string,
		capture: RunChangesCaptured,
	) => Effect.Effect<void, E>,
) =>
	lockFor(t.sessionLocks, live.sessionId).withPermits(1)(
		Effect.gen(function* () {
			// Forgotten while its end checkpoint was taken.
			if (!t.runs.has(runId)) return;
			const saved = yield* saveCapture(t, runId, live, ends);
			yield* Effect.forEach(
				live.directories,
				(directory, index) => keepCheckpoint(t, runId, live, directory, index),
				{ concurrency: "unbounded", discard: true },
			);
			yield* record(live.sessionId, saved);
		}),
	);

const finish =
	(t: Timeline, runId: string) =>
	<E>(effect: Effect.Effect<void, E>) =>
		effect.pipe(
			// A shutdown keeps the run's pins, so the next start finishes its capture.
			Effect.onExit((exit) =>
				Exit.isFailure(exit) && Failure.isInterrupted(exit.cause)
					? Effect.void
					: drop(t, runId),
			),
			Effect.catchCause((cause) =>
				Effect.logWarning("Run capture failed", { runId, cause }),
			),
		);

const runsIn = (t: Timeline, directory: string) =>
	Effect.sync(() =>
		[...t.runs]
			.filter(([, live]) => live.directories.includes(directory))
			.map(([runId, { sessionId }]) => ({ sessionId, runId })),
	);

const checkpoint = (
	t: Timeline,
	sessionId: string,
	runId: string,
	directory: string,
) =>
	Effect.gen(function* () {
		const { store, prefix } = yield* resolveRepository(t, directory);
		// A pin without a parent is a start whose end was never pinned.
		const kept = yield* readKept(
			t,
			store,
			checkpointRef(sessionId, runId, directory),
		);
		return kept && { store, prefix, start: kept.parent, end: kept.tree };
	});

const changeKind = ({ before, after }: Change) =>
	before === null
		? ("added" as const)
		: after === null
			? ("deleted" as const)
			: ("modified" as const);

const plan = (t: Timeline, directory: string, to: string) =>
	Effect.gen(function* () {
		if (!(yield* present(directory)))
			return yield* new FolderRestoreRefused({
				reason: "folder_missing",
				directory,
				paths: [],
			});
		const now = yield* take(t, directory);
		const changes = yield* diff(t, now.store, now.prefix, now.worktree, to);
		return {
			from: now.worktree,
			key: createHash("sha256")
				.update(
					JSON.stringify(
						changes.map(({ path, before, after }) => [path, before, after]),
					),
				)
				.digest("hex"),
			changes: changes.map((change) => ({
				path: change.path,
				change: changeKind(change),
			})),
		};
	});

/** A folder of a restore, checked before any is written. */
const checkRestore = (
	t: Timeline,
	sessionId: string,
	moveId: string,
	folder: RestoreFolder,
) =>
	Effect.gen(function* () {
		const { directory, from, to } = folder;
		if (!(yield* present(directory)))
			return yield* new FolderRestoreRefused({
				reason: "folder_missing",
				directory,
				paths: [],
			});
		const { now, writes, conflicts } = yield* classify(t, directory, from, to);
		if (conflicts.length > 0)
			return yield* new FolderRestoreRefused({
				reason: "changed",
				directory,
				paths: conflicts,
			});
		return {
			folder,
			now,
			writes,
			ref: receiptRef(sessionId, moveId, directory),
		};
	});

type CheckedRestore = Effect.Success<ReturnType<typeof checkRestore>>;

/** Puts back each receipted folder, and drops its receipt. */
const rollBack = (t: Timeline, receipted: readonly CheckedRestore[]) =>
	Effect.forEach(
		receipted,
		({ folder, now, ref }) =>
			putBack(t, folder.directory, folder.to, now.worktree).pipe(
				Effect.andThen(t.git(now.store, ["update-ref", "-d", ref])),
				Effect.catch((error) =>
					Effect.logWarning("Restore not rolled back", {
						directory: folder.directory,
						error,
					}),
				),
			),
		{ discard: true },
	);

/** Receipts, then deletes, then writes every checked folder, then journals the move. */
const writeRestore = <A, E, R>(
	t: Timeline,
	sessionId: string,
	moveId: string,
	checked: readonly CheckedRestore[],
	journal: Effect.Effect<A, E, R>,
) => {
	const receipted: CheckedRestore[] = [];
	return Effect.gen(function* () {
		for (const entry of checked) {
			yield* keep(
				t,
				entry.now.store,
				entry.ref,
				entry.now.worktree,
				entry.folder.to,
				JSON.stringify({
					sessionId,
					moveId,
					directory: entry.folder.directory,
				} satisfies typeof Receipt.Type),
			);
			receipted.push(entry);
			yield* own(t, entry.folder.directory, entry.now.store, entry.ref).pipe(
				Effect.catch((error) =>
					Effect.logWarning("Receipt not kept whole", { error }),
				),
			);
		}
		yield* pause("receipt");
		for (const { folder, writes } of checked)
			yield* remove(folder.directory, deletes(writes));
		yield* pause("deleted");
		for (const { folder, now, writes } of checked)
			yield* checkout(
				t,
				folder.directory,
				now.store,
				folder.to,
				updates(writes),
			);
		yield* pause("written");
		return yield* journal;
	}).pipe(Effect.tapError(() => rollBack(t, receipted)));
};

const restore = <A, E, R>(
	t: Timeline,
	{
		sessionId,
		moveId,
		folders,
		guard,
		journal,
	}: {
		readonly sessionId: string;
		readonly moveId: string;
		readonly folders: readonly RestoreFolder[];
		readonly guard: Effect.Effect<void, E, R>;
		readonly journal: Effect.Effect<A, E, R>;
	},
) => {
	const applyMove = Effect.gen(function* () {
		yield* guard;
		const checked = yield* Effect.forEach(folders, (folder) =>
			checkRestore(t, sessionId, moveId, folder),
		);
		return yield* writeRestore(t, sessionId, moveId, checked, journal);
	});
	// Sorted, so two restores sharing folders take their locks in one order.
	return [...new Set(folders.map(({ directory }) => directory))]
		.sort()
		.reduceRight(
			(locked, directory) =>
				lockFor(t.folderLocks, directory).withPermits(1)(locked),
			lockFor(t.sessionLocks, sessionId).withPermits(1)(applyMove),
		);
};

const materialize = (t: Timeline, directory: string, to: string) =>
	lockFor(t.folderLocks, directory).withPermits(1)(
		Effect.gen(function* () {
			const now = yield* take(t, directory);
			const writes = yield* diff(t, now.store, now.prefix, now.worktree, to);
			yield* apply(t, directory, now.store, to, writes);
			const written = (yield* take(t, directory)).worktree;
			yield* pause("materialized");
			return written;
		}),
	);

const receipt = (
	t: Timeline,
	sessionId: string,
	moveId: string,
	directory: string,
) =>
	Effect.gen(function* () {
		const { store } = yield* resolveRepository(t, directory);
		const kept = yield* readKept(
			t,
			store,
			receiptRef(sessionId, moveId, directory),
		);
		return kept && { store, before: kept.tree, target: kept.parent };
	});

/** Puts a receipt's folder back as its move found it, and drops the receipt. */
const undoReceipt = (
	t: Timeline,
	store: string,
	ref: string,
	directory: string,
) =>
	Effect.gen(function* () {
		const kept = yield* readKept(t, store, ref);
		if (kept) yield* putBack(t, directory, kept.parent, kept.tree);
		yield* t.git(store, ["update-ref", "-d", ref]);
	}).pipe(
		lockFor(t.folderLocks, directory).withPermits(1),
		Effect.catch((error) =>
			Effect.logWarning("Unjournalled restore not rolled back", {
				directory,
				error,
			}),
		),
	);

const recoverStoreRestores = <E, R>(
	t: Timeline,
	store: string,
	journalled: (
		sessionId: string,
		moveId: string,
	) => Effect.Effect<boolean, E, R>,
) =>
	Effect.gen(function* () {
		for (const line of yield* listRefs(
			t,
			store,
			"%(refname)%00%(contents:subject)",
			KEPT,
		)) {
			const [ref = "", subject = ""] = line.split("\0");
			const found = ref.includes("/receipts/")
				? decodeReceipt(subject)
				: Option.none();
			if (Option.isNone(found)) continue;
			const { sessionId, moveId, directory } = found.value;
			// A journalled move was applied whole; its receipt stays for undo.
			if (!(yield* journalled(sessionId, moveId)))
				yield* undoReceipt(t, store, ref, directory);
		}
	});

const recoverRestores = <E, R>(
	t: Timeline,
	journalled: (
		sessionId: string,
		moveId: string,
	) => Effect.Effect<boolean, E, R>,
) =>
	Effect.gen(function* () {
		for (const store of yield* listStores(t.root))
			yield* recoverStoreRestores(t, store, journalled);
	});

const runStarted = (
	t: Timeline,
	{
		sessionId,
		runId,
		directories,
	}: Parameters<FolderTimeline["Service"]["runStarted"]>[0],
) =>
	Effect.gen(function* () {
		// A retried send keeps its first checkpoint.
		if (t.runs.has(runId)) return;
		const live = yield* newRun(sessionId, directories);
		markShared(t.runs.values(), live);
		t.runs.set(runId, live);
		yield* Effect.forEach(
			directories,
			(directory, index) =>
				lockFor(t.folderLocks, directory).withPermits(1)(
					checkpointStart(
						{ git: t.git, snapshot: (folder) => snapshot(t, folder) },
						runId,
						live,
						directory,
						index,
					),
				),
			{ concurrency: "unbounded", discard: true },
		);
	});

/** Pinned beside its start, so a restart captures the folder as the run left it. */
const pinEnd = (
	t: Timeline,
	runId: string,
	live: LiveRun,
	[directory, end]: End,
	index: number,
) => {
	const start = live.starts.get(directory);
	if (!start || !("store" in start) || Result.isFailure(end))
		return Effect.void;
	const ref = `${PINS}${runId}/${index}`;
	return pin(
		t.git,
		start.store,
		ref,
		end.success.worktree,
		{
			sessionId: live.sessionId,
			directories: live.directories,
			prefix: start.prefix,
			end: { start: start.worktree, shared: live.shared.has(directory) },
		},
		["-p", ref],
	).pipe(Effect.ignore);
};

const runEnded = <E>(
	t: Timeline,
	runId: string,
	record: (
		sessionId: string,
		capture: RunChangesCaptured,
	) => Effect.Effect<void, E>,
) =>
	Effect.gen(function* () {
		const live = t.runs.get(runId);
		if (!live) return;
		live.ended = true;
		// The end checkpoint is taken now; only writing the session's store waits.
		const ends = yield* Effect.forEach(
			live.directories,
			(directory) =>
				Effect.result(snapshot(t, directory)).pipe(
					Effect.map((end): End => [directory, end]),
				),
			{ concurrency: "unbounded" },
		);
		yield* Effect.forEach(
			ends,
			(end, index) => pinEnd(t, runId, live, end, index),
			{
				concurrency: "unbounded",
				discard: true,
			},
		);
		yield* capture(t, runId, live, ends, record);
	}).pipe(finish(t, runId));

/** A run a restart left pinned, and the end checkpoints it pinned. */
interface PinnedRun {
	readonly live: LiveRun;
	readonly ends: Map<string, End[1]>;
}

/** A pin's run, folder and subject; none for a bare tree the old code pinned (collect drops those). */
const readPin = (ref: string, subject: string) => {
	const slash = ref.lastIndexOf("/");
	return Option.flatMap(decodePin(subject), (content) => {
		const directory = content.directories[Number(ref.slice(slash + 1))];
		return directory === undefined
			? Option.none()
			: Option.some({
					runId: ref.slice(PINS.length, slash),
					directory,
					content,
				});
	});
};

/** Adds one pin's start, and its end once pinned, to the run it belongs to. */
const addPin = (pinned: Map<string, PinnedRun>, store: string, line: string) =>
	Effect.gen(function* () {
		const [ref = "", tree = "", subject = ""] = line.split("\0");
		const found = readPin(ref, subject);
		if (Option.isNone(found)) return;
		const { runId, directory, content } = found.value;
		const { sessionId, directories, prefix, end } = content;
		const known = pinned.get(runId) ?? {
			live: yield* newRun(sessionId, directories),
			ends: new Map(),
		};
		pinned.set(runId, known);
		const start = end?.start ?? tree;
		known.live.starts.set(directory, {
			store,
			prefix,
			index: start,
			worktree: start,
		});
		if (!end) return;
		known.ends.set(
			directory,
			Result.succeed({ store, prefix, index: tree, worktree: tree }),
		);
		if (end.shared) known.live.shared.add(directory);
	});

/** Every run a restart left pinned, across the repository stores. */
const readPins = (t: Timeline) =>
	Effect.gen(function* () {
		const pinned = new Map<string, PinnedRun>();
		for (const store of yield* listStores(t.root))
			for (const line of yield* listRefs(
				t,
				store,
				"%(refname)%00%(tree)%00%(contents:subject)",
				PINS,
			))
				yield* addPin(pinned, store, line);
		return pinned;
	});

/** Each folder's end checkpoint; one the restart lost records a gap. */
const endsOf = ({ live, ends }: PinnedRun) =>
	live.directories.map(
		(directory): End => [
			directory,
			ends.get(directory) ??
				Result.fail(
					new FolderTimelineError({
						reason: "failed",
						message: "The daemon restarted before the run's end checkpoint",
					}),
				),
		],
	);

const recover = <E>(
	t: Timeline,
	owed: (
		sessionId: string,
		runId: string,
	) => Effect.Effect<"ended" | "running" | "done">,
	record: (
		sessionId: string,
		capture: RunChangesCaptured,
	) => Effect.Effect<void, E>,
) =>
	Effect.gen(function* () {
		const owing: [string, PinnedRun][] = [];
		for (const [runId, pinnedRun] of yield* readPins(t)) {
			const { live } = pinnedRun;
			const fate = yield* owed(live.sessionId, runId);
			if (fate === "running") markShared(t.runs.values(), live);
			live.ended = fate !== "running";
			t.runs.set(runId, live);
			if (fate === "done") yield* drop(t, runId);
			if (fate === "ended") owing.push([runId, pinnedRun]);
		}
		for (const [runId, pinnedRun] of owing)
			yield* capture(t, runId, pinnedRun.live, endsOf(pinnedRun), record).pipe(
				finish(t, runId),
				Effect.forkIn(t.scope),
			);
	});

const settled = (t: Timeline, runId: string) =>
	Effect.gen(function* () {
		const live = t.runs.get(runId);
		if (live) yield* Deferred.await(live.done);
	});

const forget = (t: Timeline, sessionId: string) =>
	Effect.gen(function* () {
		for (const [runId, live] of [...t.runs])
			if (live.sessionId === sessionId) yield* drop(t, runId);
		yield* lockFor(t.sessionLocks, sessionId).withPermits(1)(
			fs(() =>
				rm(sessionStore(t.root, sessionId), { recursive: true, force: true }),
			).pipe(Effect.ignore, Effect.andThen(dropKept(t, sessionId))),
		);
		t.sessionLocks.delete(sessionId);
	});

const evict = <E, R>(
	t: Timeline,
	sessionId: string,
	append: Effect.Effect<boolean, E, R>,
) =>
	lockFor(t.sessionLocks, sessionId).withPermits(1)(
		Effect.gen(function* () {
			if (!(yield* append)) return false;
			const store = sessionStore(t.root, sessionId);
			// The ref goes first: a store without it holds nothing reachable.
			yield* t
				.git(store, ["update-ref", "-d", SESSION_REF])
				.pipe(Effect.ignore);
			yield* dropKept(t, sessionId);
			yield* fs(() => rm(store, { recursive: true, force: true })).pipe(
				Effect.catch((error) =>
					Effect.logWarning("Evicted store not removed", {
						sessionId,
						error,
					}),
				),
			);
			return true;
		}),
	);

export const makeFolderTimeline = (configDir: string) =>
	Effect.gen(function* () {
		const subprocess = yield* Subprocess;
		const run: Git = (cwd, args, options) =>
			runGit(subprocess, cwd, args, options);
		const t: Timeline = {
			root: join(configDir, "folder-timeline"),
			scope: yield* Effect.scope,
			run,
			git: (store, args, options) =>
				run(store, ["--git-dir", store, ...args], options),
			repositories: new Map(),
			inFlight: new Map(),
			touched: new Map(),
			creating: yield* Semaphore.make(1),
			swept: false,
			runs: new Map(),
			sessionLocks: new Map(),
			folderLocks: new Map(),
		};

		yield* Effect.sleep(COLLECT_INTERVAL_MS).pipe(
			Effect.andThen(collect(t, GRACE_MS)),
			Effect.forever,
			Effect.provideService(SubprocessPriority, "background"),
			Effect.forkScoped,
		);

		return {
			snapshot: (directory, paths?) => snapshot(t, directory, paths),
			git: t.git,
			folderGit: (directory, args) => run(directory, args),
			collect: (graceMs) => collect(t, graceMs),
			sessionStore: (sessionId) => sessionStore(t.root, sessionId),
			runsIn: (directory) => runsIn(t, directory),
			checkpoint: (sessionId, runId, directory) =>
				checkpoint(t, sessionId, runId, directory),
			plan: (directory, to) => plan(t, directory, to),
			restore: (move) => restore(t, move),
			materialize: (directory, to) => materialize(t, directory, to),
			receipt: (sessionId, moveId, directory) =>
				receipt(t, sessionId, moveId, directory),
			recoverRestores: (journalled) => recoverRestores(t, journalled),
			runStarted: (started) => runStarted(t, started),
			runJoined: (runId) => drop(t, runId),
			runEnded: (runId, record) => runEnded(t, runId, record),
			recover: (owed, record) => recover(t, owed, record),
			settled: (runId) => settled(t, runId),
			forget: (sessionId) => forget(t, sessionId),
			storeBytes: (sessionId) =>
				Effect.zipWith(
					Effect.promise(() => bytesUnder(sessionStore(t.root, sessionId))),
					keptBytes(t, sessionId),
					(store, kept) => store + kept,
				),
			diskUse: Effect.zipWith(
				Effect.promise(() => bytesUnder(join(t.root, "sessions"))),
				keptBytes(t),
				(sessions, kept) => sessions + kept,
			),
			evict: (sessionId, append) => evict(t, sessionId, append),
		} satisfies FolderTimeline["Service"];
	});
