// conduit-test-cjak5.7: a new-worktree send shows its Preparing session at once
// on every client and becomes ready in place, or returns to its draft.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as SqliteNode from "@effect/sql-sqlite-node/SqliteClient";
import type { Page } from "@playwright/test";
import { Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { assertAttachmentCatalogue } from "../../helpers/attachment-catalogue.js";
import type { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { claudeModels, pickClaudeModel } from "../helpers/draft-model.js";
import { openCheckoutDetails } from "../helpers/model-picker.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

test.use({
	startHarness: false,
	harnessOptions: { restartProof: true, capabilityModels: claudeModels },
});
// Both scenarios write one artifact, so they run in order in one worker.
test.describe.configure({ mode: "serial" });

const ARTIFACT = "test-results/conduit-test-cjak5.7-launch.json";
const artifact: Record<string, unknown> = { bead: "conduit-test-cjak5.7" };
const record = (scenario: string, evidence: Record<string, unknown>) => {
	artifact[scenario] = evidence;
	mkdirSync(dirname(ARTIFACT), { recursive: true });
	writeFileSync(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
};

function repository(folder: string) {
	const env = { ...process.env };
	for (const name of Object.keys(env))
		if (name.startsWith("GIT_")) delete env[name];
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", folder, ...args], {
			env,
			encoding: "utf8",
		});
	git("init", "-b", "main");
	return {
		git,
		commit: (...args: string[]) =>
			git(
				"-c",
				"user.name=Launch test",
				"-c",
				"user.email=launch@example.test",
				"-c",
				"core.hooksPath=/dev/null",
				"commit",
				"-q",
				...args,
			),
		state: () => ({
			worktrees: git("worktree", "list", "--porcelain"),
			branches: git("for-each-ref", "--format=%(refname)", "refs/heads"),
		}),
	};
}

const gateOf = (harness: ProcessHarness) => join(harness.root, "gate-open");

/** A repository whose checkout of gated.txt waits for the gate file, holding a launch in Preparing. */
function gatedRepository(folder: string, gate: string) {
	const repo = repository(folder);
	writeFileSync(join(folder, ".gitattributes"), "gated.txt filter=gate\n");
	writeFileSync(join(folder, "gated.txt"), "gated\n");
	writeFileSync(join(folder, "README.md"), "main\n");
	repo.git("add", ".");
	repo.commit("-m", "Initial commit");
	repo.git(
		"config",
		"filter.gate.smudge",
		`while [ ! -e '${gate}' ]; do sleep 0.05; done; cat`,
	);
	return repo;
}

// A failed scenario must not leave Git checkouts waiting on its gate.
test.afterEach(({ harness }) => {
	if (existsSync(harness.root)) writeFileSync(gateOf(harness), "");
});

function withStore<A>(
	harness: ProcessHarness,
	read: (db: DatabaseSync) => A,
): A {
	const db = new DatabaseSync(harness.daemonStorePath(), { timeout: 5_000 });
	try {
		return read(db);
	} finally {
		db.close();
	}
}

const launchOf = (harness: ProcessHarness, sessionId: string) =>
	withStore(harness, (db) => ({
		row: db
			.prepare(
				"SELECT launch_kind, launch_started_at, launch_ready_at FROM sessions WHERE id = ?",
			)
			.get(sessionId),
		events: db
			.prepare("SELECT type FROM events WHERE session_id = ? ORDER BY sequence")
			.all(sessionId)
			.map((event) => String(event["type"])),
		directory: db
			.prepare(
				"SELECT json_extract(data, '$.intent.directory') AS directory FROM events WHERE session_id = ? AND type = 'session.workspace_reserved' ORDER BY sequence DESC LIMIT 1",
			)
			.get(sessionId)?.["directory"],
	}));

const sessionRows = (page: Page) =>
	page.locator("#session-list .session-item[data-session-id]");
const draftRow = (page: Page, draftId: string) =>
	page.locator(`[data-testid="draft-row"][data-draft-id="${draftId}"]`);

/** Times the send click and the first session row in the page's own clock. */
async function timeLaunch(page: Page) {
	await page.evaluate(() => {
		const times: { click?: number; row?: number; rowSeen: boolean } = {
			rowSeen: false,
		};
		Object.assign(window, { launchTimes: times });
		document.addEventListener(
			"click",
			() => {
				times.click ??= performance.now();
			},
			{ capture: true },
		);
		new MutationObserver(() => {
			if (
				document.querySelector("#session-list .session-item[data-session-id]")
			) {
				times.rowSeen = true;
				if (times.click !== undefined) times.row ??= performance.now();
			}
		}).observe(document.body, { childList: true, subtree: true });
	});
	return () =>
		page.evaluate(
			() =>
				(
					window as unknown as {
						launchTimes: { click?: number; row?: number; rowSeen: boolean };
					}
				).launchTimes,
		);
}

/** The launch's Git progress from the server, on the row's preparing look and the session's rail. */
async function expectCheckingOut(view: Page) {
	const row = sessionRows(view).first();
	await expect(row).toHaveAttribute("data-preparing", "");
	await expect(row.getByTestId("session-launch-line")).toContainText(
		"Checking out files",
	);
	await expect(view.getByTestId("launch-rail-line")).toContainText(
		"Checking out files",
	);
}

/** Fork, settle, move, terminal and diff: held while the session prepares, open once it is ready. */
async function expectSessionActions(page: Page, open: boolean) {
	for (const view of ["terminal", "diff"]) {
		const toggle = page.getByTestId(`views-rail-${view}`);
		if (open) await expect(toggle).toBeEnabled();
		else await expect(toggle).toBeDisabled();
	}
	await page.getByTestId("views-rail-files").click();
	const diffTab = page
		.getByRole("tablist", { name: "Right pane" })
		.getByRole("tab", { name: "Diff", exact: true });
	if (open) await expect(diffTab).toBeEnabled();
	else await expect(diffTab).toBeDisabled();
	await page.getByTestId("right-pane-close").click();
	const row = sessionRows(page).first();
	await row.hover();
	await row.locator(".session-more-btn").click();
	for (const action of ["session-ctx-fork", "session-ctx-settle"]) {
		const tile = page.getByTestId(action);
		if (open) await expect(tile).not.toHaveAttribute("aria-disabled", "true");
		else await expect(tile).toHaveAttribute("aria-disabled", "true");
	}
	await page.keyboard.press("Escape");
	const details = await openCheckoutDetails(page);
	await expect(
		details.getByRole("heading", { name: "Worktrees", exact: true }),
	).toHaveCount(open ? 1 : 0);
	if (open)
		await expect(details.getByTestId("picker-worktree").first()).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(details).toBeHidden();
}

async function chooseNewWorktree(page: Page, base?: string) {
	await pickClaudeModel(page);
	await page.getByTestId("draft-start-chip").click();
	await page
		.getByRole("menuitem", { name: "New worktree", exact: true })
		.click();
	if (base === undefined) return;
	await page.getByTestId("draft-base-branch-chip").click();
	await page.getByRole("menuitemradio", { name: base, exact: true }).click();
	await expect(page.getByTestId("draft-base-branch-chip")).toHaveText(
		`from ${base}`,
	);
}

test("a new worktree send shows its preparing session on every client at once, survives a reload, and becomes ready in place", async ({
	harness,
	page,
	browser,
}, testInfo) => {
	const gate = gateOf(harness);
	const repo = gatedRepository(harness.projectDir, gate);
	// An edit in the project's own checkout, which the session's diff must not show.
	writeFileSync(join(harness.projectDir, "README.md"), "main checkout edit\n");
	await harness.restart();

	const rpc = await harness.connect();
	const draftId = randomUUID();
	const text = "Work in a worktree of your own";
	await Effect.runPromise(
		rpc.rpc.SyncInputDraft({
			key: { draft: draftId },
			text,
			projectSlug: "process-test",
			originId: rpc.originId,
		}),
	);
	const route = `${harness.baseUrl}/draft/${draftId}?p=process-test`;
	const otherContext = await browser.newContext({
		viewport: page.viewportSize(),
	});
	const other = await otherContext.newPage();
	const sender = new AppPage(page);
	const watcher = new AppPage(other);
	await sender.goto(route);
	await watcher.goto(route);
	await expect(sender.input).toHaveValue(text);
	await expect(watcher.input).toHaveValue(text);
	await chooseNewWorktree(page);
	const shots: Record<string, string> = {};
	const shoot = async (name: string, target: Page) => {
		const path = testInfo.outputPath(`${name}.png`);
		await target.screenshot({ path, animations: "disabled" });
		shots[name] = path;
	};

	const times = await timeLaunch(page);
	await sender.sendBtn.click();
	// The row and the move off the draft come from the launch's first commit, before Git finishes.
	for (const view of [page, other]) {
		await expect(sessionRows(view)).toHaveCount(1);
		await expect(draftRow(view, draftId)).toHaveCount(0);
	}
	const launched = await times();
	const sessionId = String(
		await sessionRows(page).first().getAttribute("data-session-id"),
	);
	const sessionPath = new RegExp(`/s/${sessionId}(?:[?#]|$)`);
	for (const view of [page, other]) await expect(view).toHaveURL(sessionPath);
	expect(existsSync(gate)).toBe(false);
	const preparing = launchOf(harness, sessionId);
	expect(preparing.row).toMatchObject({
		launch_kind: "new-worktree",
		launch_ready_at: null,
	});
	expect(preparing.events).toContain("session.workspace_reserved");
	expect(preparing.events).not.toContain("session.launch_ready");
	const directory = String(preparing.directory);
	expect(directory).not.toBe(harness.projectDir);
	// Both clients follow Git, held at the gated file, and show the queued first message.
	for (const view of [page, other]) {
		await expectCheckingOut(view);
		await expect(view.getByTestId("pending-input-text")).toHaveText(text);
	}
	await shoot("preparing-sender", page);
	await shoot("preparing-watcher", other);

	// A reload while Preparing keeps the row, the progress and the queued first message.
	await other.reload();
	await expect(sessionRows(other)).toHaveCount(1);
	await expectCheckingOut(other);
	await expect(other.getByTestId("pending-input-text")).toHaveText(text);
	await shoot("preparing-after-reload", other);
	await expectSessionActions(page, false);

	// A terminal and a diff asked for while Preparing wait for the worktree.
	const terminal = Effect.runPromise(
		rpc.rpc.CreatePty({ originId: rpc.originId, sessionId }),
	);
	const diff = Effect.runPromise(
		rpc.rpc.SessionDiffList({ sessionId, scope: { kind: "unstaged" } }),
	);
	const cursor = rpc.frames.length;
	expect(launchOf(harness, sessionId).row).toMatchObject({
		launch_ready_at: null,
	});

	writeFileSync(gate, "");
	await expect
		.poll(() => launchOf(harness, sessionId).events, { timeout: 60_000 })
		.toContain("session.launch_ready");
	for (const view of [page, other]) {
		await expect(view).toHaveURL(sessionPath);
		await expect(sessionRows(view)).toHaveCount(1);
		await expect(sessionRows(view).first()).toHaveAttribute(
			"data-session-id",
			sessionId,
		);
		await expect(sessionRows(view).first()).not.toHaveAttribute(
			"data-preparing",
		);
		await expect(view.locator(".msg-user")).toContainText(text);
	}
	await expectSessionActions(page, true);
	// The first turn runs in the worktree.
	await expect
		.poll(
			() =>
				harness.marks.flatMap((mark) =>
					mark.kind === "query" && mark.runnerSessionId === sessionId
						? [(JSON.parse(mark.optionsJson) as { cwd?: string }).cwd]
						: [],
				),
			{ timeout: 60_000 },
		)
		.toContain(directory);

	await terminal;
	const upsert = await rpc.waitFor(
		(frame) => frame["type"] === "pty" && frame["_tag"] === "upsert",
		cursor,
	);
	const ptyId = String((upsert["item"] as { id: string }).id);
	await rpc.inputPty(ptyId, "pwd\n");
	await rpc.waitFor(
		(frame) =>
			frame["type"] === "pty" &&
			frame["_tag"] === "output" &&
			frame["ptyId"] === ptyId &&
			String(frame["data"]).includes(directory),
		cursor,
	);
	// The diff runs Git in the worktree: the project checkout's edit is not in it, the worktree's is.
	const listing = await diff;
	expect(listing.folders).toEqual([
		expect.objectContaining({ folder: harness.projectDir, files: [] }),
	]);
	writeFileSync(join(directory, "README.md"), "worktree edit\n");
	const edited = await Effect.runPromise(
		rpc.rpc.SessionDiffList({ sessionId, scope: { kind: "unstaged" } }),
	);
	expect(edited.folders).toEqual([
		expect.objectContaining({
			folder: harness.projectDir,
			files: [expect.objectContaining({ path: "README.md" })],
		}),
	]);
	expect(readFileSync(join(directory, "gated.txt"), "utf8")).toBe("gated\n");
	await shoot("ready-sender", page);
	await shoot("ready-watcher", other);
	await otherContext.close();

	record("gateHeld", {
		sessionId,
		directory,
		clickToRowMs:
			launched.click !== undefined && launched.row !== undefined
				? launched.row - launched.click
				: null,
		eventsWhilePreparing: preparing.events,
		eventsAfterReady: launchOf(harness, sessionId).events,
		diffWhilePreparing: listing.folders,
		diffAfterWorktreeEdit: edited.folders,
		...repo.state(),
		shots,
	});
});

const bytes = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
	"base64",
);

