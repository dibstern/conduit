/**
 * Installs the pinned chrome-headless-shell under <configDir>/page-browser/:
 *
 *   install.lock/<pid>-<uuid>        the one installer for this config directory
 *   <version>/                       an installed version, renamed into place whole
 *   <version>/.in-use/<pid>-<uuid>   one lease per browser running from it
 *   .download-*, .extract-*          one attempt's untrusted download and unpacked tree
 *
 * An attempt runs under the lock: download into a new temporary directory,
 * check size and SHA-256 against the pin, unpack through the zip guard into
 * another, rename that to <version>/, then remove older versions no live
 * process leases. A killed attempt leaves its temporaries and lock behind; the
 * next installer takes a dead owner's lock at once and clears them.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	mkdir,
	mkdtemp,
	open,
	readdir,
	rename,
	rm,
	rmdir,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
	type Cause,
	Clock,
	Data,
	Effect,
	FiberHandle,
	Layer,
	Option,
	Ref,
	Schema,
	Semaphore,
	Stream,
	SubscriptionRef,
} from "effect";
import {
	PAGE_BROWSER_ARCHIVE_LIMITS,
	PAGE_BROWSER_DOWNLOAD_TIMEOUT_MS,
	PAGE_BROWSER_INSTALL_LOCK_HEARTBEAT_MS,
	PAGE_BROWSER_INSTALL_LOCK_POLL_MS,
	PAGE_BROWSER_INSTALL_LOCK_STALE_MS,
	PAGE_BROWSER_INSTALL_RETRY_DELAYS_MS,
	PAGE_INSTALL_WAIT_MS,
} from "../../../contracts/page-constants.js";
import {
	firstFailure,
	isInterruptedOnly,
	renderCause,
} from "../../../effect/failure-classification.js";
import { formatErrorDetail } from "../../../errors.js";
import { isProcessAlive } from "../../../instance/managed-opencode-process.js";
import {
	archiveUrl,
	CHROME_FOR_TESTING_DOWNLOADS,
	chromeForTestingPlatform,
	executableInArchive,
} from "../../../page-browser/chrome-for-testing.js";
import { CHROME_HEADLESS_SHELL } from "../../../page-browser/chrome-headless-shell-pin.js";
import { extractZip } from "../../../page-browser/zip-guard.js";
import { DaemonSettings } from "../Services/daemon-settings.js";
import {
	PageBrowserInstall,
	type PageBrowserPin,
	type PageBrowserStatus,
	PageBrowserUnavailable,
} from "../Services/page-browser-install.js";

class InstallFailed extends Data.TaggedError("InstallFailed")<{
	readonly reason: string;
}> {}

export interface PageBrowserInstallOptions {
	readonly pin?: PageBrowserPin;
	/** Base URL laid out like Chrome for Testing's, for a mirror. */
	readonly downloadBase?: string;
	readonly platform?: NodeJS.Platform;
	readonly arch?: NodeJS.Architecture;
	/**
	 * Install whenever settings allow (default true).
	 * Off, only `acquire` starts an install.
	 */
	readonly autoInstall?: boolean;
	/** The wait before each automatic retry. */
	readonly retryDelaysMs?: ReadonlyArray<number>;
}

const OFF: PageBrowserStatus = { state: "off" };
const NOT_INSTALLED: PageBrowserStatus = { state: "not-installed" };
/** Page tools off, or a browser path in place of the download. */
const downloadRuledOut = (config: DaemonSettings) =>
	config.pageTools === false || config.pageBrowserPath !== undefined;
/** The follower reacts only to the settings the page browser reads. */
const samePageBrowserSettings = (left: DaemonSettings, right: DaemonSettings) =>
	left.pageTools === right.pageTools &&
	left.pageBrowserPath === right.pageBrowserPath;
/** A follower failure is logged; the follower keeps running. */
const logFollowFailure = (cause: Cause.Cause<unknown>) =>
	isInterruptedOnly(cause)
		? Effect.failCause(cause)
		: Effect.logError("Could not follow page browser settings", cause);

