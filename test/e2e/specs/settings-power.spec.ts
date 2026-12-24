import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test as base, expect, type Page } from "@playwright/test";
import { Result as Either } from "effect";

import { loadDaemonConfigResult } from "../../../src/lib/daemon/config-persistence.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { AppPage } from "../page-objects/app.page.js";

const test = base.extend<{ harness: ProcessHarness }>({
	harness: [
		// biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructured fixture parameters.
		async ({}, use, testInfo) => {
			const harness = ProcessHarness.create({
				dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
				foregroundCli: true,
			});
			try {
				await harness.restart({ startupTimeoutMs: 60_000 });
				await harness.requestRpc({
					_tag: "RemoveProject",
					slug: "process-test",
				});
				// The editor is available only while on. Seed a harmless command so
				// the first UI edit works even without a platform power utility.
				await harness.requestRpc({
					_tag: "SetKeepAwakeCommand",
					command: "sleep",
					args: ["900"],
				});
				await harness.requestRpc({ _tag: "SetKeepAwake", enabled: true });
				await use(harness);
			} finally {
				writeFileSync(testInfo.outputPath("daemon.log"), harness.logTail);
				await harness.dispose();
				harness.assertNoRunners();
			}
		},
		{ timeout: 120_000 },
	],
});

test.setTimeout(180_000);
test.use({ actionTimeout: 30_000 });

if (process.env["CONDUIT_E2E_SINGLE_PROCESS"] === "1") {
	test.use({
		launchOptions: { args: ["--single-process", "--in-process-gpu"] },
	});
}

function sleepChildren(
	daemonPid: number,
): Array<{ pid: number; command: string }> {
	// One snapshot: listing children then querying them races a child exiting in between.
	const table = execFileSync("ps", ["-A", "-o", "ppid=,pid=,command="], {
		encoding: "utf8",
		timeout: 2000,
		maxBuffer: 4 * 1024 * 1024,
	});
	return table.split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s+(\d+)\s+((?:\S*\/)?sleep (?:600|601|900))$/.exec(
			line,
		);
		return match && Number(match[1]) === daemonPid
			? [{ pid: Number(match[2]), command: match[3] ?? "" }]
			: [];
	});
}

async function openServer(page: Page): Promise<void> {
	const listSettings = page.getByTestId("list-bar-settings");
	const sessionOverflow = page
		.getByTestId("session-bar-overflow")
		.or(page.getByTestId("session-bar-island-overflow"));
	await expect(listSettings.or(sessionOverflow).first()).toBeVisible();
	if (await listSettings.isVisible()) {
		await listSettings.click();
	} else {
		await sessionOverflow.click();
		await page.getByTestId("overflow-settings").click();
	}
	await page.getByTestId("settings-tab-server").click();
	await expect(page.getByTestId("server-power-settings")).toBeVisible();
}

async function openGeneral(page: Page): Promise<void> {
	const back = page.getByTestId("settings-back-btn");
	if (await back.isVisible()) await back.click();
	await page.getByTestId("settings-tab-general").click();
}