/** The images the provider received for one input. */
function providerImages(harness: ProcessHarness, inputId: string) {
	const path = join(harness.root, "sdk-proof.ndjson");
	if (!existsSync(path)) return [];
	return readAppendedText(path)
		.split("\n")
		.filter(Boolean)
		.map((line): Record<string, unknown> => JSON.parse(line))
		.filter(
			(mark) => mark["kind"] === "input-content" && mark["inputId"] === inputId,
		)
		.flatMap((mark) =>
			Array.isArray(mark["content"]) ? (mark["content"] as unknown[]) : [],
		)
		.filter(
			(block) =>
				typeof block === "object" &&
				block !== null &&
				"type" in block &&
				block.type === "image",
		);
}

test("a bad base branch returns the preparing session to its draft on every client, and an edit and a resend start it", async ({
	harness,
	page,
	browser,
}, testInfo) => {
	const repo = repository(harness.projectDir);
	repo.commit("--allow-empty", "-m", "Initial commit");
	repo.git("branch", "doomed-base");
	await harness.restart();

	const rpc = await harness.connect();
	const draftId = randomUUID();
	const text = "Start from a branch that is about to vanish";
	await Effect.runPromise(
		rpc.rpc.AddDraftAttachment({
			key: { draft: draftId },
			id: randomUUID(),
			name: "launch.png",
			mime: "image/png",
			dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
			projectSlug: "process-test",
		}),
	);
	await Effect.runPromise(
		rpc.rpc.SyncInputDraft({
			key: { draft: draftId },
			text,
			projectSlug: "process-test",
			originId: rpc.originId,
		}),
	);
	const route = `${harness.baseUrl}/draft/${draftId}?p=process-test`;
	const otherContext = await browser.newContext({
		viewport: page.viewportSize(),
	});
	const other = await otherContext.newPage();
	const sender = new AppPage(page);
	const watcher = new AppPage(other);
	const chips = (view: Page) => view.locator("#image-preview .paste-thumb");
	const launchError = (view: Page) => view.getByTestId("composer-launch-error");
	const draftPath = new RegExp(`/draft/${draftId}(?:[?#]|$)`);
	await sender.goto(route);
	await watcher.goto(route);
	for (const view of [page, other]) await expect(chips(view)).toHaveCount(1);
	await chooseNewWorktree(page, "doomed-base");
	const shots: Record<string, string> = {};
	const shoot = async (name: string, target: Page) => {
		const path = testInfo.outputPath(`${name}.png`);
		await target.screenshot({ path, animations: "disabled" });
		shots[name] = path;
	};

	// The base vanishes after the pick, so the launch fails at its Git step.
	repo.git("branch", "-D", "doomed-base");
	const before = repo.state();
	const watched = await timeLaunch(other);
	await sender.sendBtn.click();
	const error = "Local base branch does not exist or is invalid: doomed-base";
	for (const [view, app] of [
		[page, sender],
		[other, watcher],
	] as const) {
		await expect(launchError(view)).toContainText(error);
		await expect(view).toHaveURL(draftPath);
		await expect(app.input).toHaveValue(text);
		await expect(chips(view)).toHaveCount(1);
		await expect(draftRow(view, draftId)).toHaveCount(1);
		await expect(sessionRows(view)).toHaveCount(0);
	}
	const watcherTimes = await watched();
	const failed = withStore(harness, (db) => ({
		sessions: db.prepare("SELECT id FROM sessions").all(),
		deleted: db
			.prepare(
				"SELECT session_id AS sessionId, json_extract(data, '$.cause') AS cause FROM events WHERE type = 'session.deleted'",
			)
			.all(),
		draft: db
			.prepare(
				"SELECT text, launch_error, promoted_session_id FROM input_drafts WHERE draft_key = ?",
			)
			.get(draftId),
	}));
	expect(failed.sessions).toEqual([]);
	expect(failed.deleted).toEqual([
		{ sessionId: expect.any(String), cause: "launch-failed" },
	]);
	expect(failed.draft).toEqual({
		text,
		launch_error: error,
		promoted_session_id: null,
	});
	expect(repo.state()).toEqual(before);
	await shoot("failed-sender", page);
	await shoot("failed-watcher", other);

	// An edit in the browser that did not send clears the error everywhere.
	await watcher.input.fill(`${text} now`);
	for (const view of [page, other])
		await expect(launchError(view)).toHaveCount(0);
	await expect(sender.input).toHaveValue(`${text} now`);

	// Sending again starts it, with its image, once the base exists.
	repo.git("branch", "doomed-base");
	await sender.sendBtn.click();
	await expect(page).not.toHaveURL(draftPath);
	await expect(page).toHaveURL(/\/s\/[^/?]+/);
	const sessionId = String(
		await sessionRows(page).first().getAttribute("data-session-id"),
	);
	await expect
		.poll(() => launchOf(harness, sessionId).events, { timeout: 60_000 })
		.toContain("session.launch_ready");
	for (const view of [page, other])
		await expect(view.locator(".msg-user")).toContainText(`${text} now`);
	const inputId = String(
		withStore(harness, (db) =>
			db
				.prepare(
					"SELECT json_extract(data, '$.inputId') AS inputId FROM events WHERE session_id = ? AND type = 'input.admitted'",
				)
				.get(sessionId),
		)?.["inputId"],
	);
	await expect
		.poll(() => providerImages(harness, inputId), { timeout: 30_000 })
		.toHaveLength(1);
	const catalogue = await Effect.runPromise(
		assertAttachmentCatalogue.pipe(
			Effect.provide(
				SqliteNode.layer({
					filename: harness.daemonStorePath(),
					readonly: true,
				}).pipe(Layer.provide(Reactivity.layer)),
			),
			Effect.scoped,
		),
	);
	expect(catalogue).toEqual([]);
	await shoot("resent-sender", page);
	await otherContext.close();

	record("badBase", {
		error,
		failed,
		watcherSawPreparingRow: watcherTimes.rowSeen,
		resentSessionId: sessionId,
		eventsAfterResend: launchOf(harness, sessionId).events,
		imageHash: createHash("sha256")
			.update("image/png\0")
			.update(bytes)
			.digest("hex"),
		...repo.state(),
		shots,
	});
});