const VERSION_NAME = /^\d+(\.\d+)*$/;
const LOCK = "install.lock";
const IN_USE = ".in-use";

const errorCode = (error: unknown) =>
	error instanceof Error && "code" in error ? error.code : undefined;
const ignoreCodes =
	(...codes: string[]) =>
	(error: unknown) => {
		if (!codes.includes(String(errorCode(error)))) throw error;
	};
/** Markers are "<pid>-<uuid>". */
const ownerAlive = (marker: string) =>
	isProcessAlive(Number.parseInt(marker, 10));
const newMarker = () => `${process.pid}-${randomUUID()}`;

const fsStep = <A>(what: string, run: () => Promise<A>) =>
	Effect.tryPromise({
		try: run,
		catch: (cause) =>
			new InstallFailed({ reason: `${what}: ${formatErrorDetail(cause)}` }),
	});

const isExecutableFile = (path: string) =>
	Effect.promise(async () => {
		try {
			if (!(await stat(path)).isFile()) return false;
			if (process.platform !== "win32") await access(path, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	});

// ─── Lock ────────────────────────────────────────────────────────────────────
// A directory holding its owner's marker, renamed into place whole so it is
// never seen without one. Only the marker that was judged stale is removed
// before the directory, so a lock someone else has just taken survives.

/** One try: our marker when taken, undefined while someone else holds it. */
const takeLock = async (root: string): Promise<string | undefined> => {
	const marker = newMarker();
	const candidate = join(root, `.lock-${randomUUID()}`);
	await mkdir(candidate);
	await writeFile(join(candidate, marker), "");
	try {
		await rename(candidate, join(root, LOCK));
		return marker;
	} catch (error) {
		await rm(candidate, { recursive: true, force: true });
		ignoreCodes("ENOTEMPTY", "EEXIST", "EPERM")(error);
		return undefined;
	}
};

const lockOwner = async (root: string) => {
	const lock = join(root, LOCK);
	try {
		const [marker] = await readdir(lock);
		// Empty: the owner died between removing its marker and the directory.
		if (marker === undefined) return { marker, stale: true };
		const { mtimeMs } = await stat(join(lock, marker));
		const silent = Date.now() - mtimeMs > PAGE_BROWSER_INSTALL_LOCK_STALE_MS;
		return { marker, stale: silent || !ownerAlive(marker) };
	} catch (error) {
		ignoreCodes("ENOENT")(error);
		return undefined;
	}
};

const releaseLock = async (root: string, marker: string | undefined) => {
	if (marker !== undefined) await rm(join(root, LOCK, marker), { force: true });
	await rmdir(join(root, LOCK)).catch(
		ignoreCodes("ENOENT", "ENOTEMPTY", "EEXIST"),
	);
};

// ─── Directory upkeep ────────────────────────────────────────────────────────

/** Under the lock: remove what killed attempts left behind. */
const clearLeftovers = async (root: string, versionDir: string) => {
	for (const name of await readdir(root)) {
		const path = join(root, name);
		if (name.startsWith(".download-") || name.startsWith(".extract-"))
			await rm(path, { recursive: true, force: true });
		else if (name.startsWith(".lock-")) {
			const [marker] = await readdir(path).catch(() => []);
			if (marker !== undefined && !ownerAlive(marker))
				await rm(path, { recursive: true, force: true });
		}
	}
	// No executable, so nothing runs from it: a damaged install.
	await rm(versionDir, { recursive: true, force: true });
};

const leased = async (dir: string) =>
	(await readdir(join(dir, IN_USE)).catch(() => [])).some(ownerAlive);

/**
 * Under the lock, after an install: remove every other version unless a live
 * process leases it. A leased version stays where it is. Any other is renamed
 * aside before its leases are counted again, so no lease can be taken while
 * they are counted.
 */
const pruneOtherVersions = async (root: string, keep: string) => {
	for (const name of await readdir(root)) {
		const parked = name.startsWith(".prune-");
		if (name === keep || !(parked || VERSION_NAME.test(name))) continue;
		if (!parked && (await leased(join(root, name)))) continue;
		const path = parked
			? join(root, name)
			: join(root, `.prune-${randomUUID()}`);
		if (!parked) {
			try {
				await rename(join(root, name), path);
			} catch (error) {
				ignoreCodes("ENOENT")(error);
				continue;
			}
		}
		if (!(await leased(path))) {
			await rm(path, { recursive: true, force: true });
			continue;
		}
		// Leased just before it moved. If it cannot go back, a later install looks again.
		if (!parked) await rename(path, join(root, name)).catch(() => undefined);
	}
};

// ─── Layer ───────────────────────────────────────────────────────────────────

export const makePageBrowserInstallLive = (
	configDir: string,
	options: PageBrowserInstallOptions = {},
) =>
	Layer.effect(
		PageBrowserInstall,
		Effect.gen(function* () {
			const daemonSettings = yield* DaemonSettings;
			const pin: PageBrowserPin = options.pin ?? CHROME_HEADLESS_SHELL;
			const host = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
			const platform = chromeForTestingPlatform(
				options.platform ?? process.platform,
				options.arch ?? process.arch,
			);
			const archive =
				platform === undefined ? undefined : pin.archives[platform];
			const root = join(configDir, "page-browser");
			const versionDir = join(root, pin.version);
			const executable =
				platform === undefined
					? undefined
					: join(versionDir, ...executableInArchive(platform).split("/"));
			const ready: PageBrowserStatus = {
				state: "ready",
				version: pin.version,
				executable: executable ?? "",
			};

			const installed =
				executable === undefined
					? Effect.succeed(false)
					: isExecutableFile(executable);
			const state = yield* SubscriptionRef.make<PageBrowserStatus>(
				(yield* installed) ? ready : NOT_INSTALLED,
			);
			const setState = (next: PageBrowserStatus) =>
				SubscriptionRef.set(state, next);
			/** Why the last launch could not start, shown while that executable is in use. */
			const startFailure = yield* Ref.make<
				{ readonly executable: string; readonly reason: string } | undefined
			>(undefined);
			const publish = SubscriptionRef.update(state, (current) => current);
			const jobs = yield* FiberHandle.make<void>();
			// Starting, stopping and restarting the job happen one at a time.
			const transitions = yield* Semaphore.make(1);

			const waitForLock = Effect.gen(function* () {
				let announced = false;
				for (;;) {
					const marker = yield* Effect.uninterruptible(
						fsStep("could not take the install lock", () =>
							takeLock(root),
						).pipe(
							Effect.tap((taken) =>
								taken === undefined
									? Effect.void
									: Effect.addFinalizer(() =>
											Effect.ignore(
												Effect.tryPromise(() => releaseLock(root, taken)),
											),
										),
							),
						),
					);
					if (marker !== undefined) return marker;
					const owner = yield* fsStep("could not read the install lock", () =>
						lockOwner(root),
					);
					if (owner === undefined) continue;
					if (owner.stale) {
						yield* fsStep("could not take over a stale install lock", () =>
							releaseLock(root, owner.marker),
						);
						continue;
					}
					if (!announced) {
						announced = true;
						yield* setState({ state: "waiting" });
					}
					yield* Effect.sleep(PAGE_BROWSER_INSTALL_LOCK_POLL_MS);
				}
			});

			// A hung installer loses its lock to the next one; this notices and stops.
			const heartbeat = (marker: string) =>
				Effect.sleep(PAGE_BROWSER_INSTALL_LOCK_HEARTBEAT_MS).pipe(
					Effect.andThen(
						fsStep("lost the install lock", () => {
							const now = new Date();
							return utimes(join(root, LOCK, marker), now, now);
						}),
					),
					Effect.forever,
				);

			const tempDir = (prefix: string) =>
				Effect.acquireRelease(
					fsStep("could not create a temporary directory", () =>
						mkdtemp(join(root, prefix)),
					),
					(dir) =>
						Effect.ignore(
							Effect.tryPromise(() =>
								rm(dir, { recursive: true, force: true }),
							),
						),
				);

			const download = (
				url: string,
				expected: { readonly bytes: number; readonly sha256: string },
				file: string,
			) =>
				Effect.gen(function* () {
					const response = yield* Effect.tryPromise({
						try: (signal) => fetch(url, { signal }),
						catch: (cause) =>
							new InstallFailed({
								reason: `could not download ${url}: ${formatErrorDetail(cause)}`,
							}),
					});
					const body = response.body;
					if (!response.ok || body === null)
						return yield* new InstallFailed({
							reason: `download of ${url} failed with HTTP ${response.status}`,
						});
					const length = response.headers.get("content-length");
					if (
						length !== null &&
						!response.headers.has("content-encoding") &&
						Number(length) !== expected.bytes
					)
						return yield* new InstallFailed({
							reason: `the server offers ${length} bytes; the pinned archive is ${expected.bytes}`,
						});
					const handle = yield* Effect.acquireRelease(
						fsStep("could not create the download file", () =>
							open(file, "wx"),
						),
						(opened) => Effect.ignore(Effect.tryPromise(() => opened.close())),
					);
					const hash = createHash("sha256");
					let received = 0;
					let reportedPercent = -1;
					yield* Stream.fromReadableStream({
						evaluate: () => body,
						onError: (cause) =>
							new InstallFailed({
								reason: `the download broke off after ${received} of ${expected.bytes} bytes: ${formatErrorDetail(cause)}`,
							}),
					}).pipe(
						Stream.runForEach((chunk) =>
							Effect.gen(function* () {
								received += chunk.length;
								if (received > expected.bytes)
									return yield* new InstallFailed({
										reason: `the download is larger than the pinned ${expected.bytes} bytes`,
									});
								hash.update(chunk);
								yield* fsStep("could not write the download", () =>
									handle.writeFile(chunk),
								);
								const percent = Math.floor((received * 100) / expected.bytes);
								if (percent === reportedPercent) return;
								reportedPercent = percent;
								yield* setState({
									state: "downloading",
									receivedBytes: received,
									totalBytes: expected.bytes,
								});
							}),
						),
					);
					if (received !== expected.bytes)
						return yield* new InstallFailed({
							reason: `the download ended after ${received} of ${expected.bytes} bytes`,
						});
					if (hash.digest("hex") !== expected.sha256)
						return yield* new InstallFailed({
							reason: "the download does not match the pinned SHA-256",
						});
				}).pipe(
					Effect.scoped,
					Effect.timeoutOrElse({
						duration: PAGE_BROWSER_DOWNLOAD_TIMEOUT_MS,
						orElse: () =>
							Effect.fail(
								new InstallFailed({
									reason: `the download took longer than ${PAGE_BROWSER_DOWNLOAD_TIMEOUT_MS / 60_000} minutes`,
								}),
							),
					}),
				);

			const attempt = (
				cftPlatform: string,
				expected: { readonly bytes: number; readonly sha256: string },
			) =>
				Effect.gen(function* () {
					yield* fsStep("could not create the browser directory", () =>
						mkdir(root, { recursive: true }),
					);
					const marker = yield* waitForLock;
					const work = Effect.gen(function* () {
						// Another process may have installed it while this one waited.
						if (yield* installed) return;
						yield* fsStep("could not clear an earlier attempt", () =>
							clearLeftovers(root, versionDir),
						);
						yield* setState({
							state: "downloading",
							receivedBytes: 0,
							totalBytes: expected.bytes,
						});
						const archivePath = join(
							yield* tempDir(".download-"),
							"archive.zip",
						);
						yield* download(
							archiveUrl(
								options.downloadBase ?? CHROME_FOR_TESTING_DOWNLOADS,
								pin.version,
								cftPlatform,
							),
							expected,
							archivePath,
						);
						yield* setState({ state: "unpacking" });
						const unpacked = yield* tempDir(".extract-");
						yield* extractZip(
							archivePath,
							unpacked,
							PAGE_BROWSER_ARCHIVE_LIMITS,
						).pipe(
							Effect.mapError(
								(rejected) =>
									new InstallFailed({
										reason: `the browser archive was refused: ${rejected.reason}`,
									}),
							),
						);
						const inArchive = executableInArchive(cftPlatform).split("/");
						if (!(yield* isExecutableFile(join(unpacked, ...inArchive))))
							return yield* new InstallFailed({
								reason: `the archive has no executable ${inArchive.join("/")}`,
							});
						yield* fsStep("could not prepare the browser directory", () =>
							mkdir(join(unpacked, IN_USE)),
						);
						yield* fsStep("could not move the browser into place", () =>
							rename(unpacked, versionDir),
						);
						yield* fsStep("could not remove older browser versions", () =>
							pruneOtherVersions(root, pin.version),
						).pipe(Effect.catch((failed) => Effect.logWarning(failed.reason)));
					});
					yield* Effect.raceFirst(work, heartbeat(marker));
				}).pipe(Effect.scoped);

			const job = Effect.gen(function* () {
				if (platform === undefined || archive === undefined)
					return yield* setState({
						state: "failed",
						reason: `Chrome for Testing publishes no chrome-headless-shell ${pin.version} for ${host}. Set a browser path in Daemon Settings.`,
						failures: 0,
						nextAttemptAt: null,
					});
				const delays = [
					...(options.retryDelaysMs ?? PAGE_BROWSER_INSTALL_RETRY_DELAYS_MS),
					null,
				];
				for (const [index, delay] of delays.entries()) {
					const failure = yield* attempt(platform, archive).pipe(
						Effect.as(undefined),
						Effect.catchCause((cause) =>
							isInterruptedOnly(cause)
								? Effect.failCause(cause)
								: Effect.succeed(
										Option.match(firstFailure(cause), {
											onSome: (failed) => failed.reason,
											onNone: () => renderCause(cause),
										}),
									),
						),
					);
					if (failure === undefined) return yield* setState(ready);
					const now = yield* Clock.currentTimeMillis;
					yield* setState({
						state: "failed",
						reason: failure,
						failures: index + 1,
						nextAttemptAt: delay === null ? null : now + delay,
					});
					if (delay === null) return;
					yield* Effect.sleep(delay);
				}
			});

			const view = (current: PageBrowserStatus) =>
				Effect.gen(function* () {
					const settings = yield* daemonSettings.get;
					if (settings.pageTools === false) return OFF;
					const custom = settings.pageBrowserPath;
					const failure = yield* Ref.get(startFailure);
					const inUse =
						custom ??
						(current.state === "ready" ? current.executable : undefined);
					if (failure !== undefined && failure.executable === inUse)
						return {
							state: "failed",
							reason: failure.reason,
							failures: 0,
							nextAttemptAt: null,
						} as const;
					if (custom === undefined) return current;
					const runnable = yield* isExecutableFile(custom);
					return { state: "custom", executable: custom, runnable } as const;
				});

			const recordLaunch = (executable: string, failure: string | undefined) =>
				Effect.gen(function* () {
					const next =
						failure === undefined ? undefined : { executable, reason: failure };
					const previous = yield* Ref.getAndSet(startFailure, next);
					if (
						previous?.executable !== next?.executable ||
						previous?.reason !== next?.reason
					)
						yield* publish;
				});

			/** Run under `transitions`. */
			const start = Effect.gen(function* () {
				if (downloadRuledOut(yield* daemonSettings.get)) return;
				if ((yield* SubscriptionRef.get(state)).state !== "not-installed")
					return;
				yield* FiberHandle.run(jobs, job, { onlyIfMissing: true });
			});

			yield* daemonSettings.changes.pipe(
				Stream.changesWith(samePageBrowserSettings),
				Stream.runForEach((settings) =>
					Effect.gen(function* () {
						if (downloadRuledOut(settings)) {
							// Interrupting the job removes temporaries and releases the lock.
							yield* FiberHandle.clear(jobs);
							return yield* setState(
								(yield* installed) ? ready : NOT_INSTALLED,
							);
						}
						yield* publish;
						if (options.autoInstall !== false) yield* start;
					}).pipe(transitions.withPermit, Effect.catchCause(logFollowFailure)),
				),
				Effect.forkScoped,
			);

			const retry = Effect.gen(function* () {
				// A browser that could not start launches again on the next job.
				if ((yield* Ref.getAndSet(startFailure, undefined)) !== undefined)
					yield* publish;
				if (
					(yield* SubscriptionRef.get(state)).state !== "failed" ||
					downloadRuledOut(yield* daemonSettings.get)
				)
					return;
				// Drop the old failure now, so nothing waiting on the install reads it.
				yield* setState(NOT_INSTALLED);
				// Starting over interrupts a job waiting for its next automatic retry.
				yield* FiberHandle.run(jobs, job);
			}).pipe(transitions.withPermits(1));

			const unavailable = (current: PageBrowserStatus) =>
				new PageBrowserUnavailable({
					reason:
						current.state === "failed"
							? `The page browser could not be installed: ${current.reason}`
							: current.state === "downloading"
								? `The page browser is still downloading (${Math.floor((current.receivedBytes * 100) / current.totalBytes)}%).`
								: "The page browser is still being installed.",
				});

			const acquire = Effect.gen(function* () {
				const settings = yield* daemonSettings.get;
				if (settings.pageTools === false)
					return yield* new PageBrowserUnavailable({
						reason: "Page tools are off in Daemon Settings.",
					});
				const custom = settings.pageBrowserPath;
				if (custom !== undefined) {
					if (yield* isExecutableFile(custom)) return custom;
					return yield* new PageBrowserUnavailable({
						reason: `The browser path in Daemon Settings, ${custom}, is not an executable file.`,
					});
				}
				yield* start.pipe(transitions.withPermits(1));
				yield* SubscriptionRef.changes(state).pipe(
					Stream.filter(
						(current) =>
							current.state === "ready" || current.state === "failed",
					),
					Stream.runHead,
					Effect.timeoutOption(PAGE_INSTALL_WAIT_MS),
				);
				const current = yield* SubscriptionRef.get(state);
				if (current.state !== "ready") return yield* unavailable(current);
				const lease = join(versionDir, IN_USE, newMarker());
				const leased = yield* Effect.acquireRelease(
					Effect.tryPromise(() => writeFile(lease, "", { flag: "wx" })).pipe(
						Effect.as(true),
						Effect.orElseSucceed(() => false),
					),
					(taken) =>
						taken
							? Effect.ignore(
									Effect.tryPromise(() => rm(lease, { force: true })),
								)
							: Effect.void,
				);
				if (!leased) {
					// Removed from disk behind our back: install it again.
					yield* setState(NOT_INSTALLED);
					yield* start.pipe(transitions.withPermits(1));
					return yield* new PageBrowserUnavailable({
						reason:
							"The page browser was removed from disk; installing it again.",
					});
				}
				return current.executable;
			});

			return PageBrowserInstall.of({
				status: Effect.flatMap(SubscriptionRef.get(state), view),
				changes: SubscriptionRef.changes(state).pipe(Stream.mapEffect(view)),
				bundled: { version: pin.version, bytes: archive?.bytes ?? null },
				retry,
				acquire,
				recordLaunch,
			});
		}),
	);

const TestMirror = Schema.fromJsonString(
	Schema.Struct({
		downloadBase: Schema.String,
		pin: Schema.Struct({
			version: Schema.String,
			archives: Schema.Record(
				Schema.String,
				Schema.Struct({ bytes: Schema.Number, sha256: Schema.String }),
			),
		}),
		retryDelaysMs: Schema.optionalKey(Schema.Array(Schema.Number)),
	}),
);

/**
 * Under test the daemon installs at start only from a mirror the test serves,
 * given as JSON in CONDUIT_TEST_PAGE_BROWSER_MIRROR; without one, it never
 * downloads unless a page job asks for the browser.
 */
export const testPageBrowserInstallOptions = (
	mirror: string | undefined,
): PageBrowserInstallOptions =>
	mirror === undefined
		? { autoInstall: false }
		: Schema.decodeUnknownSync(TestMirror)(mirror);