test.describe("page tools settings feed", () => {
	test("page tools and session settings update another tab live and survive a daemon restart", async ({
		page,
		context,
		harness,
	}, testInfo) => {
		const artifacts = resolve("test-results/settings-power");
		mkdirSync(artifacts, { recursive: true });
		// A retry already records the config's on-first-retry trace.
		const ownTrace = testInfo.retry === 0;
		if (ownTrace)
			await context.tracing.start({
				screenshots: true,
				snapshots: true,
				sources: true,
			});
		const other = await context.newPage();
		try {
			await new AppPage(page).mountWithoutProjects(harness, async () => {
				await Promise.all([
					new AppPage(page).goto(harness.baseUrl),
					new AppPage(other).goto(harness.baseUrl),
				]);
			});
			await openServer(page);
			await openServer(other);
			const toggle = page.getByRole("switch", { name: "Toggle page tools" });
			const otherToggle = other.getByRole("switch", {
				name: "Toggle page tools",
			});
			await expect(toggle).toHaveAttribute("aria-checked", "true");
			await expect(otherToggle).toHaveAttribute("aria-checked", "true");
			const navigations: string[] = [];
			other.on("framenavigated", (frame) => {
				if (frame === other.mainFrame()) navigations.push(frame.url());
			});
			await toggle.click();
			await expect(toggle).toHaveAttribute("aria-checked", "false");
			await expect(otherToggle).toHaveAttribute("aria-checked", "false");
			await openGeneral(page);
			await openGeneral(other);
			const archive = page.getByTestId("settings-auto-archive-select");
			const otherArchive = other.getByTestId("settings-auto-archive-select");
			await expect(archive).toHaveAttribute("data-value", "30");
			await expect(otherArchive).toHaveAttribute("data-value", "30");
			await archive.click();
			await page
				.getByRole("menuitemradio", { name: "2 weeks", exact: true })
				.click();
			await expect(archive).toHaveAttribute("data-value", "14");
			await expect(otherArchive).toHaveAttribute("data-value", "14");
			expect(navigations).toEqual([]);
			await harness.terminate();
			await harness.restart({ keepPort: true, startupTimeoutMs: 60_000 });
			await new AppPage(page).mountWithoutProjects(harness, async () => {
				await page.reload();
			});
			await openServer(page);
			await expect(toggle).toHaveAttribute("aria-checked", "false");
			await openGeneral(page);
			await expect(archive).toHaveAttribute("data-value", "14");
			const config = Either.getOrThrowWith(
				loadDaemonConfigResult(harness.configDir),
				(error) => error,
			);
			expect(config.pageTools).toBe(false);
			expect(config.autoArchiveAfterDays).toBe(14);
			const persisted: unknown = JSON.parse(
				readFileSync(resolve(harness.configDir, "daemon.json"), "utf8"),
			);
			expect(persisted).toMatchObject({ autoArchiveAfterDays: 14 });
			writeFileSync(
				resolve(artifacts, `${testInfo.project.name}-daemon.redacted.json`),
				JSON.stringify(
					persisted,
					(key, value: unknown) => (key === "pinHash" ? "[redacted]" : value),
					2,
				),
			);
		} finally {
			if (ownTrace)
				await context.tracing.stop({
					path: resolve(
						artifacts,
						`${testInfo.project.name}-page-tools-live-trace.zip`,
					),
				});
			await other.close();
		}
	});
});

