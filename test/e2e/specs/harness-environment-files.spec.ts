// T3 filesystem race: a late directory or content reply may update
// neither another view nor a later navigation in the originating view.
import { mkdirSync, readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import { checkouts, serveFiles } from "../helpers/environment-content.js";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";

test.use({ ...environmentOptions, projectFolders: true });
test.beforeEach(({ projectFolders }, info) => {
	if (projectFolders) checkouts(info);
});
test("read-only devices can open remote files without task access", async ({
	page,
	hosts: { a, b, host, local, remote, invite },
}, info) => {
	serveFiles(info, a, b);
	const log = recordEnvironment(page, local.origin, remote.origin);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await host.getByRole("button", { name: "Read only", exact: true }).click();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	await page.getByTestId("paired-session").click();
	await page.getByTestId("views-rail-files").click();
	const pane = page.getByTestId("side-pane-files");
	await pane.locator('[data-path="same.txt"]').click({ timeout: 10000 });
	await expect(pane.locator(".fv-content")).toContainText("checkout-B");
	expect(log.count("B", "GetFileContent")).toBe(1);
	expect(log.count("A", "GetFileContent")).toBe(0);
	await page.screenshot({ path: info.outputPath("read-only.png") });
});

test("project-only devices can manage projects without server controls", async ({
	page,
	hosts: { host, local, remote, invite },
}, info) => {
	const log = recordEnvironment(page, local.origin, remote.origin);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await host.getByText("Customize permissions", { exact: true }).click();
	await host.getByRole("checkbox", { name: "Manage projects" }).check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	await page.getByTestId("paired-session").click();
	await settings(page);
	await page
		.locator("summary")
		.filter({ hasText: "Projects on" })
		.click({ timeout: 10000 });
	await expect(
		page.getByRole("button", { name: "Add remote project" }),
	).toBeVisible();
	await expect(page.getByTestId("server-access-settings")).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "Create invitation" }),
	).toHaveCount(0);
	expect(log.count("B", "GetStatus")).toBe(0);
	await page.screenshot({ path: info.outputPath("projects-only.png") });
});

test("late file replies and mentions stay with their checkout", async ({
	page,
	hosts: { a, b, host, local, remote, invite },
}, info) => {
	serveFiles(info, a, b);
	const log = recordEnvironment(page, local.origin, remote.origin);
	await page.addInitScript(() => {
		window.WebSocket = class extends WebSocket {
			constructor(...args: ConstructorParameters<typeof WebSocket>) {
				super(...args);
				this.addEventListener("message", (e) => {
					if (
						typeof e.data !== "string" ||
						!e.data.includes("checkout-A") ||
						e.data.includes("Released")
					)
						return;
					e.stopImmediatePropagation();
					document.body.dataset["heldFile"] = "yes";
					window.addEventListener(
						"releaseFile",
						() =>
							this.dispatchEvent(
								new MessageEvent("message", {
									data: e.data.replaceAll("checkout-A", "Released-A"),
								}),
							),
						{ once: true },
					);
				});
			}
		};
	});
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await host
		.getByRole("checkbox", { name: "Allow interactive access" })
		.check();
	await host.getByRole("checkbox", { name: "Allow server controls" }).check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const other = page.getByTestId("paired-session");
	const here = page.locator(
		`[data-session-id="${decodeURIComponent(a.projectUrl.slice(3))}"]:not([data-environment])`,
	);
	const rail = page.getByTestId("views-rail-files");
	const pane = page.getByTestId("side-pane-files");
	const open = async () => {
		await expect(pane).toContainText("same.txt");
		await pane.locator('[data-path="same.txt"]').click();
	};
	try {
		await here.click();
		await expect(page).toHaveURL(/\/s\//);
		await rail.click();
		await open();
		await expect.poll(() => log.count("A", "GetFileContent")).toBe(1);
		await expect(page.locator("body")).toHaveAttribute("data-held-file", "yes");
		await other.click();
		await expect(rail).toBeVisible();
		await rail.click();
		await expect(pane.getByText("B-only.txt", { exact: true })).toBeVisible();
		await open();
		const content = pane.locator(".fv-content");
		await expect(content).toContainText("checkout-B");
		await page.evaluate(() => window.dispatchEvent(new Event("releaseFile")));
		await expect(content).toContainText("checkout-B");
		expect(log.count("B", "GetFileContent")).toBe(1);
		await rail.click();
		await page.locator("#input").fill("@B-only");
		await expect(
			page.locator("#file-menu").getByRole("option", { name: "B-only.txt" }),
		).toBeVisible();
		await expect(page.locator("#file-menu")).not.toContainText("A-only");
		const url = new URL(page.url());
		url.searchParams.set("diff", "unstaged");
		const previous = log.count("B", "SubscribeSessionDetail");
		await page.goto(url.href);
		await expect
			.poll(() => log.count("B", "SubscribeSessionDetail"))
			.toBeGreaterThan(previous);
		await expect(page.locator("#input")).toBeEditable();
		await page.getByTestId("views-rail-diff").click();
		const file = page
			.getByTestId("session-diff-file")
			.filter({ hasText: "same.txt" });
		await file.getByRole("button", { name: "Discard", exact: true }).click();
		await file.getByRole("button", { name: "Confirm discard" }).click();
		// Git can briefly unlink the working file while restoring the index.
		await expect
			.poll(() =>
				log
					.since()
					.some(
						(entry) =>
							entry.recipient === "B" &&
							entry.operation === "SessionDiffDiscard" &&
							entry.event === "accepted",
					),
			)
			.toBe(true);
		await expect(file).toHaveCount(0);
		expect(
			readFileSync(info.outputPath("B", "project", "same.txt"), "utf8"),
		).toBe("base\n");
		expect(log.count("A", "SessionDiffDiscard")).toBe(0);
		expect(log.count("B", "SessionDiffDiscard")).toBe(1);
		expect(
			readFileSync(info.outputPath("A", "project", "same.txt"), "utf8"),
		).toBe("checkout-A\n");
		await settings(page);
		const extra = info.outputPath("B", "extra");
		mkdirSync(extra);
		await page.locator("summary").filter({ hasText: "Projects on" }).click();
		await page.getByRole("button", { name: "Add remote project" }).click();
		await page.getByLabel("Add folder", { exact: true }).fill(extra);
		await page.getByRole("option", { name: extra, exact: true }).click();
		await page
			.getByRole("button", { name: "Add project", exact: true })
			.click();
		const move = page.getByRole("button", {
			name: /^Move (extra|e2e-replay) up$/,
		});
		await expect(move).toHaveCount(2);
		const label = await move.nth(1).getAttribute("aria-label");
		await move.nth(1).click();
		await expect(move.first()).toHaveAttribute("aria-label", label ?? "");
		await expect.poll(() => log.count("B", "SetProjectOrder")).toBe(1);
		await page.getByRole("button", { name: "Remove extra" }).click();
		await page.getByTestId("confirm-modal-action").click();
		await expect(
			page.getByRole("button", { name: "Remove extra" }),
		).toHaveCount(0);
		for (const tag of [
			"FindFolders",
			"SaveProject",
			"SetProjectOrder",
			"RemoveProject",
		]) {
			expect(log.count("A", tag)).toBe(0);
			expect(log.count("B", tag)).toBeGreaterThan(0);
		}
	} finally {
		await log.attach(info);
	}
});
