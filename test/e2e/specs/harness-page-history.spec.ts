// conduit-test-1h0n3.18: a page card follows its tool call through history, and a page outlives
// the events that name it no longer than retention keeps them. Codex replays its recorded
// html_render call, answered by conduit's real Page Tool. Every step checks the cards a browser
// shows and the bytes the page route serves.
//
// Failure cases, each checked below:
// F1 a page call in flight when the daemon dies leaves a stored blob, event or pages row;
// F2 a fork cut before the call shows its card, or one cut after it, in this project or another,
//    does not;
// F3 a rewind past the call keeps its card, or undoing it does not bring the card back;
// F4 a reload, restart or projection rebuild loses a card, or the rebuild disagrees with live;
// F5 deleting the Source loses a surviving fork's card or bytes, the sweep removes its blob, or a
//    replay of what retention left disagrees with live;
// F6 the sweep removes the blob while only a fork in another project still names the page;
// F7 once no session names the page, retention keeps its event or the sweep keeps its blob.
//
// 1h0n3.11: the recording previews the page with html_preview before it renders it. The preview
// row follows the card through each case above: it shows its stored Page Check and screenshots
// wherever the card shows, comes back from a rebuild, and its screenshots outlive the Source
// while a fork names them.
//
//   pnpm build && CONDUIT_TEST_DIST=dist pnpm exec playwright test \
//     --config test/e2e/playwright-harness.config.ts --project=desktop harness-page-history
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { PAGE_MEASUREMENT_WIDTHS_PX } from "../../../src/lib/contracts/page-constants.js";
import {
	replayProjectionTables,
	verifyReplayParity,
} from "../../../src/lib/persistence/replay-parity.js";
import {
	codexModels,
	fixtureRows,
	signedInCodexDiscoveryTrace,
	type TraceRow,
} from "../../helpers/codex-app-server.js";
import { rewindTo, undoNewestMove } from "../../helpers/head-moves.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

const ARTIFACTS = resolve("test-results/page-history");
const TIMEOUT = 90_000;
const PROMPT = "Say hello";
/** The project a fork moves into. */
const OTHER = "project-b";
const HEADING = "<h2>Release checklist</h2>";
const LOST =
	"Conduit lost its connection while publishing this page. Call html_render again with the same page; a page already published shows once.";
const recorded = fixtureRows("codex-html-render");
const previewed = fixtureRows("codex-html-preview-render");
const completed = recorded.find(
	(row) =>
		row.message?.method === "item/completed" &&
		JSON.stringify(row.message.params?.["item"]).includes('"dynamicToolCall"'),
);
/** The recording, with Codex told the call was lost as a daemon that dropped it answers. */
const lost: TraceRow[] = recorded.map((row) => {
	const params = row.message?.params;
	const item = params?.["item"];
	return row === completed &&
		row.message &&
		params &&
		typeof item === "object" &&
		item !== null
		? {
				...row,
				message: {
					...row.message,
					params: {
						...params,
						item: {
							...item,
							contentItems: [{ type: "inputText", text: LOST }],
							success: false,
						},
					},
				},
			}
		: row;
});
const draft = {
	modelId: "gpt-6.1-sol",
	contextWindow: "",
	permissionMode: "ask",
} as const;

type Store = {
	sessions: string[];
	pages: {
		sessionId: string;
		pageId: string;
		pageHash: string;
		/** The heights html_render measured, as JSON. */
		heights: string;
	}[];
	previews: { sessionId: string; previewId: string }[];
	/** The screenshots the stored page.previewed events name. */
	shots: string[];
	published: { sessionId: string; sequence: number }[];
	blobs: string[];
};

const read = (path: string): Store => {
	const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
	try {
		const ids = (sql: string) =>
			(db.prepare(sql).all() as { id: string }[]).map(({ id }) => id);
		return {
			sessions: ids("SELECT id FROM sessions ORDER BY id"),
			pages: db
				.prepare(
					"SELECT session_id AS sessionId, page_id AS pageId, page_hash AS pageHash, heights FROM pages ORDER BY session_id",
				)
				.all() as Store["pages"],
			previews: db
				.prepare(
					"SELECT session_id AS sessionId, preview_id AS previewId FROM page_previews ORDER BY session_id, preview_id",
				)
				.all() as Store["previews"],
			shots: ids(
				"SELECT DISTINCT ref.value AS id FROM events e, json_tree(e.data) ref WHERE e.type = 'page.previewed' AND ref.key = 'attachmentHash' ORDER BY ref.value",
			),
			published: db
				.prepare(
					"SELECT session_id AS sessionId, sequence FROM events WHERE type = 'page.published' ORDER BY sequence",
				)
				.all() as Store["published"],
			blobs: ids("SELECT hash AS id FROM attachment_blobs ORDER BY hash"),
		};
	} finally {
		db.close();
	}
};