const RESTARTED = "Conduit restarted while preparing this session";

/** Sends a draft with an image into a new worktree of `projectSlug`, and waits for Git to hold it at the gate. */
async function launchToGate(
	harness: ProcessHarness,
	page: Page,
	projectSlug: string,
	repo: ReturnType<typeof repository>,
) {
	const rpc = await harness.connect();
	const draftId = randomUUID();
	const text = `Prepare a worktree of ${projectSlug}`;
	await Effect.runPromise(
		rpc.rpc.AddDraftAttachment({
			key: { draft: draftId },
			id: randomUUID(),
			name: "launch.png",
			mime: "image/png",
			dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
			projectSlug,
		}),
	);
	await Effect.runPromise(
		rpc.rpc.SyncInputDraft({
			key: { draft: draftId },
			text,
			projectSlug,
			originId: rpc.originId,
		}),
	);
	const app = new AppPage(page);
	await app.goto(`${harness.baseUrl}/draft/${draftId}?p=${projectSlug}`);
	await expect(app.input).toHaveValue(text);
	await chooseNewWorktree(page);
	await app.sendBtn.click();
	const preparing = () =>
		withStore(harness, (db) =>
			db
				.prepare(
					"SELECT id FROM sessions WHERE project_id = ? AND launch_started_at IS NOT NULL AND launch_ready_at IS NULL",
				)
				.all(projectSlug)
				.map((row) => String(row["id"])),
		);
	await expect.poll(preparing).toHaveLength(1);
	const [sessionId = ""] = preparing();
	// The reservation commits just after the row shows.
	await expect
		.poll(() => launchOf(harness, sessionId).directory)
		.toEqual(expect.any(String));
	const directory = String(launchOf(harness, sessionId).directory);
	// Git lists the worktree once it checks out, and the checkout waits at the gate.
	await expect
		.poll(() => repo.state().worktrees, { timeout: 30_000 })
		.toContain(`worktree ${directory}`);
	return { projectSlug, draftId, text, sessionId, directory };
}

