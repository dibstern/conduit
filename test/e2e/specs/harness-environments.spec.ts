// Failure cases: colliding IDs, admission before consent, secrets surviving PIN
// navigation, duplicate streams, stale grants, retries after offline removal.
import { expect, type Page } from "@playwright/test";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { closeSettings } from "../helpers/settings.js";

test.use(environmentOptions);
function trace(page: Page, host: string) {
	const calls: string[] = [];
	page.on("websocket", (socket) => {
		if (new URL(socket.url()).host !== host) return;
		socket.on("framesent", ({ payload }) => {
			for (const frame of payload.toString().split("\n")) {
				if (!frame.startsWith("{")) continue;
				const data = JSON.parse(frame);
				if (data._tag === "Request") calls.push(data.tag);
			}
		});
	});
	return (tag: string) => calls.filter((call) => call === tag).length;
}
test("one isolated shell per paired installation", async ({
	page,
	hosts: { a, local, remote, host, invite },
}, info) => {
	const calls = trace(page, new URL(remote.origin).host);
	const appCalls = trace(page, new URL(local.origin).host);
	await page.goto(local.origin);
	await expect(page.getByPlaceholder("PIN (4-8 digits)")).toBeVisible();
	const denied = await page.evaluate(
		(url) =>
			fetch(`${url}/environment/descriptor`, { credentials: "omit" }).then(
				() => false,
				() => true,
			),
		remote.origin,
	);
	expect(denied).toBe(true);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	const link = await invite();
	await page.goto(link);
	await expect.poll(() => new URL(page.url()).hash).toBe("");
	await signIn(page);
	await page.getByRole("button", { name: "Discard invitation" }).click();
	await page.reload();
	await expect(page.getByRole("button", { name: "Pair machine" })).toHaveCount(
		0,
	);
	const pair = async () => {
		await page.goto(await invite());
		await page.getByRole("button", { name: "Pair machine" }).click();
	};
	await pair();
	const id = decodeURIComponent(a.projectUrl.slice(3));
	const rows = page.locator(`[data-session-id="${id}"]`);
	await expect(rows).toHaveCount(2);
	const row = page.getByTestId("paired-session");
	await expect(row).toContainText(new URL(remote.origin).host);
	await expect(row).toContainText("Read only");
	await page.getByRole("button", { name: "Select sessions" }).click();
	await page.getByTitle("Select all", { exact: true }).click();
	await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
	await expect(row).toHaveCount(0);
	await page.getByRole("button", { name: "Exit selection" }).click();
	await settings(page);
	await page.getByLabel("Machine name").fill("Workstation");
	await page.getByRole("button", { name: "Rename machine" }).click();
	await closeSettings(page);
	await expect(row).toContainText("Workstation");
	await expect.poll(() => calls("SubscribeServerStatus")).toBe(1);
	expect(calls("SubscribeShell")).toBe(1);
	expect(calls("GetModels")).toBe(0);
	const appShells = appCalls("SubscribeShell");
	const appHealth = appCalls("SubscribeServerStatus");
	expect(calls("GetServerTime")).toBeGreaterThanOrEqual(1);
	remote.disconnect();
	await expect.poll(() => calls("SubscribeShell")).toBe(2);
	await expect.poll(() => calls("SubscribeServerStatus")).toBe(2);
	await host.getByRole("button", { name: "Refresh devices" }).click();
	const interactive = host.getByRole("checkbox", {
		name: "Interactive access",
		exact: true,
	});
	await expect(interactive).toBeVisible();
	await interactive.check();
	await expect.poll(() => calls("SubscribeShell")).toBe(3);
	await interactive.uncheck();
	await expect.poll(() => calls("SubscribeShell")).toBe(4);
	await expect(row).toContainText("Read only");
	expect(appCalls("SubscribeShell")).toBe(appShells);
	expect(appCalls("SubscribeServerStatus")).toBe(appHealth);
	await host.getByRole("button", { name: "Revoke device" }).click();
	await expect(rows).toHaveCount(1);
	await pair();
	await expect(rows).toHaveCount(2);
	await expect(row).toContainText("Read only");
	const descriptor = `${remote.origin}/environment/descriptor`;
	await page.route(descriptor, (route) => route.abort());
	await page.reload();
	await expect(rows).toHaveCount(1);
	await expect(page.getByText(/· Offline/).first()).toBeVisible();
	await page.unroute(descriptor);
	await expect(rows).toHaveCount(2);
	await expect(row).toContainText("Read only");
	// A protocol mismatch is terminal until the user replaces the profile.
	const environmentId = await row.getAttribute("data-environment");
	await page.route(descriptor, (route) =>
		route.fulfill({
			headers: { "access-control-allow-origin": local.origin },
			json: { environmentId, protocolVersion: -1 },
		}),
	);
	remote.disconnect();
	await expect(page.getByText(/· Incompatible/).first()).toBeVisible();
	await expect(rows).toHaveCount(1);
	await page.unroute(descriptor);
	await pair();
	await expect(rows).toHaveCount(2);
	remote.stop();
	await expect(row).toContainText("Offline");
	await settings(page);
	await page.getByRole("button", { name: "Forget machine" }).click();
	await expect(page.getByText(/Revoke access on/)).toBeVisible();
	await closeSettings(page);
	await expect(rows).toHaveCount(1);
	await page.reload();
	await expect(rows).toHaveCount(1);
	await info.attach("paired-shells", {
		body: JSON.stringify({
			app: {
				shells: appCalls("SubscribeShell"),
				health: appCalls("SubscribeServerStatus"),
			},
			shells: calls("SubscribeShell"),
			health: calls("SubscribeServerStatus"),
			rowsAfterRemoval: await rows.count(),
		}),
		contentType: "application/json",
	});
});
