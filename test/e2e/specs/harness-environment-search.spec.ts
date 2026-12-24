// T3's partial-search case with one more requirement: a failed source stays
// visible. Equal wire ids must not merge, including during archive restore.
import { expect } from "@playwright/test";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";
import { SidebarPage } from "../page-objects/sidebar.page.js";

test.use(environmentOptions);
test("independent search surfaces and restoring only the archived duplicate", async ({
	page,
	hosts: { a, host, local, remote, invite },
}, info) => {
	const log = recordEnvironment(page, local.origin, remote.origin);
	const id = decodeURIComponent(a.projectUrl.slice(3));
	await host.goto(remote.origin);
	await signIn(host);
	const localRow = host.locator(`.session-item[data-session-id="${id}"]`);
	const title = (
		await localRow.locator(".session-title-inner").innerText()
	).trim();
	await new SidebarPage(host).openContextMenu(id);
	await host.getByTestId("session-ctx-archive").click();
	await expect(localRow).toHaveCount(0);
	await settings(host);
	await host
		.getByRole("checkbox", { name: "Allow interactive access" })
		.check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	await expect(
		page.getByRole("button", { name: / · Online/ }).first(),
	).toBeVisible();
	try {
		await new SidebarPage(page).searchSessions(title);
		await page.getByTestId("search-include-archived").check();
		await expect(page.getByTestId("paired-session")).toHaveCount(1);
		await page.keyboard.press("ControlOrMeta+k");
		const input = page.getByTestId("deep-search-input");
		await input.fill(title);
		const hits = page.getByTestId("deep-search-result");
		await expect(hits).toHaveCount(1);
		await page.getByTestId("deep-search-include-archived").check();
		await expect(hits).toHaveCount(2);
		await input.fill("no-such-hit-for-this-query");
		await expect(hits).toHaveCount(0);
		await input.fill(title);
		await expect(hits).toHaveCount(2);
		await hits
			.filter({ has: page.getByTestId("session-archived-badge") })
			.click();
		await expect(page).toHaveURL(/\?env=/);
		await expect(page.getByTestId("paired-session")).toHaveCount(1);
		await settings(page);
		await page.getByTestId("settings-tab-archived").click();
		const archived = page.getByTestId("archived-session-row");
		await expect(archived).toHaveCount(1);
		await archived.getByTestId("archived-unarchive").click();
		await expect(archived).toHaveCount(0);
		await expect(
			host.locator(`.session-item[data-session-id="${id}"]`),
		).toHaveCount(1);
		await page.getByTestId("settings-close-btn").click();
		await page.getByRole("button", { name: "Select sessions" }).click();
		await page.getByTitle("Select all", { exact: true }).click();
		const pin = page.getByTestId("select-bar-pin");
		await expect(pin).toHaveAccessibleName("Pin 2 sessions");
		await pin.click();
		const toast = page
			.getByRole("status")
			.filter({ hasText: "Pinned 2 sessions" });
		await toast.getByTestId("toast-action").click();
		for (const alias of ["A", "B"] as const)
			await expect.poll(() => log.count(alias, "SetSessionPinned")).toBe(2);
		expect(log.count("A", "SetSessionArchived")).toBe(0);
		expect(log.count("B", "SetSessionArchived")).toBe(1);
		for (const endpoint of ["ListDaemonSessions", "ListArchivedSessions"])
			for (const alias of ["A", "B"] as const)
				expect(log.count(alias, endpoint)).toBeGreaterThan(0);
	} finally {
		await log.attach(info);
	}
});
