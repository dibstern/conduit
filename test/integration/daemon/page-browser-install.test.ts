// Page Browser install, end to end against a local mirror laid out like
// Chrome for Testing. The pin is the test's own: version 1.0.0 for linux64,
// with the size and SHA-256 of whatever archive the scenario serves, so a
// hostile archive passes the checksum and only the zip guard stands in its
// way. Each scenario writes the statuses it saw, the mirror's requests and the
// directories left behind to
// test-results/1h0n3-3-page-browser-install/<scenario>.json.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "@effect/vitest";
import { Clock, Effect, Layer, Option, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { afterAll, beforeAll, expect } from "vitest";
import { PAGE_BROWSER_INSTALL_RETRY_DELAYS_MS } from "../../../src/lib/contracts/page-constants.js";
import { DaemonConfigFileLive } from "../../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { makePageBrowserInstallLive } from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import { makeDaemonConfigFromOptions } from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import {
	PageBrowserInstall,
	type PageBrowserInstallShape,
	type PageBrowserPin,
	type PageBrowserStatus,
} from "../../../src/lib/domain/daemon/Services/page-browser-install.js";
import { buildZip, type ZipFixtureEntry } from "../../helpers/zip-fixture.js";

const VERSION = "1.0.0";
const SHELL_DIR = "chrome-headless-shell-linux64";
const ARCHIVE_PATH = `/${VERSION}/linux64/${SHELL_DIR}.zip`;
const REPORTS = join(
	process.cwd(),
	"test-results",
	"1h0n3-3-page-browser-install",
);
const CHILD = fileURLToPath(
	new URL("../../fixtures/page-browser-install-child.ts", import.meta.url),
);
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

// ─── Mirror ──────────────────────────────────────────────────────────────────

type Handler = (response: ServerResponse) => void;