type Launch = Awaited<ReturnType<typeof launchToGate>>;

/** What the store holds of these launches: none still preparing, each deletion, each draft. */
const endingsOf = (harness: ProcessHarness, launches: readonly Launch[]) =>
	withStore(harness, (db) => ({
		preparing: db
			.prepare(
				"SELECT id FROM sessions WHERE launch_started_at IS NOT NULL AND launch_ready_at IS NULL",
			)
			.all(),
		deleted: launches.map(({ sessionId }) =>
			db
				.prepare(
					"SELECT json_extract(data, '$.cause') AS cause, json_extract(data, '$.returnedTo') AS returnedTo, created_at AS at FROM events WHERE session_id = ? AND type = 'session.deleted'",
				)
				.all(sessionId),
		),
		drafts: launches.map(({ draftId }) => ({
			...db
				.prepare(
					"SELECT text, launch_error, promoted_session_id FROM input_drafts WHERE draft_key = ?",
				)
				.get(draftId),
			attachments: db
				.prepare(
					"SELECT COUNT(*) AS count FROM draft_attachments WHERE draft_key = ? AND state = 'live'",
				)
				.get(draftId)?.["count"],
		})),
	}));

const expectEnded = (
	endings: ReturnType<typeof endingsOf>,
	launches: readonly Launch[],
) => {
	expect(endings.preparing).toEqual([]);
	expect(endings.deleted).toEqual(
		launches.map(({ draftId }) => [
			{ cause: "launch-failed", returnedTo: draftId, at: expect.any(Number) },
		]),
	);
	expect(endings.drafts).toEqual(
		launches.map(({ text }) => ({
			text,
			launch_error: RESTARTED,
			promoted_session_id: null,
			attachments: 1,
		})),
	);
};