test("Power runs its command, shares the inline editor, persists edits and stops its child", async ({
	page,
	harness,
}, testInfo) => {
	// The foreground Keeper owns one Daemon Generation. That process owns keep-awake.
	const keeperPid = harness.generations.at(-1)?.pid;
	if (!keeperPid) throw new Error("No Keeper");
	const daemonPid = Number(
		execFileSync("pgrep", ["-P", String(keeperPid)], {
			encoding: "utf8",
			timeout: 2000,
			maxBuffer: 4096,
		}).trim(),
	);
	expect(daemonPid).toBeGreaterThan(0);
	await new AppPage(page).mountWithoutProjects(harness);
	await openServer(page);
	const power = page.getByTestId("server-power-settings");
	const toggle = power.getByRole("switch", {
		name: "Toggle keep computer awake",
	});
	const editor = page.getByTestId("server-power-form");
	const command = page.getByTestId("server-power-command");
	const args = page.getByTestId("server-power-args");
	const displayedCommand = page.getByTestId("server-power-command-value");
	await expect(toggle).toHaveAttribute("aria-checked", "true");
	await expect(displayedCommand).toHaveText("sleep 900");

	await page.getByTestId("add-instance-btn").click();
	await page.getByTestId("server-power-edit").click();
	await expect(page.getByTestId("instance-form")).toBeHidden();
	await expect(command).toBeFocused();
	await expect(command).toHaveValue("sleep");
	await expect(args).toHaveValue("900");
	await command.fill("discarded");
	await page.getByTestId("server-power-cancel").click();
	await expect(editor).toBeHidden();
	await expect(displayedCommand).toHaveText("sleep 900");
	await page.getByTestId("server-power-edit").click();
	await expect(command).toHaveValue("sleep");
	await page.getByTestId("server-pin-set-btn").click();
	await expect(editor).toBeHidden();
	await page.getByTestId("server-power-edit").click();
	await expect(page.getByTestId("server-pin-form")).toBeHidden();
	await expect(command).toBeFocused();
	await page.getByTestId("server-power-edit").click();
	await expect(editor).toBeHidden();
	await page.getByTestId("server-power-edit").click();
	await command.fill("   ");
	await page.getByTestId("server-power-save").click();
	await expect(page.getByTestId("server-power-error")).toHaveText(
		"Enter a command.",
	);
	await expect(displayedCommand).toHaveText("sleep 900");

	// Set the command through the UI before exercising the off/on toggle.
	await command.fill("/bin/sleep");
	await args.fill("600");
	await page.getByTestId("server-power-save").click();
	await expect(editor).toBeHidden();
	await expect(displayedCommand).toHaveText("/bin/sleep 600");
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-checked", "false");
	await expect(displayedCommand).toBeHidden();
	await expect.poll(() => sleepChildren(daemonPid)).toEqual([]);
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-checked", "true");
	await expect(displayedCommand).toHaveText("/bin/sleep 600");
	await expect
		.poll(() => sleepChildren(daemonPid).map((child) => child.command))
		.toEqual(["/bin/sleep 600"]);
	const original = sleepChildren(daemonPid)[0];
	if (!original) throw new Error("No keep-awake child");

	await page.getByTestId("server-power-edit").click();
	await command.fill("sleep");
	await args.fill("601");
	await page.getByTestId("server-power-save").click();
	await expect(editor).toBeHidden();
	await expect(displayedCommand).toHaveText("sleep 601");
	await expect
		.poll(() => sleepChildren(daemonPid).map((child) => child.command))
		.toEqual(["sleep 601"]);
	const replacement = sleepChildren(daemonPid)[0];
	if (!replacement) throw new Error("No replacement keep-awake child");
	expect(replacement.pid).not.toBe(original.pid);
	await expect
		.poll(() =>
			Either.getOrThrowWith(
				loadDaemonConfigResult(harness.configDir),
				(error) => error,
			),
		)
		.toMatchObject({
			keepAwake: true,
			keepAwakeCommand: "sleep",
			keepAwakeArgs: ["601"],
		});

	await new AppPage(page).mountWithoutProjects(harness, async () => {
		await page.reload();
	});
	await expect(new AppPage(page).connectOverlay).toHaveCount(0);
	await openServer(page);
	await expect(toggle).toHaveAttribute("aria-checked", "true");
	await expect(displayedCommand).toHaveText("sleep 601");
	await page.getByTestId("server-power-edit").click();
	await expect(command).toHaveValue("sleep");
	await expect(args).toHaveValue("601");
	expect(sleepChildren(daemonPid)).toEqual([replacement]);

	const artifacts = resolve("test-results/settings-power");
	mkdirSync(artifacts, { recursive: true });
	await power.screenshot({
		path: resolve(artifacts, `${testInfo.project.name}-power.png`),
		animations: "disabled",
	});
	// Turning off also closes the editor that belongs to the hidden Command row.
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-checked", "false");
	await expect(displayedCommand).toBeHidden();
	await expect(editor).toBeHidden();
	await expect.poll(() => sleepChildren(daemonPid)).toEqual([]);
	const status = await harness.requestRpc({ _tag: "GetStatus" });
	expect(status).toMatchObject({
		keepAwake: false,
		keepAwakeCommand: "sleep 601",
	});
	await expect
		.poll(
			() =>
				Either.getOrThrowWith(
					loadDaemonConfigResult(harness.configDir),
					(error) => error,
				)?.keepAwake,
		)
		.toBe(false);
	writeFileSync(
		resolve(artifacts, `${testInfo.project.name}-processes.json`),
		JSON.stringify(
			{
				daemonPid,
				original,
				replacement,
				stopped: sleepChildren(daemonPid),
				status,
			},
			null,
			2,
		),
	);
});

test("an argument containing spaces survives Edit and Save", async ({
	page,
	harness,
}) => {
	// The isolated daemon puts this bin directory first on PATH. A controlled
	// stand-in keeps this test independent of the host's systemd installation.
	const executable = resolve(harness.root, "bin/systemd-inhibit");
	writeFileSync(
		executable,
		"#!/usr/bin/env node\nsetInterval(() => {}, 60_000);\n",
	);
	chmodSync(executable, 0o755);
	const args = [
		"--what=idle",
		"--who=conduit",
		"--why=Conduit server running",
		"sleep",
		"infinity",
	];
	await harness.requestRpc({
		_tag: "SetKeepAwakeCommand",
		command: "systemd-inhibit",
		args,
	});
	await new AppPage(page).mountWithoutProjects(harness);
	await openServer(page);
	await expect(page.getByTestId("server-power-command-value")).toHaveText(
		"systemd-inhibit --what=idle --who=conduit '--why=Conduit server running' sleep infinity",
	);
	await page.getByTestId("server-power-edit").click();
	await expect(page.getByTestId("server-power-command")).toHaveValue(
		"systemd-inhibit",
	);
	await expect(page.getByTestId("server-power-args")).toHaveValue(
		"--what=idle --who=conduit '--why=Conduit server running' sleep infinity",
	);
	await page.getByTestId("server-power-save").click();
	await expect(page.getByTestId("server-power-form")).toBeHidden();
	await expect
		.poll(() =>
			Either.getOrThrowWith(
				loadDaemonConfigResult(harness.configDir),
				(error) => error,
			),
		)
		.toMatchObject({
			keepAwakeCommand: "systemd-inhibit",
			keepAwakeArgs: args,
		});
});
