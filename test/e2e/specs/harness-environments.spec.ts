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
test("paste a host URL with custom access without typing the receiving address", async ({
	page: chrome,
	hosts: { local, remote, host, webkitPage },
}, info) => {
	const page = process.env["CONDUIT_TEST_WEBKIT"] ? await webkitPage() : chrome;
	const calls = trace(page, new URL(remote.origin).host);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await expect(host.getByLabel("App origin")).not.toBeVisible();
	await host.getByRole("button", { name: "Standard", exact: true }).click();
	await host
		.getByText("Customize permissions", { exact: true })
		.first()
		.click();
	const terminal = host
		.getByRole("checkbox", { name: "Use terminals", exact: true })
		.first();
	await expect(terminal).toBeChecked();
	await host.screenshot({ path: info.outputPath("permissions.png") });
	await host.getByRole("button", { name: "Read only", exact: true }).click();
	await expect(terminal).not.toBeChecked();
	await expect(
		host.getByRole("checkbox", { name: "View terminals", exact: true }).first(),
	).toBeChecked();
	await terminal.check();
	await host
		.getByRole("checkbox", { name: "View terminals", exact: true })
		.first()
		.uncheck();
	await expect(terminal).not.toBeChecked();
	await host
		.getByRole("checkbox", { name: "View terminals", exact: true })
		.first()
		.check();
	await host.getByRole("button", { name: "Create invitation" }).click();
	const link = host.getByLabel("Invitation link");
	await expect(link).toHaveValue(/^https:.*#.*invitation=/);
	const value = await link.inputValue();
	expect(new URL(value).origin).toBe(remote.origin);
	await page.goto(local.origin);
	await signIn(page);
	await expect(page.locator("[data-session-id]").first()).toBeVisible();
	await settings(page);
	await page.getByLabel("Paste invitation").fill(value);
	await page.getByRole("button", { name: "Add machine" }).click();
	await page.getByRole("button", { name: "Pair machine" }).click();
	await expect(page.getByTestId("paired-session")).toHaveCount(1);
	expect(new URL(page.url()).origin).toBe(local.origin);
	await host.getByRole("button", { name: "Refresh devices" }).click();
	await expect(
		host.getByText(local.origin, { exact: false }).first(),
	).toBeVisible();
	await closeSettings(page);
	await page.getByTestId("paired-session").click();
	await page.getByTestId("views-rail-terminal").click();
	await expect(
		page.getByText("No terminals are running on this machine."),
	).toBeVisible();
	expect(calls("CreatePty")).toBe(0);
	await page.screenshot({ path: info.outputPath("paired-from-host-link.png") });
});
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
	// This server lists its id bare; a paired computer's is scoped, ending in it.
	const rows = page.locator(
		`[data-session-id="${id}"], [data-session-id$="~${id}"]`,
	);
	await expect(rows).toHaveCount(2);
	const row = page.getByTestId("paired-session");
	// Both hosts shorten to the same name here, so the pill keeps the port.
	await expect(row.getByTestId("session-computer")).toHaveText(
		`test:${new URL(remote.origin).port}`,
	);
	const readOnly = row.getByRole("button", { name: /, read only$/ });
	await expect(readOnly).toBeVisible();
	await page.getByRole("button", { name: "Select sessions" }).click();
	await page.getByTitle("Select all", { exact: true }).click();
	await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
	await expect(row).toHaveCount(1);
	await expect(row.getByRole("checkbox")).toHaveCount(0);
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
	await expect(readOnly).toBeVisible();
	expect(appCalls("SubscribeShell")).toBe(appShells);
	expect(appCalls("SubscribeServerStatus")).toBe(appHealth);
	await host.getByRole("button", { name: "Revoke device" }).click();
	await expect(rows).toHaveCount(1);
	await pair();
	await expect(rows).toHaveCount(2);
	await expect(readOnly).toBeVisible();
	const descriptor = `${remote.origin}/environment/descriptor`;
	await page.route(descriptor, (route) => route.abort());
	await page.reload();
	await expect(rows).toHaveCount(1);
	await expect(page.getByText(/· Offline/).first()).toBeVisible();
	await page.unroute(descriptor);
	await expect(rows).toHaveCount(2);
	await expect(readOnly).toBeVisible();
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
	await expect(row.getByRole("button", { name: /, offline$/ })).toBeVisible();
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