/** The process groups of Git checkouts into `directories`: each holds Git and the filter it runs. */
const processes = () =>
	execFileSync("ps", ["-axww", "-o", "pid=,pgid=,command="], {
		encoding: "utf8",
	})
		.split("\n")
		.flatMap((line) => {
			const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
			return match
				? [
						{
							pid: Number(match[1]),
							pgid: Number(match[2]),
							command: String(match[3]),
						},
					]
				: [];
		});
const checkoutGroups = (directories: readonly string[]) =>
	new Set(
		processes()
			.filter(({ command }) =>
				directories.some((directory) =>
					command.includes(`worktree add -- ${directory} `),
				),
			)
			.map(({ pgid }) => pgid),
	);
const inGroups = (groups: ReadonlySet<number>) =>
	processes().filter(({ pgid }) => groups.has(pgid));

/** Where the launch's Git work could show: its worktree and branch, and its folder. */
const leftovers = (
	repos: readonly ReturnType<typeof repository>[],
	launches: readonly Launch[],
) =>
	launches.map(({ directory }, index) => ({
		...repos[index]?.state(),
		folderExists: existsSync(directory),
	}));

/** When the first request the server accepts at `url` was sent. */
async function firstAcceptedRequest(url: string) {
	let sentAt = 0;
	await expect
		.poll(
			() => {
				sentAt = Date.now();
				return fetch(url).then(
					() => true,
					() => false,
				);
			},
			{ intervals: [10], timeout: 60_000 },
		)
		.toBe(true);
	return sentAt;
}

const cleanRepository = (launch: Launch) => ({
	worktrees: expect.not.stringContaining(launch.directory),
	branches: "refs/heads/main\n",
	folderExists: false,
});

