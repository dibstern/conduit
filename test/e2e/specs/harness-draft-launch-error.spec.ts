// conduit-test-cjak5.5: a failed launch's error lives on the draft, so every
// browser shows it, a reload keeps it, and an edit or a send clears it.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Locator, Page } from "@playwright/test";
import { Effect } from "effect";
import { claudeModels, pickClaudeModel } from "../helpers/draft-model.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

test.use({
	startHarness: false,
	harnessOptions: { restartProof: true, capabilityModels: claudeModels },
});

test("a bad base branch's error shows on both browsers until an edit or a send clears it", async ({
	harness,
	page,
	browser,
}, testInfo) => {
	const gitEnv = { ...process.env };
	for (const name of [
		"GIT_DIR",
		"GIT_INDEX_FILE",
		"GIT_WORK_TREE",
		"GIT_COMMON_DIR",
	])
		delete gitEnv[name];
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", harness.projectDir, ...args], {
			env: gitEnv,
			encoding: "utf8",
		});
	git("init", "-b", "main");
	git(
		"-c",
		"user.name=Draft test",
		"-c",
		"user.email=draft@example.test",
		"-c",
		"core.hooksPath=/dev/null",
		"commit",
		"--allow-empty",
		"-m",
		"Initial commit",
	);
	git("branch", "doomed-base");
	await harness.restart();

	const draftId = randomUUID();
	const route = `${harness.baseUrl}/draft/${draftId}?p=process-test`;
	const storedError = () => {
		const db = new DatabaseSync(harness.daemonStorePath(), { timeout: 5_000 });
		try {
			return db
				.prepare("SELECT launch_error FROM input_drafts WHERE draft_key = ?")
				.get(draftId)?.["launch_error"];
		} finally {
			db.close();
		}
	};
	const text = "Start from a branch that is about to vanish";
	const rpc = await harness.connect();
	await Effect.runPromise(
		rpc.rpc.SyncInputDraft({
			key: { draft: draftId },
			text,
			projectSlug: "process-test",
			originId: rpc.originId,
		}),
	);

	const touch = testInfo.project.use.hasTouch === true;
	const press = (target: Locator) => (touch ? target.tap() : target.click());
	const otherContext = await browser.newContext({
		viewport: page.viewportSize(),
		isMobile: testInfo.project.use.isMobile === true,
		hasTouch: touch,
	});
	const other = await otherContext.newPage();
	const sender = new AppPage(page);
	const watcher = new AppPage(other);
	await sender.goto(route);
	await watcher.goto(route);
	await expect(sender.input).toHaveValue(text);
	await expect(watcher.input).toHaveValue(text);
	await pickClaudeModel(page);
	await press(page.getByTestId("draft-start-chip"));
	await press(
		page.getByRole("menuitem", { name: "New worktree", exact: true }),
	);
	await press(page.getByTestId("draft-base-branch-chip"));
	await press(
		page.getByRole("menuitemradio", { name: "doomed-base", exact: true }),
	);
	await expect(page.getByTestId("draft-base-branch-chip")).toHaveText(
		"from doomed-base",
	);

	const error = "Local base branch does not exist or is invalid: doomed-base";
	const launchError = (target: Page) =>
		target.getByTestId("composer-launch-error");
	const shots: Record<string, string> = {};
	const shoot = async (name: string, target: Page) => {
		const path = testInfo.outputPath(`${name}.png`);
		await target.screenshot({ path, animations: "disabled" });
		shots[name] = path;
		await testInfo.attach(name, { path, contentType: "image/png" });
	};
	const failLaunch = async (sent: string) => {
		await press(sender.sendBtn);
		for (const target of [page, other])
			await expect(launchError(target)).toContainText(error);
		expect(storedError()).toBe(error);
		await expect(sender.input).toHaveValue(sent);
	};

	// The base vanishes after the pick, so the launch fails at its Git step.
	git("branch", "-D", "doomed-base");
	await failLaunch(text);
	await shoot("sender-failed", page);
	await shoot("watcher-failed", other);
	await other.reload();
	await expect(launchError(other)).toContainText(error);

	// An edit in the browser that did not send clears the error everywhere.
	await watcher.input.fill(`${text} now`);
	for (const target of [page, other])
		await expect(launchError(target)).toHaveCount(0);
	expect(storedError()).toBeNull();
	await expect(sender.input).toHaveValue(`${text} now`);

	await failLaunch(`${text} now`);
	// Sending again clears the error everywhere, and starts once the base exists.
	git("branch", "doomed-base");
	await press(sender.sendBtn);
	await expect(page).toHaveURL(/\/s\/[^/?]+/);
	await expect(launchError(other)).toHaveCount(0);
	await expect(launchError(page)).toHaveCount(0);
	expect(storedError()).toBeNull();
	await shoot("watcher-after-send", other);
	await otherContext.close();

	const directory = join("test-results", "draft-launch-error");
	mkdirSync(directory, { recursive: true });
	const artifact = join(
		directory,
		`cjak5-5-${testInfo.project.name}-retry-${testInfo.retry}.json`,
	);
	writeFileSync(
		artifact,
		`${JSON.stringify({ bead: "conduit-test-cjak5.5", draftId, error, sessionUrl: page.url(), shots }, null, 2)}\n`,
	);
	await testInfo.attach("draft-launch-error", {
		path: artifact,
		contentType: "application/json",
	});
});
