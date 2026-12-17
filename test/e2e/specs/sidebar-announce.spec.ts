// conduit-test-huf4.3.1: sidebar announcements through the real daemon and SQLite store.
// Failure cases, each checked below:
// F1 archiving refreshes an open search twice, or never refreshes it;
// F2 an archived session remains in the searching tab;
// F3 cleanup removes a worktree without a Git refresh advance for its session;
// F4 the browser's sidebar row or visible checkout notice misses workspaceMissing.
// F5 compaction starts or clears without waking the listed row and browser sidebar;
// F6 a compaction overlay changes the row's recency.
// F7 removing a project publishes zero or multiple advances, omits departing ids or the approvals tag;
// F8 departing sessions or their pending approval cards remain in an already-open tab.
//
// pnpm build
// pnpm exec playwright test --config test/e2e/playwright-replay.config.ts \
//   test/e2e/specs/sidebar-announce.spec.ts --project=desktop --repeat-each=3
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import Database from "better-sqlite3";
import { Effect, Exit, Layer, PubSub, Scope, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import type { ReadModelAdvance } from "../../../src/lib/contracts/read-model-advance.js";
import { WsRpcGroup } from "../../../src/lib/contracts/ws-rpc.js";
import { DaemonEventBusTag } from "../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import {
	addWithoutOpening,
	remove,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { SessionEventBusTag } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { makeUnboundCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import { PersistenceStore } from "../../../src/lib/persistence/effect/live.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import type { ReplayHarness } from "../helpers/e2e-harness.js";
import { expect, gotoApp, test } from "../helpers/replay-fixture.js";
import { SidebarPage } from "../page-objects/sidebar.page.js";

test.use({ recording: "chat-simple" });

const row = (page: Page, id: string) =>
	page.locator(`#session-list [data-session-id="${id}"]`);
// Cover the bridge's leading/trailing 1 s throttle, including a trailing duplicate.
const quietWindowMs = 1_500;
const quietWindow = () =>
	// test-waits-allow real-wait: Detecting a duplicate requires observing the bridge's entire trailing 1 s throttle window.
	new Promise((resolve) => setTimeout(resolve, quietWindowMs));

test.extend({ claudeReplay: { turns: [] } })(
	"removing a project announces once and clears its sessions and approval cards",
	async ({ page, harness }, testInfo) => {
		const projectId = "sidebar-departing";
		const sessionIds = ["departing-root", "departing-approval"];
		const approvalId = "departing-permission";
		const folder = realpathSync(
			mkdtempSync(join(tmpdir(), "sidebar-departing-")),
		);
		const log = await recordAnnouncements(harness);
		const rpc = await connectRpc(harness);
		const browser = observeSidebar(page, "departing-approval", log.time);
		const snapshots: Awaited<ReturnType<typeof snapshot>>[] = [];
		let removalAt: number | undefined;
		try {
			await harness.project.run(
				Effect.gen(function* () {
					yield* addWithoutOpening({
						slug: projectId,
						title: "Departing project",
						folders: [folder],
					});
					const store = yield* PersistenceStore;
					const events = yield* makeUnboundEventStoreEffect.pipe(
						Effect.provide(store),
					);
					const commit = yield* makeUnboundCommitAndSignal.pipe(
						Effect.provideService(UnboundEventStoreEffectTag, events),
						Effect.provide(store),
					);
					yield* commit(
						[
							...sessionIds.map((sessionId) =>
								canonicalEvent(
									"session.created",
									sessionId,
									{ sessionId, title: sessionId, provider: "opencode" },
									{ provider: "opencode" },
								),
							),
							canonicalEvent(
								"permission.asked",
								"departing-approval",
								{
									id: approvalId,
									sessionId: "departing-approval",
									toolName: "Bash",
									input: { command: "echo departing" },
								},
								{ provider: "opencode" },
							),
						],
						{ projectId },
					);
				}),
			);
			await gotoApp(page, `${harness.appBaseUrl}/s/departing-approval`);
			for (const id of sessionIds) await expect(row(page, id)).toBeVisible();
			const approval = page.locator(
				`[data-request-id="${approvalId}"] .permission-card`,
			);
			await expect(approval).toBeVisible();
			await quietWindow();
			snapshots.push(
				await snapshot(
					page,
					testInfo,
					rpc,
					"departing-approval",
					"before-project-removal",
					browser,
				),
			);
			removalAt = log.time();
			await harness.project.run(remove(projectId));
			for (const id of sessionIds) await expect(row(page, id)).toHaveCount(0);
			await expect(approval).toHaveCount(0);
			await quietWindow();
			const advances = log.advances.filter(
				({ timeMs }) => timeMs >= (removalAt ?? Infinity),
			);
			// Closing the project first resolves its open ask in its own write.
			const [retired, removal, ...extra] = advances;
			expect(extra, "F7 one removal advance").toEqual([]);
			expect(retired?.sessionIds).toEqual(["departing-approval"]);
			expect(retired?.removedSessionIds).toEqual([]);
			expect(removal?.removedSessionIds.slice().sort()).toEqual(
				sessionIds.slice().sort(),
			);
			expect(removal?.collections).toContain("approvals");
			snapshots.push(
				await snapshot(
					page,
					testInfo,
					rpc,
					"departing-approval",
					"after-project-removal",
					browser,
				),
			);
		} finally {
			const path = testInfo.outputPath("sidebar-announce.json");
			writeFileSync(
				path,
				`${JSON.stringify({ projectId, sessionIds, approvalId, removalAt, advances: log.advances, ...browser, snapshots }, null, 2)}\n`,
			);
			await testInfo.attach("sidebar-announce", {
				path,
				contentType: "application/json",
			});
			await log.stop();
			await rpc.close();
			rmSync(folder, { recursive: true, force: true });
		}
	},
);

async function connectRpc(harness: ReplayHarness) {
	const scope = Effect.runSync(Scope.make());
	const protocol = RpcClient.layerProtocolSocket().pipe(
		Layer.provide(
			Socket.layerWebSocket(`ws://127.0.0.1:${harness.appPort}/rpc`).pipe(
				Layer.provide(Socket.layerWebSocketConstructorGlobal),
			),
		),
		Layer.provide(RpcSerialization.layerJson),
	);
	const client = await Effect.runPromise(
		Layer.buildWithScope(protocol, scope).pipe(
			Effect.flatMap((context) =>
				RpcClient.make(WsRpcGroup, { flatten: true }).pipe(
					Effect.provide(context),
				),
			),
			Scope.provide(scope),
		),
	);
	return {
		client,
		browse: (search?: string, includeArchived = false) =>
			Effect.runPromise(
				client("ListDaemonSessions", {
					projectSlug: "e2e-replay",
					...(search === undefined ? {} : { search }),
					...(includeArchived ? { includeArchived: true } : {}),
				}),
			),
		close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
	};
}

/** Subscribe before acting; keep both consumers alive until the evidence is written. */
async function recordAnnouncements(harness: ReplayHarness) {
	const started = performance.now();
	const time = () => performance.now() - started;
	const advances: (ReadModelAdvance & { dropped: boolean; timeMs: number })[] =
		[];
	const daemonSessionsChanged: { timeMs: number }[] = [];
	const scope = Effect.runSync(Scope.make());
	await harness.project.run(
		Effect.gen(function* () {
			const advancesStream =
				yield* (yield* SessionEventBusTag).subscribeAdvances();
			const daemonEvents = yield* PubSub.subscribe(yield* DaemonEventBusTag);
			yield* advancesStream.pipe(
				Stream.runForEach((advance) =>
					Effect.sync(() => {
						advances.push({
							...advance,
							dropped: advance.dropped === true,
							timeMs: time(),
						});
					}),
				),
				Effect.forkScoped,
			);
			yield* Stream.fromSubscription(daemonEvents).pipe(
				Stream.runForEach((event) =>
					Effect.sync(() => {
						if (event._tag === "DaemonSessionsChanged")
							daemonSessionsChanged.push({ timeMs: time() });
					}),
				),
				Effect.forkScoped,
			);
		}).pipe(Scope.provide(scope)),
	);
	return {
		time,
		advances,
		daemonSessionsChanged,
		stop: () => harness.project.run(Scope.close(scope, Exit.void)),
	};
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Observe actual browser traffic, without intercepting or replacing the transport. */
function observeSidebar(page: Page, sessionId: string, time: () => number) {
	const searchRequests: { search: string; timeMs: number }[] = [];
	const rows: { row: Record<string, unknown>; timeMs: number }[] = [];
	const visit = (value: unknown): void => {
		if (Array.isArray(value)) for (const child of value) visit(child);
		else if (isRecord(value)) {
			if (value["id"] === sessionId && typeof value["title"] === "string")
				rows.push({ row: value, timeMs: time() });
			else for (const child of Object.values(value)) visit(child);
		}
	};
	const frames = (payload: string | Buffer) =>
		String(payload)
			.trim()
			.split("\n")
			.flatMap((line) => {
				try {
					const frame: unknown = JSON.parse(line);
					return isRecord(frame) ? [frame] : [];
				} catch {
					return []; // Non-JSON data-plane frames carry no sidebar rows.
				}
			});
	page.on("websocket", (socket) => {
		const sidebarRequests = new Set<string>();
		socket.on("framesent", ({ payload }) => {
			for (const frame of frames(payload)) {
				if (frame["_tag"] !== "Request") continue;
				if (
					frame["tag"] === "SubscribeShell" ||
					frame["tag"] === "ListDaemonSessions"
				)
					sidebarRequests.add(String(frame["id"]));
				const input = frame["payload"];
				if (
					frame["tag"] === "ListDaemonSessions" &&
					isRecord(input) &&
					typeof input["search"] === "string"
				)
					searchRequests.push({ search: input["search"], timeMs: time() });
			}
		});
		socket.on("framereceived", ({ payload }) => {
			for (const frame of frames(payload))
				if (sidebarRequests.has(String(frame["requestId"]))) visit(frame);
		});
	});
	return { searchRequests, rows };
}

async function snapshot(
	page: Page,
	testInfo: TestInfo,
	rpc: Awaited<ReturnType<typeof connectRpc>>,
	sessionId: string,
	step: string,
	browser: ReturnType<typeof observeSidebar>,
	search?: string,
) {
	const listed = await rpc.browse(search);
	const screenshot = testInfo.outputPath(`${step}.png`);
	await page.screenshot({ path: screenshot });
	return {
		step,
		search,
		row: listed.sessions.find(({ id }) => id === sessionId) ?? null,
		browserRow: browser.rows.at(-1) ?? null,
		screenshot,
	};
}

test("archive refreshes an open search once", async ({
	page,
	context,
	appUrl,
	harness,
}, testInfo) => {
	const sessionId = decodeURIComponent(harness.projectUrl.slice(3));
	const log = await recordAnnouncements(harness);
	const rpc = await connectRpc(harness);
	const other = await context.newPage();
	const browser = observeSidebar(other, sessionId, log.time);
	const snapshots: Awaited<ReturnType<typeof snapshot>>[] = [];
	let archiveAt: number | undefined;
	try {
		await gotoApp(page, appUrl);
		await gotoApp(other, appUrl);
		await expect(row(other, sessionId)).toBeVisible();
		const title = (
			await row(other, sessionId).locator(".session-title-inner").innerText()
		).trim();
		await new SidebarPage(other).searchSessions(title);
		await expect
			.poll(
				() =>
					browser.searchRequests.filter(({ search }) => search === title)
						.length,
			)
			.toBeGreaterThan(0);
		await expect(row(other, sessionId)).toBeVisible();
		await quietWindow();
		snapshots.push(
			await snapshot(
				other,
				testInfo,
				rpc,
				sessionId,
				"search-open",
				browser,
				title,
			),
		);
		archiveAt = log.time();
		await Effect.runPromise(
			rpc.client("SetSessionArchived", { sessionId, archived: true }),
		);
		// F2: the already-open search updates without navigation or reload.
		await expect(other.getByText("No matching sessions")).toBeVisible();
		await expect(row(other, sessionId)).toHaveCount(0);
		await quietWindow();
		snapshots.push(
			await snapshot(
				other,
				testInfo,
				rpc,
				sessionId,
				"archived",
				browser,
				title,
			),
		);
		const requests = browser.searchRequests.filter(
			({ search, timeMs }) =>
				search === title && timeMs >= (archiveAt ?? Infinity),
		);
		const notifications = log.daemonSessionsChanged.filter(
			({ timeMs }) => timeMs >= (archiveAt ?? Infinity),
		);
		// F1: count both the notifications and the requests actually sent by this tab.
		expect.soft(requests).toHaveLength(1);
		expect.soft(notifications).toHaveLength(1);
		expect(
			log.advances.some(
				(advance) =>
					advance.timeMs >= (archiveAt ?? Infinity) &&
					advance.collections.includes("sidebar") &&
					advance.sessionIds.includes(sessionId),
			),
		).toBe(true);
	} finally {
		const path = testInfo.outputPath("sidebar-announce.json");
		writeFileSync(
			path,
			`${JSON.stringify({ sessionId, archiveAt, quietWindowMs, advances: log.advances, daemonSessionsChanged: log.daemonSessionsChanged, ...browser, snapshots }, null, 2)}\n`,
		);
		await testInfo.attach("sidebar-announce", {
			path,
			contentType: "application/json",
		});
		await log.stop();
		await rpc.close();
	}
});

const worktreeTest = test.extend({
	claudeReplay: { turns: [] },
	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructuring for fixtures without dependencies.
	projectDir: async ({}, use) => {
		const directory = realpathSync(
			mkdtempSync(join(tmpdir(), "e2e-sidebar-announce-")),
		);
		try {
			git(directory, "init", "-b", "main");
			writeFileSync(join(directory, "base.txt"), "committed base\n");
			git(directory, "add", "base.txt");
			git(directory, "commit", "-m", "Initial commit");
			await use(directory);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
});

/** All git writes belong to the disposable fixture, with host hooks and identity disabled. */
function git(directory: string, ...args: string[]) {
	const env = { ...process.env };
	for (const key of [
		"GIT_DIR",
		"GIT_INDEX_FILE",
		"GIT_WORK_TREE",
		"GIT_COMMON_DIR",
	])
		delete env[key];
	return execFileSync(
		"git",
		[
			"-C",
			directory,
			"-c",
			"user.name=Sidebar test",
			"-c",
			"user.email=sidebar@example.test",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		},
	).trim();
}

worktreeTest(
	"worktree cleanup announces the missing workspace",
	async ({ page, harness, projectDir }, testInfo) => {
		if (!projectDir) throw new Error("Missing isolated git project");
		const log = await recordAnnouncements(harness);
		const rpc = await connectRpc(harness);
		const snapshots: Awaited<ReturnType<typeof snapshot>>[] = [];
		const sweeps: unknown[] = [];
		let sessionId: string | undefined;
		let browser: ReturnType<typeof observeSidebar> | undefined;
		let sweepAt: number | undefined;
		let publication: { version: number; workspace_missing: string } | undefined;
		try {
			const rules = {
				onSettle: "keep",
				onDelete: false,
				settledAfterDays: null,
				keepWhen: "uncommitted-changes",
			} as const;
			await Effect.runPromise(
				rpc.client("SetWorktreeCleanupSetting", { scope: "global", rules }),
			);
			const created = await Effect.runPromise(
				rpc.client("CreateSession", {
					projectSlug: "e2e-replay",
					providerId: "claude",
					originId: "sidebar-announce",
					permissionMode: "ask",
					model: { providerId: "claude", modelId: "claude-fable-5" },
					title: "Sidebar cleanup worktree",
					newWorktree: true,
				}),
			);
			sessionId = created.sessionId;
			const listed = async () =>
				(await rpc.browse()).sessions.find(({ id }) => id === sessionId);
			// CreateSession returns the preparing session; its ready commit publishes the worktree.
			await expect
				.poll(async () => (await listed())?.launch?.phase, { timeout: 30_000 })
				.toBe("ready");
			const session = await listed();
			const worktree = session?.workspace?.worktrees[projectDir];
			if (!worktree)
				throw new Error("The ready launch did not publish an owned worktree");
			expect(session.workspace).toMatchObject({
				origin: "conduit",
				cause: "launch",
			});
			const branch = git(worktree, "branch", "--show-current");
			writeFileSync(join(worktree, "base.txt"), "merged work\n");
			git(worktree, "commit", "-am", "Work to merge");
			browser = observeSidebar(page, sessionId, log.time);
			await page.addInitScript(() =>
				localStorage.setItem(
					"conduit-composer-preferences",
					JSON.stringify({ controls: "words" }),
				),
			);
			await gotoApp(page, `${harness.appBaseUrl}/`);
			await new SidebarPage(page).searchSessions("Sidebar cleanup worktree");
			await expect(row(page, sessionId)).toBeVisible();
			await expect.poll(() => browser?.rows.length ?? 0).toBeGreaterThan(0);
			snapshots.push(
				await snapshot(
					page,
					testInfo,
					rpc,
					sessionId,
					"worktree-created",
					browser,
				),
			);
			await Effect.runPromise(
				rpc.client("SetSessionSettled", { sessionId, settled: true }),
			);
			// Keep automatic settle/setting requests harmless, then drain them before the manual sweep.
			writeFileSync(join(worktree, "base.txt"), "cleanup guard\n");
			await Effect.runPromise(
				rpc.client("SetWorktreeCleanupSetting", {
					scope: "global",
					rules: { ...rules, onSettle: "nothing-missing" },
				}),
			);
			sweeps.push(
				await Effect.runPromise(
					rpc.client("CleanUpWorktreesNow", { projectSlug: "e2e-replay" }),
				),
			);
			expect(existsSync(worktree)).toBe(true);
			git(worktree, "restore", "base.txt");
			git(projectDir, "merge", "--ff-only", branch);
			await quietWindow();
			snapshots.push(
				await snapshot(
					page,
					testInfo,
					rpc,
					sessionId,
					"settled-merged",
					browser,
				),
			);
			expect(snapshots.at(-1)?.row?.workspaceMissing).toBeUndefined();
			sweepAt = log.time();
			const report = await Effect.runPromise(
				rpc.client("CleanUpWorktreesNow", { projectSlug: "e2e-replay" }),
			);
			sweeps.push(report);
			expect(report.failed).toEqual([]);
			expect(report.removed).toContainEqual(
				expect.objectContaining({ sessionId, path: worktree }),
			);
			expect(existsSync(worktree)).toBe(false);
			// F4: the already-open tab receives missing state from its real sidebar subscription/search.
			await expect
				.poll(() => browser?.rows.at(-1)?.row["workspaceMissing"], {
					timeout: 20_000,
				})
				.toMatchObject({ path: worktree, branch, canRecreate: true });
			const db = new Database(harness.eventsDbPath, { readonly: true });
			try {
				publication = db
					.prepare(
						"SELECT version, workspace_missing FROM session_git_published WHERE directory = ?",
					)
					.get(worktree) as typeof publication;
			} finally {
				db.close();
			}
			expect(publication).toBeDefined();
			expect(
				JSON.parse(publication?.workspace_missing ?? "null"),
			).toMatchObject({ path: worktree });
			// F3: this is Git's committed publication, not merely an unrelated session advance.
			expect(log.advances).toContainEqual(
				expect.objectContaining({
					version: publication?.version,
					sessionIds: expect.arrayContaining([sessionId]),
					collections: expect.arrayContaining(["sidebar"]),
					dropped: false,
					timeMs: expect.any(Number),
				}),
			);
			expect(
				log.advances.some(
					(advance) =>
						advance.version === publication?.version &&
						advance.timeMs >= (sweepAt ?? Infinity),
				),
			).toBe(true);
			snapshots.push(
				await snapshot(
					page,
					testInfo,
					rpc,
					sessionId,
					"worktree-removed",
					browser,
				),
			);
			expect(snapshots.at(-1)?.row?.workspaceMissing).toMatchObject({
				path: worktree,
				branch,
				canRecreate: true,
			});
			await new SidebarPage(page).clickSession(sessionId);
			const notice = page.locator(
				'[data-testid="workspace-notice-indicator"]:visible',
			);
			await expect(notice).toBeVisible();
			await expect(notice).toHaveAttribute("aria-label", /worktree missing/);
			snapshots.push(
				await snapshot(
					page,
					testInfo,
					rpc,
					sessionId,
					"missing-checkout-notice",
					browser,
				),
			);
		} finally {
			const path = testInfo.outputPath("sidebar-announce.json");
			writeFileSync(
				path,
				`${JSON.stringify({ sessionId, sweepAt, publication, sweeps, advances: log.advances, daemonSessionsChanged: log.daemonSessionsChanged, ...browser, snapshots }, null, 2)}\n`,
			);
			await testInfo.attach("sidebar-announce", {
				path,
				contentType: "application/json",
			});
			await log.stop();
			await rpc.close();
		}
	},
);

test.extend({ claudeReplay: { turns: [] } })(
	"compaction overlay shows, then clears",
	async ({ page, appUrl, harness }, testInfo) => {
		const sessionId = decodeURIComponent(harness.projectUrl.slice(3));
		const log = await recordAnnouncements(harness);
		const rpc = await connectRpc(harness);
		const browser = observeSidebar(page, sessionId, log.time);
		const snapshots: Awaited<ReturnType<typeof snapshot>>[] = [];
		const detail = "Compacting sidebar overlay";
		try {
			await gotoApp(page, appUrl);
			await expect(row(page, sessionId)).toBeVisible();
			await expect.poll(() => browser.rows.length).toBeGreaterThan(0);
			snapshots.push(
				await snapshot(
					page,
					testInfo,
					rpc,
					sessionId,
					"before-compaction",
					browser,
				),
			);
			const updatedAt = snapshots[0]?.row?.updatedAt;
			expect(updatedAt).toBeDefined();
			for (const state of ["started", "completed"] as const) {
				const since = log.time();
				await harness.project.run(
					Effect.gen(function* () {
						const ingestion = yield* ProviderRuntimeIngestionTag;
						yield* ingestion.ingest({
							eventId: `sidebar-compaction-${state}`,
							providerId: "claude",
							sessionId,
							type: "session.compaction",
							providerRefs: {},
							rawSource: { kind: "sidebar-announce-e2e" },
							createdAt: Date.now(),
							data: { sessionId, state, detail },
						});
					}),
				);
				const compacting = state === "started" ? detail : undefined;
				await expect
					.poll(
						async () =>
							(await rpc.browse()).sessions.find(({ id }) => id === sessionId)
								?.compacting,
					)
					.toBe(compacting);
				await expect
					.poll(() => browser.rows.at(-1)?.row["compacting"])
					.toBe(compacting);
				await expect(row(page, sessionId)).toBeVisible();
				await expect
					.poll(() =>
						log.advances.some(
							(advance) =>
								advance.timeMs >= since &&
								advance.collections.includes("sidebar") &&
								advance.sessionIds.includes(sessionId),
						),
					)
					.toBe(true);
				snapshots.push(
					await snapshot(
						page,
						testInfo,
						rpc,
						sessionId,
						`compaction-${state}`,
						browser,
					),
				);
				if (state === "started") {
					expect(snapshots.at(-1)?.row?.updatedAt).toBe(updatedAt);
					expect(browser.rows.at(-1)?.row["updatedAt"]).toBe(updatedAt);
				}
			}
		} finally {
			const path = testInfo.outputPath("sidebar-announce.json");
			writeFileSync(
				path,
				`${JSON.stringify({ sessionId, advances: log.advances, daemonSessionsChanged: log.daemonSessionsChanged, ...browser, snapshots }, null, 2)}\n`,
			);
			await testInfo.attach("sidebar-announce", {
				path,
				contentType: "application/json",
			});
			await log.stop();
			await rpc.close();
		}
	},
);