test("a daemon killed while launches prepare ends them in every project before it serves, and no worktree comes back", async ({
	harness,
	page,
}) => {
	const gate = gateOf(harness);
	const otherFolder = join(harness.root, "project-b");
	mkdirSync(otherFolder);
	const repos = [
		gatedRepository(harness.projectDir, gate),
		gatedRepository(otherFolder, gate),
	] as const;
	await harness.restart();
	const { savedSlug } = await harness.requestRpc({
		_tag: "SaveProject",
		folders: [otherFolder],
		title: "project-b",
	});
	const launches = [
		await launchToGate(harness, page, "process-test", repos[0]),
		await launchToGate(harness, page, savedSlug, repos[1]),
	];
	const directories = launches.map(({ directory }) => directory);
	const groups = checkoutGroups(directories);
	expect(groups.size).toBe(2);

	await harness.kill();
	const orphaned = inGroups(groups);
	// The restart reuses the port, so the first request it accepts is the one this loop sends.
	const restarted = harness.restart({ keepPort: true });
	const firstAccepted = await firstAcceptedRequest(`${harness.baseUrl}/health`);
	const atFirstRequest = endingsOf(harness, launches);
	const leftAtFirstRequest = leftovers(repos, launches);
	await restarted;
	expectEnded(atFirstRequest, launches);
	for (const [index, deleted] of atFirstRequest.deleted.entries())
		expect(
			deleted[0]?.["at"],
			`${launches[index]?.projectSlug} ended before the first request`,
		).toBeLessThanOrEqual(firstAccepted);
	expect(leftAtFirstRequest).toEqual(launches.map(cleanRepository));

	// Git left running by the killed daemon finishes its checkout once the gate opens.
	writeFileSync(gate, "");
	await expect.poll(() => inGroups(groups), { timeout: 30_000 }).toEqual([]);
	const afterGate = leftovers(repos, launches);
	expect(afterGate).toEqual(launches.map(cleanRepository));

	// The project the probe opened shows its draft back with the error.
	const [first] = launches;
	const app = new AppPage(page);
	await app.goto(
		`${harness.baseUrl}/draft/${first?.draftId}?p=${first?.projectSlug}`,
	);
	await expect(app.input).toHaveValue(first?.text ?? "");
	await expect(page.getByTestId("composer-launch-error")).toContainText(
		RESTARTED,
	);

	record("killedMidLaunch", {
		launches,
		orphanedAfterKill: orphaned,
		firstAccepted,
		atFirstRequest,
		leftAtFirstRequest,
		afterGate,
	});
});

test("a daemon stopped while a launch prepares ends it, so the next start has no preparing row and the draft is back", async ({
	harness,
	page,
}) => {
	const repo = gatedRepository(harness.projectDir, gateOf(harness));
	await harness.restart();
	const launch = await launchToGate(harness, page, "process-test", repo);
	const groups = checkoutGroups([launch.directory]);

	await harness.terminate();
	const atStop = endingsOf(harness, [launch]);
	expectEnded(atStop, [launch]);
	const leftAtStop = leftovers([repo], [launch]);
	expect(leftAtStop).toEqual([cleanRepository(launch)]);
	const running = inGroups(groups);
	expect(running).toEqual([]);

	await harness.restart();
	expect(endingsOf(harness, [launch])).toEqual(atStop);
	const app = new AppPage(page);
	await app.goto(`${harness.baseUrl}/draft/${launch.draftId}?p=process-test`);
	await expect(app.input).toHaveValue(launch.text);
	await expect(page.getByTestId("composer-launch-error")).toContainText(
		RESTARTED,
	);

	record("stoppedMidLaunch", { launch, atStop, leftAtStop, running });
});

/** Deletes `sessionId` from the sidebar's menu, keeping any worktree the ask offers. */
async function deleteFromSidebar(page: Page, sessionId: string) {
	// A row that re-renders, as a turn ends, closes its open menu; open it again.
	await expect(async () => {
		await page
			.locator(`#session-list [data-session-id="${sessionId}"]`)
			.click({ button: "right" });
		await page.getByTestId("session-ctx-delete").click({ timeout: 2_000 });
	}).toPass();
	const prompt = page.locator("#confirm-modal");
	await expect(prompt).toBeVisible();
	const keep = prompt.getByRole("radio", {
		name: "Keep worktrees",
		exact: true,
	});
	if ((await keep.count()) > 0) await keep.click();
	await page.getByTestId("confirm-modal-action").click();
}