/** Events retention may still delete: all but each session's own marker and cleanup failures. */
const drainable = (path: string, sessionIds: readonly string[], after = 0) => {
	const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
	try {
		return (
			db
				.prepare(
					`SELECT COUNT(*) AS count FROM events e
					WHERE e.session_id IN (SELECT value FROM json_each(?)) AND e.sequence > ?
						AND e.type <> 'session.provider_cleanup_failed'
						AND NOT (e.type = 'session.deleted' AND json_extract(e.data, '$.sessionId') = e.session_id)`,
				)
				.get(JSON.stringify(sessionIds), after) as { count: number }
		).count;
	} finally {
		db.close();
	}
};

const codex = (frame: Record<string, unknown>) =>
	frame["type"] === "instances" && Array.isArray(frame["instances"])
		? (frame["instances"] as readonly { id: string; driver: string }[]).find(
				({ driver }) => driver === "codex",
			)
		: undefined;

test.use({ startHarness: false, harnessOptions: { logLevel: "warn" } });

let executable = "";
test.beforeAll(async () => {
	// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
	test.setTimeout(PAGE_BROWSER_INSTALL_TIMEOUT_MS);
	executable = await installPageBrowser();
});

test("a page card and its preview follow their tool calls through forks, rewinds, restarts, rebuilds and retention", async ({
	harness,
	page,
}, testInfo) => {
	// test-waits-allow timeout-override: one test walks the page through six daemon starts and a rebuild.
	test.setTimeout(600_000);
	mkdirSync(ARTIFACTS, { recursive: true });
	const store = harness.daemonStorePath();
	const tracePath = join(harness.root, "codex-replay.jsonl");
	const reportPath = join(ARTIFACTS, "trace-report.jsonl");
	writeFileSync(reportPath, "");
	const writeTrace = (rows: readonly TraceRow[]) =>
		writeFileSync(
			tracePath,
			`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
		);
	/** A daemon replaying signed-in Codex; with `hold`, a page call waits before it commits. */
	const boot = async (hold = false) => {
		writeTrace(signedInCodexDiscoveryTrace());
		// Both page tools load the page in the installed browser.
		const configPath = join(harness.configDir, "daemon.json");
		writeFileSync(
			configPath,
			JSON.stringify({
				...JSON.parse(readFileSync(configPath, "utf8")),
				pageBrowserPath: executable,
			}),
		);
		await harness.restart({
			keepPort: true,
			startupTimeoutMs: TIMEOUT,
			runnerStartupTimeoutMs: TIMEOUT,
			serviceEnvironment: {
				CONDUIT_CODEX_APP_SERVER_TRACE: tracePath,
				CONDUIT_CODEX_APP_SERVER_TRACE_REPORT: reportPath,
				...(hold
					? { CONDUIT_TEST_PAGE_PUBLISH_BEFORE_COMMIT_MS: String(TIMEOUT) }
					: {}),
			},
		});
		const control = await harness.connect();
		await control.followSessions();
		control.followInstances();
		const account = codex(await control.waitFor((frame) => !!codex(frame)));
		if (!account) throw new Error("No Codex account");
		await codexModels(control, account.id);
		return { control, accountId: account.id };
	};

	const app = new AppPage(page);
	const steps: Record<string, unknown>[] = [];
	const report = {
		bead: "conduit-test-1h0n3.18",
		sessions: {} as Record<string, string>,
		pageId: "",
		pageUrl: "",
		shots: [] as string[],
		steps,
	};
	const anyCard = page.locator("[data-page-card]");
	// Its chips come only from the stored preview, so a row with them read page_previews.
	const previewRow = page.getByRole("button", { name: /^Previewed \d+ px, / });
	/** Opens the html_preview row and waits for both stored screenshots to load. */
	const openPreview = async () => {
		const toggle = page.locator("#messages .turn-activity-toggle").first();
		if ((await toggle.getAttribute("aria-expanded")) === "false")
			await toggle.click();
		await expect(previewRow).toHaveCount(1, { timeout: 30_000 });
		await previewRow.click();
		const shown = page.getByTestId("preview-detail").locator("img");
		await expect(shown).toHaveCount(2);
		const widths = () =>
			shown.evaluateAll((images) =>
				images.map((image) => (image as HTMLImageElement).naturalWidth),
			);
		await expect
			.poll(async () => (await widths()).every((width) => width > 0), {
				timeout: 30_000,
			})
			.toBe(true);
		return { screenshotWidths: await widths() };
	};
	const loadedCard = () =>
		page.locator(
			`[data-page-card="${report.pageId}"][data-page-state="loaded"]`,
		);
	const shot = async (name: string) => {
		const path = join(
			ARTIFACTS,
			`${String(steps.length + 1).padStart(2, "0")}-${name}.png`,
		);
		await page.screenshot({ path });
		return path;
	};
	/** The bytes the route serves for the card's frame, which must be the published page. */
	const served = async (slug = "process-test") => {
		const src = await page
			.locator(`[data-page-card="${report.pageId}"] iframe`)
			.getAttribute("src");
		if (!src) throw new Error("Card frame has no src");
		report.pageUrl ||= src;
		expect(src).toBe(report.pageUrl.replace("/p/process-test/", `/p/${slug}/`));
		const response = await fetch(new URL(src, harness.baseUrl));
		const body = await response.text();
		expect(response.status).toBe(200);
		expect(body).toContain(HEADING);
		return {
			status: response.status,
			sha256: createHash("sha256").update(body).digest("hex"),
		};
	};
	/** What the session's view shows once it has loaded, after a fresh navigation. */
	const view = async (step: string, label: string, card: boolean) => {
		const sessionId = report.sessions[label];
		if (!sessionId) throw new Error(`No session ${label}`);
		const slug = label === "across" ? OTHER : "process-test";
		await app.goto(`${harness.baseUrl}/s/${sessionId}?p=${slug}`);
		// A fork folds its inherited turns, cards included, under the prior conversation.
		if (["before", "after", "across"].includes(label)) {
			const fold = page.locator(".fork-context-toggle");
			if ((await fold.getAttribute("aria-expanded")) === "false")
				await fold.click();
			await expect(fold).toHaveAttribute("aria-expanded", "true");
		}
		await expect(app.messages).toContainText(PROMPT, { timeout: 30_000 });
		if (card) await expect(loadedCard()).toHaveCount(1, { timeout: 30_000 });
		else await expect(anyCard).toHaveCount(0);
		return {
			label,
			sessionId,
			card,
			route: card ? await served(slug) : undefined,
			preview: card ? await openPreview() : undefined,
			screenshot: await shot(`${step}-${label}`),
		};
	};
	const record = async (
		step: string,
		views: readonly (readonly [string, boolean])[],
		extra: Record<string, unknown> = {},
	) => {
		const shown = [];
		for (const [label, card] of views)
			shown.push(await view(step, label, card));
		steps.push({ step, views: shown, store: read(store), ...extra });
	};
	// Replays the stopped daemon's log and checks the transcript and its pages against live.
	const checkParity = async () => {
		const db = new DatabaseSync(store, { readOnly: true, timeout: 5_000 });
		const { projectId } = db
			.prepare("SELECT project_id AS projectId FROM events LIMIT 1")
			.get() as { projectId: string };
		db.close();
		const parity = await Effect.runPromise(
			verifyReplayParity(store, { projectId }),
		);
		const diffs = parity.diffs.map(
			({ table, key, fields, expected, actual }) => ({
				table,
				key,
				fields,
				values: fields.map((f) => [f, expected?.[f], actual?.[f]]),
			}),
		);
		// Read state (seen, unread) is written outside the log; the transcript and its pages are not.
		expect(
			diffs.filter(({ table }) =>
				[
					"pages",
					"page_previews",
					"messages",
					"message_parts",
					"turns",
				].includes(table),
			),
		).toEqual([]);
		expect(parity.danglingPartPointers).toEqual([]);
		return { diffs, counts: parity.counts };
	};

	try {
		// F1: the daemon dies while conduit's Page Tool holds the call before its commit.
		let { control, accountId } = await boot(true);
		const dropped = await control.createSession(
			"Dropped page",
			accountId,
			"codex",
			draft,
		);
		report.sessions["dropped"] = dropped;
		writeTrace(lost);
		await control.followSession(dropped);
		const submitted = await Effect.runPromise(
			control.rpc["input.submit"]({
				sessionId: dropped,
				originId: control.originId,
				inputId: randomUUID(),
				delivery: "queue",
				text: PROMPT,
			}),
		);
		expect(submitted.ok).toBe(true);
		await expect
			.poll(() => harness.logTail, { timeout: TIMEOUT, intervals: [20] })
			.toContain("page-publish-before-commit:");
		await harness.kill();
		const killed = read(store);
		expect(killed.blobs).toEqual([]);
		expect(killed.published).toEqual([]);
		expect(killed.pages).toEqual([]);
		steps.push({ step: "killed-with-call-in-flight", store: killed });

		({ control, accountId } = await boot());
		const source = await control.createSession(
			"Page",
			accountId,
			"codex",
			draft,
		);
		report.sessions["source"] = source;
		writeTrace(previewed);
		await control.send(source, PROMPT, TIMEOUT);
		const published = read(store);
		expect(published.previews.map(({ sessionId }) => sessionId)).toEqual([
			source,
		]);
		const shots = published.shots;
		report.shots = shots;
		expect(shots).toHaveLength(2);
		expect(published.blobs).toEqual(expect.arrayContaining(shots));
		expect(published.published.map(({ sessionId }) => sessionId)).toEqual([
			source,
		]);
		expect(published.pages).toHaveLength(1);
		const [{ pageId, pageHash, heights }] = published.pages as [
			Store["pages"][number],
		];
		report.pageId = pageId;
		expect(published.blobs).toContain(pageHash);
		expect(JSON.parse(heights)).toHaveLength(PAGE_MEASUREMENT_WIDTHS_PX.length);
		await record("published", [
			["source", true],
			["dropped", false],
		]);

		// F2: forks cut before and after the call.
		const history = await control.history(source);
		const userId = history.find(({ role }) => role === "user")?.id;
		const lastId = history.at(-1)?.id;
		if (!userId || !lastId) throw new Error("Missing Source messages");
		const fork = async (messageId: string) =>
			(
				await harness.requestRpc({
					_tag: "ForkSession",
					originId: control.originId,
					sessionId: source,
					messageId,
				})
			).sessionId;
		report.sessions["before"] = await fork(userId);
		report.sessions["after"] = await fork(lastId);
		// A fork into another project cuts at the last settled turn, after the call.
		const otherDir = join(harness.root, OTHER);
		mkdirSync(otherDir, { recursive: true });
		await harness.requestRpc({ _tag: "SaveProject", folders: [otherDir] });
		const moved = await harness.requestRpc({
			_tag: "ForkSession",
			originId: control.originId,
			sessionId: source,
			targetProjectSlug: OTHER,
		});
		expect(moved.projectSlug).toBe(OTHER);
		report.sessions["across"] = moved.sessionId;
		await record("forked", [
			["source", true],
			["before", false],
			["after", true],
			["across", true],
		]);
		expect(
			read(store)
				.previews.map(({ sessionId }) => sessionId)
				.sort(),
		).toEqual(
			[source, report.sessions["after"], report.sessions["across"]].sort(),
		);
		// The fork after the call opens its card at the heights the Source measured.
		expect(
			read(store).pages.map((row) => [row.sessionId, row.heights]),
		).toEqual(expect.arrayContaining([[report.sessions["after"], heights]]));

		// F3: the open view follows the head away from the call and back.
		await view("rewind", "source", true);
		await Effect.runPromise(
			rewindTo(control.rpc, { sessionId: source, messageId: userId }),
		);
		await expect(anyCard).toHaveCount(0, { timeout: 30_000 });
		steps.push({
			step: "rewound",
			views: [
				{
					label: "source",
					card: false,
					screenshot: await shot("rewound-source"),
				},
			],
			store: read(store),
		});
		await Effect.runPromise(undoNewestMove(control.rpc, { sessionId: source }));
		await expect(loadedCard()).toHaveCount(1, { timeout: 30_000 });
		steps.push({
			step: "undone",
			views: [
				{
					label: "source",
					card: true,
					route: await served(),
					screenshot: await shot("undone-source"),
				},
			],
			store: read(store),
		});

		// F4: a reload, then a daemon whose projections are rebuilt from the log.
		await page.reload();
		await expect(loadedCard()).toHaveCount(1, { timeout: 30_000 });
		steps.push({
			step: "reloaded",
			views: [
				{
					label: "source",
					card: true,
					route: await served(),
					screenshot: await shot("reloaded-source"),
				},
			],
			store: read(store),
		});
		const live = read(store);
		await harness.terminate();
		const parity = await checkParity();
		const reset = new DatabaseSync(store, { timeout: 5_000 });
		reset.exec("PRAGMA foreign_keys = OFF; BEGIN");
		// The run ledger and the history graph it seals are projected too; replayProjectionTables omits them.
		for (const table of [
			...replayProjectionTables,
			"run_ledger_entries",
			"run_ledger_records",
			"run_ledger_sessions",
			"history_nodes",
			"history_heads",
		])
			reset.exec(`DELETE FROM ${table}`);
		reset.exec(
			"DELETE FROM projector_cursors; DELETE FROM projection_failures; COMMIT",
		);
		reset.close();
		expect(read(store).pages).toEqual([]);
		expect(read(store).previews).toEqual([]);
		({ control } = await boot());
		await record(
			"rebuilt",
			[
				["source", true],
				["before", false],
				["after", true],
				["across", true],
				["dropped", false],
			],
			{ parity },
		);
		expect(read(store).pages).toEqual(live.pages);
		expect(read(store).previews).toEqual(live.previews);

		// F5: the Source goes; its forks hold the page event, so the sweep keeps the blob.
		const after = report.sessions["after"];
		const before = report.sessions["before"];
		const across = report.sessions["across"];
		if (!after || !before || !across) throw new Error("Missing forks");
		const forked = new DatabaseSync(store, { readOnly: true, timeout: 5_000 });
		const bound = (
			forked
				.prepare(
					"SELECT MAX(sequence) AS bound FROM events WHERE type = 'session.created' AND json_extract(data, '$.forkedFrom') = ?",
				)
				.get(source) as { bound: number }
		).bound;
		forked.close();
		await control.deleteSession(source);
		await expect
			.poll(() => drainable(store, [source], bound), { timeout: TIMEOUT })
			.toBe(0);
		const sourceDeleted = read(store);
		expect(sourceDeleted.sessions).not.toContain(source);
		expect(sourceDeleted.published.map(({ sessionId }) => sessionId)).toEqual([
			source,
		]);
		expect(
			sourceDeleted.pages.map(({ sessionId }) => sessionId).sort(),
		).toEqual([after, across].sort());
		expect(
			sourceDeleted.previews.map(({ sessionId }) => sessionId).sort(),
		).toEqual([after, across].sort());
		await record("source-deleted", [
			["after", true],
			["before", false],
			["across", true],
		]);
		await harness.terminate();
		const forkParity = await checkParity();
		({ control } = await boot());
		expect(read(store).blobs).toContain(pageHash);
		expect(read(store).blobs).toEqual(expect.arrayContaining(shots));
		await record(
			"swept-with-fork",
			[
				["after", true],
				["across", true],
			],
			{ parity: forkParity },
		);

		// F6: only the fork in another project still holds the Source's page event.
		for (const id of [after, before, dropped]) await control.deleteSession(id);
		await expect
			.poll(
				() =>
					drainable(store, [after, before, dropped]) +
					drainable(store, [source], bound),
				{ timeout: TIMEOUT },
			)
			.toBe(0);
		await harness.terminate();
		await boot();
		expect(read(store).published.map(({ sessionId }) => sessionId)).toEqual([
			source,
		]);
		expect(read(store).blobs).toContain(pageHash);
		expect(read(store).blobs).toEqual(expect.arrayContaining(shots));
		await record("swept-with-fork-elsewhere", [["across", true]]);

		// F7: with every session that names the page gone, retention and the sweep remove it.
		// The other project drains after this one, so the Source goes on the next start.
		await (await harness.connect(undefined, undefined, OTHER)).deleteSession(
			across,
		);
		await expect
			.poll(() => drainable(store, [across]), { timeout: TIMEOUT })
			.toBe(0);
		await harness.terminate();
		await boot();
		await expect
			.poll(() => drainable(store, [source]), { timeout: TIMEOUT })
			.toBe(0);
		await harness.terminate();
		await boot();
		const swept = read(store);
		expect(swept.published).toEqual([]);
		expect(swept.pages).toEqual([]);
		expect(swept.blobs).not.toContain(pageHash);
		expect(swept.previews).toEqual([]);
		expect(swept.shots).toEqual([]);
		expect(swept.blobs.filter((hash) => shots.includes(hash))).toEqual([]);
		const routes = [];
		for (const slug of ["process-test", OTHER]) {
			const url = report.pageUrl.replace("/p/process-test/", `/p/${slug}/`);
			const gone = await fetch(new URL(url, harness.baseUrl));
			expect(gone.status, url).toBe(404);
			routes.push({ url, status: gone.status });
		}
		await app.goto(`${harness.baseUrl}/?p=process-test`);
		steps.push({
			step: "swept",
			routes,
			screenshot: await shot("swept"),
			store: swept,
		});
		const hashes = new Set(
			steps.flatMap((step) =>
				Array.isArray(step["views"])
					? (step["views"] as { route?: { sha256: string } }[]).flatMap(
							({ route }) => (route ? [route.sha256] : []),
						)
					: [],
			),
		);
		expect(hashes.size).toBe(1);
	} finally {
		const output = join(ARTIFACTS, "evidence.json");
		writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
		await testInfo.attach("page-history", {
			path: output,
			contentType: "application/json",
		});
	}
});