let serve: Handler = (response) => response.writeHead(404).end();
const requests: string[] = [];
const mirror = createServer((request, response) => {
	requests.push(request.url ?? "");
	if (request.url === ARCHIVE_PATH) serve(response);
	else response.writeHead(404).end();
});
let mirrorUrl = "";
beforeAll(async () => {
	mirror.listen(0, "127.0.0.1");
	await once(mirror, "listening");
	const address = mirror.address();
	if (address === null || typeof address === "string")
		throw new Error("the mirror has no port");
	mirrorUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(() => {
	mirror.closeAllConnections();
	mirror.close();
});

const half = (body: Buffer) => body.subarray(0, body.length >> 1);
const whole =
	(body: Buffer): Handler =>
	(response) =>
		response.writeHead(200, { "content-length": body.length }).end(body);
/** Promises the whole archive, sends half, then drops the connection. */
const droppedAtHalf =
	(body: Buffer): Handler =>
	(response) => {
		response.writeHead(200, { "content-length": body.length });
		response.write(half(body), () => response.destroy());
	};
/** Promises no length, sends half and ends cleanly. */
const endsAtHalf =
	(body: Buffer): Handler =>
	(response) =>
		response.writeHead(200).end(half(body));
/** Sends half, then the rest once `release` settles. */
const heldAtHalf =
	(body: Buffer, release: Promise<void>): Handler =>
	(response) => {
		response.writeHead(200, { "content-length": body.length });
		response.write(half(body));
		void release.then(() => response.end(body.subarray(body.length >> 1)));
	};

// ─── Archives ────────────────────────────────────────────────────────────────

const browserArchive = (...extra: ZipFixtureEntry[]) =>
	buildZip([
		{ name: `${SHELL_DIR}/` },
		{
			name: `${SHELL_DIR}/chrome-headless-shell`,
			data: "#!/bin/sh\nexit 0\n",
			mode: 0o100755,
		},
		// Stored, so the download is long enough to break off part way.
		{
			name: `${SHELL_DIR}/resources.pak`,
			data: randomBytes(256 * 1024),
			method: 0,
		},
		...extra,
	]);
const pinFor = (archive: Buffer): PageBrowserPin => ({
	version: VERSION,
	archives: {
		linux64: {
			bytes: archive.length,
			sha256: createHash("sha256").update(archive).digest("hex"),
		},
	},
});
const good = browserArchive();
const installedTree = [
	`${VERSION}/`,
	`${VERSION}/.in-use/`,
	`${VERSION}/${SHELL_DIR}/`,
	`${VERSION}/${SHELL_DIR}/chrome-headless-shell`,
	`${VERSION}/${SHELL_DIR}/resources.pak`,
];

// ─── Harness ─────────────────────────────────────────────────────────────────

const report = (scenario: string, contents: Record<string, unknown>) => {
	mkdirSync(REPORTS, { recursive: true });
	writeFileSync(
		join(REPORTS, `${scenario}.json`),
		`${JSON.stringify({ scenario, ...contents }, null, 2)}\n`,
	);
};

/** Every path under `dir`, relative and sorted, directories ending in "/". */
const tree = async (dir: string) =>
	(await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []))
		.map(
			(entry) =>
				`${relative(dir, join(entry.parentPath, entry.name))}${entry.isDirectory() ? "/" : ""}`,
		)
		.sort();
const treeOf = (dir: string) => Effect.promise(() => tree(dir));

/** A new empty directory for one scenario, removed afterwards. */
const testRoot = Effect.acquireRelease(
	Effect.promise(() => mkdtemp(join(tmpdir(), "page-browser-e2e-"))),
	(root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
);

const installLayer = (
	configDir: string,
	pin: PageBrowserPin,
	options: {
		readonly platform?: NodeJS.Platform;
		readonly pageBrowserPath?: string;
	} = {},
) =>
	makePageBrowserInstallLive(configDir, {
		pin,
		downloadBase: mirrorUrl,
		platform: options.platform ?? "linux",
		arch: "x64",
	}).pipe(
		Layer.provide(
			DaemonSettingsLive(
				makeDaemonConfigFromOptions(
					options.pageBrowserPath === undefined
						? {}
						: { pageBrowserPath: options.pageBrowserPath },
				),
			).pipe(Layer.provide(DaemonConfigFileLive(configDir))),
		),
	);

type Failed = Extract<PageBrowserStatus, { readonly state: "failed" }>;
const isFailed = (status: PageBrowserStatus): status is Failed =>
	status.state === "failed";
const settled = (status: PageBrowserStatus) =>
	status.state === "ready" || status.state === "failed";

/** The first status, current or still to come, that `done` accepts. */
const nextStatus = <S extends PageBrowserStatus>(
	install: PageBrowserInstallShape,
	done: (status: PageBrowserStatus) => status is S,
) =>
	install.changes.pipe(
		Stream.filter(done),
		Stream.runHead,
		Effect.map(Option.getOrThrow),
	);
const nextSettled = (install: PageBrowserInstallShape) =>
	nextStatus(
		install,
		(
			status,
		): status is Extract<PageBrowserStatus, { state: "ready" | "failed" }> =>
			settled(status),
	);

/** Every status from now on, for the report. */
const recordStatuses = (install: PageBrowserInstallShape) =>
	Effect.gen(function* () {
		const seen: PageBrowserStatus[] = [];
		yield* install.changes.pipe(
			Stream.runForEach((status) => Effect.sync(() => seen.push(status))),
			Effect.forkChild,
		);
		return seen;
	});

/** Installs from whatever the mirror serves until the first failure, and the directory as it stood then. */
const untilFirstFailure = (configDir: string, pin: PageBrowserPin) =>
	Effect.gen(function* () {
		const install = yield* PageBrowserInstall;
		const statuses = yield* recordStatuses(install);
		const failed = yield* nextStatus(install, isFailed);
		const directory = yield* treeOf(join(configDir, "page-browser"));
		return { statuses, failed, directory };
	}).pipe(Effect.provide(installLayer(configDir, pin)));

// ─── Installer processes ─────────────────────────────────────────────────────

const ChildStatus = Schema.Struct({
	state: Schema.String,
	receivedBytes: Schema.optionalKey(Schema.Number),
});
type ChildStatus = typeof ChildStatus.Type;

interface Installer {
	readonly child: ChildProcess;
	readonly printed: unknown[];
	/** The first status printed, already or still to come, that `done` accepts. Rejects if the process ends first. */
	readonly status: (
		done: (status: ChildStatus) => boolean,
	) => Promise<ChildStatus>;
	readonly closed: Promise<unknown>;
}

/** A separate conduit process installing into `configDir` (test/fixtures/page-browser-install-child.ts). */
const startInstaller = (configDir: string, pin: PageBrowserPin): Installer => {
	const child = spawn(
		process.execPath,
		["--import", TSX, CHILD, configDir, mirrorUrl, JSON.stringify(pin)],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	const printed: unknown[] = [];
	const statuses: ChildStatus[] = [];
	const waiting: Array<{
		readonly done: (status: ChildStatus) => boolean;
		readonly resolve: (status: ChildStatus) => void;
		readonly reject: (error: Error) => void;
	}> = [];
	let stderr = "";
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	if (child.stdout)
		createInterface({ input: child.stdout }).on("line", (line) => {
			const raw: unknown = JSON.parse(line);
			const status = Schema.decodeUnknownSync(ChildStatus)(raw);
			printed.push(raw);
			statuses.push(status);
			for (const waiter of waiting.filter((each) => each.done(status))) {
				waiting.splice(waiting.indexOf(waiter), 1);
				waiter.resolve(status);
			}
		});
	child.on("close", (code, signal) => {
		for (const waiter of waiting.splice(0))
			waiter.reject(
				new Error(
					`installer ${child.pid} ended (${code ?? signal}) first: ${stderr.slice(-2000)}`,
				),
			);
	});
	return {
		child,
		printed,
		status: (done) => {
			const seen = statuses.find(done);
			return seen
				? Promise.resolve(seen)
				: new Promise((resolve, reject) =>
						waiting.push({ done, resolve, reject }),
					);
		},
		closed: once(child, "close"),
	};
};

/** Runs `scenario` in a new temporary directory, then kills what it started and removes the directory. */
const withInstallers = async (
	scenario: (root: string, start: typeof startInstaller) => Promise<void>,
) => {
	const root = await mkdtemp(join(tmpdir(), "page-browser-e2e-"));
	const started: Installer[] = [];
	try {
		await scenario(root, (configDir, pin) => {
			const installer = startInstaller(configDir, pin);
			started.push(installer);
			return installer;
		});
	} finally {
		for (const { child } of started) child.kill("SIGKILL");
		await Promise.all(started.map(({ closed }) => closed));
		await rm(root, { recursive: true, force: true });
	}
};

// ─── Scenarios ───────────────────────────────────────────────────────────────

describe("page browser install", () => {
	it.effect("a failed install keeps page tools on and can be retried", () =>
		Effect.gen(function* () {
			const configDir = join(yield* testRoot, "config");
			serve = (response) => response.writeHead(503).end();
			yield* Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				const install = yield* PageBrowserInstall;
				yield* settings.update((current) => ({ ...current, pageTools: true }));
				const failed = yield* nextStatus(install, isFailed);
				expect(failed.reason).toContain("HTTP 503");
				expect(failed.nextAttemptAt).toBeNull();
				expect((yield* settings.get).pageTools).toBe(true);
				serve = whole(good);
				yield* install.retry;
				const retried = yield* nextSettled(install);
				expect(retried.state).toBe("ready");
				expect((yield* settings.get).pageTools).toBe(true);
				report("failed-install-keeps-page-tools-on", {
					failed,
					retried,
					pageTools: (yield* settings.get).pageTools,
				});
			}).pipe(
				Effect.provide(
					makePageBrowserInstallLive(configDir, {
						pin: pinFor(good),
						downloadBase: mirrorUrl,
						platform: "linux",
						arch: "x64",
						retryDelaysMs: [],
					}).pipe(
						Layer.provideMerge(
							DaemonSettingsLive(
								makeDaemonConfigFromOptions({ pageTools: false }),
							).pipe(Layer.provide(DaemonConfigFileLive(configDir))),
						),
					),
				),
			);
		}),
	);

	it.effect(
		"success: verifies the download, unpacks it into the version directory and leases it",
		() =>
			Effect.gen(function* () {
				const configDir = join(yield* testRoot, "config");
				const leases = join(configDir, "page-browser", VERSION, ".in-use");
				requests.length = 0;
				serve = whole(good);
				const observed = yield* Effect.gen(function* () {
					const install = yield* PageBrowserInstall;
					const statuses = yield* recordStatuses(install);
					const final = yield* nextSettled(install);
					const leased = yield* Effect.scoped(
						Effect.gen(function* () {
							const executable = yield* install.acquire;
							return {
								executable,
								whileHeld: yield* Effect.promise(() => readdir(leases)),
							};
						}),
					);
					const afterRelease = yield* Effect.promise(() => readdir(leases));
					return { statuses, final, leased, afterRelease };
				}).pipe(Effect.provide(installLayer(configDir, pinFor(good))));
				const directory = yield* treeOf(join(configDir, "page-browser"));
				report("success", {
					...observed,
					requests: [...requests],
					directory,
				});

				const executable = join(
					configDir,
					"page-browser",
					VERSION,
					SHELL_DIR,
					"chrome-headless-shell",
				);
				expect(observed.final).toEqual({
					state: "ready",
					version: VERSION,
					executable,
				});
				expect(observed.statuses.map((status) => status.state)).toEqual(
					expect.arrayContaining(["downloading", "unpacking", "ready"]),
				);
				expect(observed.statuses).toContainEqual({
					state: "downloading",
					receivedBytes: good.length,
					totalBytes: good.length,
				});
				expect(observed.leased.executable).toBe(executable);
				expect(observed.leased.whileHeld).toEqual([
					expect.stringMatching(new RegExp(`^${process.pid}-`)),
				]);
				expect(observed.afterRelease).toEqual([]);
				expect(requests).toEqual([ARCHIVE_PATH]);
				expect(directory).toEqual(installedTree);
			}),
	);

	it.effect(
		"checksum mismatch: three automatic retries, then failed until Retry",
		() =>
			Effect.gen(function* () {
				const configDir = join(yield* testRoot, "config");
				const browsers = join(configDir, "page-browser");
				const tampered = Buffer.from(good);
				const middle = tampered.length >> 1;
				tampered.writeUInt8(tampered.readUInt8(middle) ^ 0xff, middle);
				requests.length = 0;
				serve = whole(tampered);
				const observed = yield* Effect.gen(function* () {
					const install = yield* PageBrowserInstall;
					const statuses = yield* recordStatuses(install);
					const failures: Array<{
						readonly reason: string;
						readonly retryInMs: number | null;
						readonly directory: string[];
					}> = [];
					let previous: number | null | undefined;
					for (;;) {
						const failed = yield* nextStatus(
							install,
							(status): status is Failed =>
								isFailed(status) && status.nextAttemptAt !== previous,
						);
						previous = failed.nextAttemptAt;
						const now = yield* Clock.currentTimeMillis;
						failures.push({
							reason: failed.reason,
							retryInMs:
								failed.nextAttemptAt === null
									? null
									: failed.nextAttemptAt - now,
							directory: yield* treeOf(browsers),
						});
						if (failed.nextAttemptAt === null) break;
						yield* TestClock.adjust(failed.nextAttemptAt - now);
					}
					const requestsBeforeRetry = [...requests];
					serve = whole(good);
					yield* install.retry;
					const afterRetry = yield* nextSettled(install);
					return { statuses, failures, requestsBeforeRetry, afterRetry };
				}).pipe(Effect.provide(installLayer(configDir, pinFor(good))));
				const directory = yield* treeOf(browsers);
				report("checksum-mismatch", {
					...observed,
					requests: [...requests],
					directory,
				});

				expect(observed.failures.map((failure) => failure.retryInMs)).toEqual([
					...PAGE_BROWSER_INSTALL_RETRY_DELAYS_MS,
					null,
				]);
				for (const failure of observed.failures) {
					expect(failure.reason).toBe(
						"the download does not match the pinned SHA-256",
					);
					expect(failure.directory).toEqual([]);
				}
				expect(observed.requestsBeforeRetry).toEqual(
					Array(4).fill(ARCHIVE_PATH),
				);
				expect(observed.afterRetry.state).toBe("ready");
				expect(requests).toHaveLength(5);
				expect(directory).toEqual(installedTree);
			}),
	);

	for (const { scenario, handler, reason } of [
		{
			scenario: "truncated-connection-dropped",
			handler: droppedAtHalf(good),
			reason: new RegExp(
				`^the download broke off after \\d+ of ${good.length} bytes`,
			),
		},
		{
			scenario: "truncated-response-ended",
			handler: endsAtHalf(good),
			reason: new RegExp(
				`^the download ended after ${good.length >> 1} of ${good.length} bytes$`,
			),
		},
	])
		it.effect(
			`truncated download (${scenario}): fails and leaves nothing`,
			() =>
				Effect.gen(function* () {
					const configDir = join(yield* testRoot, "config");
					requests.length = 0;
					serve = handler;
					const observed = yield* untilFirstFailure(configDir, pinFor(good));
					report(scenario, { ...observed, requests: [...requests] });

					expect(observed.failed.reason).toMatch(reason);
					expect(observed.failed.nextAttemptAt).toBe(
						PAGE_BROWSER_INSTALL_RETRY_DELAYS_MS[0],
					);
					expect(observed.directory).toEqual([]);
					expect(requests).toEqual([ARCHIVE_PATH]);
				}),
		);

	// Each archive matches the test pin, so only the zip guard refuses it.
	const hostile: ReadonlyArray<{
		readonly scenario: string;
		readonly entries: (root: string) => ZipFixtureEntry[];
		readonly reason: RegExp;
	}> = [
		{
			scenario: "malicious-absolute-path",
			entries: (root) => [
				{ name: join(root, "outside", "pwned"), data: "pwned" },
			],
			reason: /^unsafe entry name "\//,
		},
		{
			scenario: "malicious-dot-dot",
			entries: () => [
				{ name: `${SHELL_DIR}/../../../outside/pwned`, data: "pwned" },
			],
			reason: /^unsafe entry name ".*\.\.\//,
		},
		{
			scenario: "malicious-escaping-symlink",
			entries: () => [
				{
					name: `${SHELL_DIR}/outside`,
					data: "../../../outside",
					mode: 0o120777,
				},
				{ name: `${SHELL_DIR}/outside/pwned`, data: "pwned" },
			],
			reason: /^symlink entry .*\/outside is not allowed$/,
		},
		{
			scenario: "malicious-oversize-entry",
			entries: () => [
				{ name: `${SHELL_DIR}/huge.pak`, data: "x", declaredSize: 0xfffffffe },
			],
			reason: /exceeds the per-entry limit/,
		},
		{
			scenario: "malicious-understated-size",
			entries: () => [
				{
					name: `${SHELL_DIR}/bomb.pak`,
					data: Buffer.alloc(4 * 1024 * 1024),
					declaredSize: 1024,
				},
			],
			reason: /inflates to more data than declared/,
		},
	];
	for (const { scenario, entries, reason } of hostile)
		it.effect(
			`malicious archive (${scenario}): refused, nothing written anywhere`,
			() =>
				Effect.gen(function* () {
					const root = yield* testRoot;
					const configDir = join(root, "config");
					const archive = browserArchive(...entries(root));
					requests.length = 0;
					serve = whole(archive);
					const observed = yield* untilFirstFailure(configDir, pinFor(archive));
					const everything = yield* treeOf(root);
					report(scenario, {
						...observed,
						requests: [...requests],
						testRoot: everything,
					});

					expect(observed.failed.reason).toMatch(
						/^the browser archive was refused: /,
					);
					expect(
						observed.failed.reason.slice(
							"the browser archive was refused: ".length,
						),
					).toMatch(reason);
					expect(observed.directory).toEqual([]);
					expect(everything).toEqual(["config/", "config/page-browser/"]);
				}),
		);

	it.effect("browser path set in Daemon Settings: replaces the download", () =>
		Effect.gen(function* () {
			const root = yield* testRoot;
			const custom = join(root, "my-chrome");
			const missing = join(root, "no-such-chrome");
			yield* Effect.promise(() =>
				writeFile(custom, "#!/bin/sh\n", { mode: 0o755 }),
			);
			requests.length = 0;
			const withPath = (path: string) =>
				Effect.gen(function* () {
					const install = yield* PageBrowserInstall;
					const status = yield* install.status;
					const acquired = yield* Effect.scoped(install.acquire).pipe(
						Effect.match({
							onSuccess: (executable) => ({ executable }),
							onFailure: (unavailable) => ({ refused: unavailable.reason }),
						}),
					);
					return { status, acquired };
				}).pipe(
					Effect.provide(
						installLayer(join(root, "config"), pinFor(good), {
							pageBrowserPath: path,
						}),
					),
				);
			const usable = yield* withPath(custom);
			const unusable = yield* withPath(missing);
			const everything = yield* treeOf(root);
			report("custom-path", {
				usable,
				unusable,
				requests: [...requests],
				testRoot: everything,
			});

			expect(usable).toEqual({
				status: { state: "custom", executable: custom, runnable: true },
				acquired: { executable: custom },
			});
			expect(unusable.status).toEqual({
				state: "custom",
				executable: missing,
				runnable: false,
			});
			expect(unusable.acquired).toEqual({
				refused: `The browser path in Daemon Settings, ${missing}, is not an executable file.`,
			});
			expect(requests).toEqual([]);
			expect(everything).toEqual(["my-chrome"]);
		}),
	);

	it.effect(
		"no Chrome for Testing build for this platform: failed for good, nothing downloaded",
		() =>
			Effect.gen(function* () {
				const configDir = join(yield* testRoot, "config");
				requests.length = 0;
				const failed = yield* Effect.gen(function* () {
					const install = yield* PageBrowserInstall;
					return yield* nextStatus(install, isFailed);
				}).pipe(
					Effect.provide(
						installLayer(configDir, pinFor(good), { platform: "freebsd" }),
					),
				);
				const directory = yield* treeOf(configDir);
				report("unsupported-platform", {
					failed,
					requests: [...requests],
					directory,
				});

				expect(failed.reason).toBe(
					`Chrome for Testing publishes no chrome-headless-shell ${VERSION} for freebsd-x64. Set a browser path in Daemon Settings.`,
				);
				expect(failed.nextAttemptAt).toBeNull();
				expect(requests).toEqual([]);
				expect(directory).toEqual([]);
			}),
	);

	it.effect(
		"after installing, removes older versions unless a live process leases them",
		() =>
			Effect.gen(function* () {
				const configDir = join(yield* testRoot, "config");
				const browsers = join(configDir, "page-browser");
				const exited = spawn(process.execPath, ["-e", ""]);
				yield* Effect.promise(() => once(exited, "exit"));
				const deadPid = exited.pid;
				if (deadPid === undefined)
					throw new Error("no pid for the exited process");
				yield* Effect.promise(async () => {
					await mkdir(join(browsers, "0.9.0", ".in-use"), { recursive: true });
					await writeFile(
						join(browsers, "0.9.0", ".in-use", `${process.pid}-live`),
						"",
					);
					await mkdir(join(browsers, "0.8.0", ".in-use"), { recursive: true });
					await writeFile(
						join(browsers, "0.8.0", ".in-use", `${deadPid}-gone`),
						"",
					);
					await mkdir(join(browsers, "0.7.0", SHELL_DIR), { recursive: true });
					await writeFile(
						join(browsers, "0.7.0", SHELL_DIR, "chrome-headless-shell"),
						"",
					);
					// Parked by an earlier prune that was killed part way.
					await mkdir(join(browsers, ".prune-earlier"));
					await writeFile(join(browsers, "notes.txt"), "not a version");
				});
				const before = yield* treeOf(browsers);
				requests.length = 0;
				serve = whole(good);
				const final = yield* Effect.gen(function* () {
					const install = yield* PageBrowserInstall;
					return yield* nextSettled(install);
				}).pipe(Effect.provide(installLayer(configDir, pinFor(good))));
				const after = yield* treeOf(browsers);
				report("prune-old-versions", {
					livePid: process.pid,
					deadPid,
					before,
					final,
					after,
				});

				expect(final.state).toBe("ready");
				expect(after).toEqual([
					"0.9.0/",
					"0.9.0/.in-use/",
					`0.9.0/.in-use/${process.pid}-live`,
					...installedTree,
					"notes.txt",
				]);
			}),
	);

	it("install killed halfway, then restarted: the next installer takes over", () =>
		withInstallers(async (root, start) => {
			const configDir = join(root, "config");
			const browsers = join(configDir, "page-browser");
			requests.length = 0;
			serve = heldAtHalf(good, new Promise<void>(() => undefined));
			const killed = start(configDir, pinFor(good));
			await killed.status(
				(status) =>
					status.state === "downloading" && (status.receivedBytes ?? 0) > 0,
			);
			killed.child.kill("SIGKILL");
			await killed.closed;
			const afterKill = await tree(browsers);

			serve = whole(good);
			const restarted = start(configDir, pinFor(good));
			const final = await restarted.status(
				(status) => status.state === "ready" || status.state === "failed",
			);
			await restarted.closed;
			const afterRestart = await tree(browsers);
			report("killed-halfway-then-restarted", {
				killedPid: killed.child.pid,
				killedPrinted: killed.printed,
				afterKill,
				restartedPrinted: restarted.printed,
				afterRestart,
				requests: [...requests],
			});

			expect(afterKill).toContainEqual(
				expect.stringMatching(
					new RegExp(`^install\\.lock/${killed.child.pid}-`),
				),
			);
			expect(afterKill).toContainEqual(
				expect.stringMatching(/^\.download-[^/]+\/archive\.zip$/),
			);
			expect(afterKill).not.toContain(`${VERSION}/`);
			expect(final.state).toBe("ready");
			expect(afterRestart).toEqual(installedTree);
			expect(requests).toEqual([ARCHIVE_PATH, ARCHIVE_PATH]);
		}));

	it("two daemons start at once on one config directory: one downloads, both end ready", () =>
		withInstallers(async (root, start) => {
			const configDir = join(root, "config");
			let release = () => {};
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			requests.length = 0;
			serve = heldAtHalf(good, released);
			const pair = [
				start(configDir, pinFor(good)),
				start(configDir, pinFor(good)),
			];
			// The mirror holds the download until the other daemon is seen waiting.
			const waiter = await Promise.race(
				pair.map((installer) =>
					installer
						.status((status) => status.state === "waiting")
						.then(
							() => installer,
							() => undefined,
						),
				),
			);
			release();
			const finals = await Promise.all(
				pair.map((installer) =>
					installer.status(
						(status) => status.state === "ready" || status.state === "failed",
					),
				),
			);
			await Promise.all(pair.map(({ closed }) => closed));
			const directory = await tree(join(configDir, "page-browser"));
			report("two-daemons-one-config-dir", {
				installers: pair.map((installer) => ({
					pid: installer.child.pid,
					waited: installer === waiter,
					printed: installer.printed,
				})),
				requests: [...requests],
				directory,
			});

			expect(waiter).toBeDefined();
			expect(finals.map((status) => status.state)).toEqual(["ready", "ready"]);
			expect(requests).toEqual([ARCHIVE_PATH]);
			expect(directory).toEqual(installedTree);
		}));
});