test("deleting a preparing session stops its launch and leaves no draft, worktree or branch on any client; just after ready it is an ordinary delete", async ({
	harness,
	page,
	browser,
}) => {
	const gate = gateOf(harness);
	const repo = gatedRepository(harness.projectDir, gate);
	await harness.restart();
	const launch = await launchToGate(harness, page, "process-test", repo);
	const groups = checkoutGroups([launch.directory]);
	expect(groups.size).toBe(1);
	const otherContext = await browser.newContext({
		viewport: page.viewportSize(),
	});
	const other = await otherContext.newPage();
	const sessionPath = new RegExp(`/s/${launch.sessionId}(?:[?#]|$)`);
	const draftPath = new RegExp(`/draft/${launch.draftId}(?:[?#]|$)`);
	await other.goto(`${harness.baseUrl}/s/${launch.sessionId}?p=process-test`);
	for (const view of [page, other]) {
		await expect(view).toHaveURL(sessionPath);
		await expect(sessionRows(view)).toHaveCount(1);
	}

	// Delete is cancel: the row goes on every client and the draft stays discarded.
	await deleteFromSidebar(page, launch.sessionId);
	for (const view of [page, other]) {
		await expect(sessionRows(view)).toHaveCount(0);
		await expect(draftRow(view, launch.draftId)).toHaveCount(0);
		await expect(view).not.toHaveURL(sessionPath);
		await expect(view).not.toHaveURL(draftPath);
	}
	const discarded = [{ attachments: 0 }];
	const atDelete = endingsOf(harness, [launch]);
	expect(atDelete).toEqual({
		preparing: [],
		deleted: [[{ cause: "user", returnedTo: null, at: expect.any(Number) }]],
		drafts: discarded,
	});
	// The launch's Git stops with it, and nothing it made is left.
	const running = inGroups(groups);
	expect(running).toEqual([]);
	const leftAtDelete = leftovers([repo], [launch]);
	expect(leftAtDelete).toEqual([cleanRepository(launch)]);

	// Opening the gate brings nothing back, and no ready commit follows the delete.
	writeFileSync(gate, "");
	const afterGate = leftovers([repo], [launch]);
	expect(afterGate).toEqual([cleanRepository(launch)]);
	const events = launchOf(harness, launch.sessionId).events;
	expect(events).not.toContain("session.launch_ready");
	expect(events.at(-1)).toBe("session.deleted");
	expect(endingsOf(harness, [launch]).drafts).toEqual(discarded);

	// Deleted once ready, a session goes as any session does: its worktree is kept when asked.
	const readyDraft = randomUUID();
	const rpc = await harness.connect();
	await Effect.runPromise(
		rpc.rpc.SyncInputDraft({
			key: { draft: readyDraft },
			text: "Ready before the delete",
			projectSlug: "process-test",
			originId: rpc.originId,
		}),
	);
	const app = new AppPage(page);
	await app.goto(`${harness.baseUrl}/draft/${readyDraft}?p=process-test`);
	await expect(app.input).toHaveValue("Ready before the delete");
	await chooseNewWorktree(page);
	await app.sendBtn.click();
	await expect(sessionRows(page)).toHaveCount(1);
	const readyId = String(
		await sessionRows(page).first().getAttribute("data-session-id"),
	);
	await expect
		.poll(() => launchOf(harness, readyId).events)
		.toContain("session.launch_ready");
	const readyDirectory = String(launchOf(harness, readyId).directory);
	await deleteFromSidebar(page, readyId);
	for (const view of [page, other])
		await expect(sessionRows(view)).toHaveCount(0);
	const ready = { ...launch, sessionId: readyId, draftId: readyDraft };
	const afterReadyDelete = endingsOf(harness, [ready]);
	expect(afterReadyDelete.deleted).toEqual([
		[{ cause: "user", returnedTo: null, at: expect.any(Number) }],
	]);
	expect(afterReadyDelete.drafts).toEqual(discarded);
	expect(repo.state().worktrees).toContain(`worktree ${readyDirectory}`);
	await otherContext.close();

	record("deletedWhilePreparing", {
		launch,
		atDelete,
		running,
		leftAtDelete,
		afterGate,
		events,
		deletedAfterReady: {
			sessionId: readyId,
			directory: readyDirectory,
			events: launchOf(harness, readyId).events,
			...afterReadyDelete,
			...repo.state(),
		},
	});
});

test("a launch that fails returns what was typed and attached in its preparing session to the draft, after the first message", async ({
	harness,
	page,
}) => {
	const gate = gateOf(harness);
	const repo = gatedRepository(harness.projectDir, gate);
	// Opened with "fail", the gate fails the checkout, and with it the launch.
	repo.git(
		"config",
		"filter.gate.smudge",
		`while [ ! -e '${gate}' ]; do sleep 0.05; done; grep -q fail '${gate}' && exit 1; cat`,
	);
	repo.git("config", "filter.gate.required", "true");
	await harness.restart();
	const before = repo.state();
	const launch = await launchToGate(harness, page, "process-test", repo);
	await expect(page).toHaveURL(new RegExp(`/s/${launch.sessionId}(?:[?#]|$)`));

	const app = new AppPage(page);
	const chips = page.locator("#image-preview .paste-thumb");
	const typed = "Then run the tests";
	await app.input.fill(typed);
	await page
		.locator("input[type=file]")
		.last()
		.setInputFiles({ name: "typed.png", mimeType: "image/png", buffer: bytes });
	const sessionDraft = () =>
		withStore(harness, (db) => ({
			...db
				.prepare("SELECT text FROM input_drafts WHERE draft_key = ?")
				.get(launch.sessionId),
			attachments: db
				.prepare(
					"SELECT name FROM draft_attachments WHERE draft_key = ? AND state = 'live'",
				)
				.all(launch.sessionId),
		}));
	await expect
		.poll(sessionDraft)
		.toEqual({ text: typed, attachments: [{ name: "typed.png" }] });

	writeFileSync(gate, "fail");
	const returned = `${launch.text}\n\n${typed}`;
	await expect(page).toHaveURL(
		new RegExp(`/draft/${launch.draftId}(?:[?#]|$)`),
	);
	await expect(page.getByTestId("composer-launch-error")).toBeVisible();
	await expect(app.input).toHaveValue(returned);
	await expect(chips).toHaveCount(2);
	const ended = endingsOf(harness, [launch]);
	expect(ended).toEqual({
		preparing: [],
		deleted: [
			[
				{
					cause: "launch-failed",
					returnedTo: launch.draftId,
					at: expect.any(Number),
				},
			],
		],
		drafts: [
			{
				text: returned,
				launch_error: expect.any(String),
				promoted_session_id: null,
				attachments: 2,
			},
		],
	});
	expect(sessionDraft()).toEqual({ attachments: [] });
	expect(repo.state()).toEqual(before);

	record("typedWhilePreparing", { launch, typed, ended, ...repo.state() });
});

// conduit-test-cjak5.9: measured at 68-96 ms over four runs on a loaded 16-core Mac; five times
// the slowest leaves room for CI.
const CLICK_TO_ROW_BUDGET_MS = 500;

test(
	"a new worktree send shows its session row within the click-to-row budget",
	{ tag: "@timed" },
	async ({ harness, page }) => {
		const repo = repository(harness.projectDir);
		repo.commit("--allow-empty", "-m", "Initial commit");
		await harness.restart();
		const rpc = await harness.connect();
		const draftId = randomUUID();
		const text = "Time the row";
		await Effect.runPromise(
			rpc.rpc.SyncInputDraft({
				key: { draft: draftId },
				text,
				projectSlug: "process-test",
				originId: rpc.originId,
			}),
		);
		const sender = new AppPage(page);
		await sender.goto(`${harness.baseUrl}/draft/${draftId}?p=process-test`);
		await expect(sender.input).toHaveValue(text);
		await chooseNewWorktree(page);

		const times = await timeLaunch(page);
		await sender.sendBtn.click();
		await expect(sessionRows(page)).toHaveCount(1);
		const { click, row } = await times();
		const clickToRowMs =
			click === undefined || row === undefined ? null : row - click;
		const evidence = `test-results/conduit-test-cjak5.9-click-to-row.json`;
		mkdirSync(dirname(evidence), { recursive: true });
		writeFileSync(
			evidence,
			`${JSON.stringify({ bead: "conduit-test-cjak5.9", clickToRowMs, budgetMs: CLICK_TO_ROW_BUDGET_MS }, null, 2)}\n`,
		);
		expect(clickToRowMs).not.toBeNull();
		expect(clickToRowMs).toBeLessThan(CLICK_TO_ROW_BUDGET_MS);
	},
);

test("a launch that fails takes the text and upload its preparing composer still had in flight to the draft", async ({
	harness,
	page,
}) => {
	const gate = gateOf(harness);
	const repo = gatedRepository(harness.projectDir, gate);
	repo.git(
		"config",
		"filter.gate.smudge",
		`while [ ! -e '${gate}' ]; do sleep 0.05; done; grep -q fail '${gate}' && exit 1; cat`,
	);
	repo.git("config", "filter.gate.required", "true");
	await harness.restart();
	// Held session writes reach the server only after the failure has ended the session.
	const wire = { holdFor: "", held: [] as { tag: string; send: () => void }[] };
	await page.routeWebSocket(/\/rpc$/, (client) => {
		const server = client.connectToServer();
		client.onMessage((message) => {
			const frame = JSON.parse(message.toString()) as {
				tag?: string;
				payload?: { key?: { session?: string } };
			};
			const send = () => server.send(message);
			if (
				wire.holdFor !== "" &&
				frame.payload?.key?.session === wire.holdFor &&
				(frame.tag === "SyncInputDraft" || frame.tag === "AddDraftAttachment")
			)
				wire.held.push({ tag: frame.tag, send });
			else send();
		});
		server.onMessage((message) => client.send(message));
	});
	const launch = await launchToGate(harness, page, "process-test", repo);
	await expect(page).toHaveURL(new RegExp(`/s/${launch.sessionId}(?:[?#]|$)`));

	const app = new AppPage(page);
	const chips = page.locator("#image-preview .paste-thumb");
	const typed = "Then run the tests";
	await app.input.fill(typed);
	await expect
		.poll(() =>
			withStore(harness, (db) =>
				db
					.prepare("SELECT text FROM input_drafts WHERE draft_key = ?")
					.get(launch.sessionId),
			),
		)
		.toEqual({ text: typed });
	wire.holdFor = launch.sessionId;
	const tail = " and the lint";
	await app.input.fill(`${typed}${tail}`);
	await page
		.locator("input[type=file]")
		.last()
		.setInputFiles({ name: "late.png", mimeType: "image/png", buffer: bytes });
	await expect
		.poll(() => [...new Set(wire.held.map(({ tag }) => tag))].sort())
		.toEqual(["AddDraftAttachment", "SyncInputDraft"]);

	writeFileSync(gate, "fail");
	await expect(page).toHaveURL(
		new RegExp(`/draft/${launch.draftId}(?:[?#]|$)`),
	);
	await expect(app.input).toHaveValue(`${launch.text}\n\n${typed}`);
	await expect(chips).toHaveCount(1);
	wire.holdFor = "";
	for (const { send } of wire.held.splice(0)) send();

	const returned = `${launch.text}\n\n${typed}${tail}`;
	await expect(app.input).toHaveValue(returned);
	await expect(chips).toHaveCount(2);
	await expect(page.getByTestId("composer-launch-error")).toBeVisible();
	const draft = () =>
		withStore(harness, (db) => ({
			...db
				.prepare(
					"SELECT text, launch_error IS NOT NULL AS failed FROM input_drafts WHERE draft_key = ?",
				)
				.get(launch.draftId),
			attachments: db
				.prepare(
					"SELECT name FROM draft_attachments WHERE draft_key = ? AND state = 'live' ORDER BY position",
				)
				.all(launch.draftId),
		}));
	await expect.poll(draft).toEqual({
		text: returned,
		failed: 1,
		attachments: [{ name: "launch.png" }, { name: "late.png" }],
	});
	expect(endingsOf(harness, [launch]).deleted).toEqual([
		[
			{
				cause: "launch-failed",
				returnedTo: launch.draftId,
				at: expect.any(Number),
			},
		],
	]);

	record("inFlightWhilePreparing", { launch, typed, tail, draft: draft() });
});
