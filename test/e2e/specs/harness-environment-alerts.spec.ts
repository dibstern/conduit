// Push belongs to the app origin. A matching remote completion has its own receipt.
import { expect } from "@playwright/test";
import { publishAlert } from "../../../src/lib/domain/project-services/Services/alerts.js";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";

test.use(environmentOptions);
test("same-id alerts and clicks retain their machine across reconnect and removal", async ({
	page,
	hosts: { a, b, local, remote, host, invite },
}, info) => {
	const log = recordEnvironment(page, local.origin, remote.origin);
	const sessionId = decodeURIComponent(a.projectUrl.slice(3));
	const send = (h: typeof a, alertId = "same") =>
		h.project.daemon.runPromise(
			publishAlert({ _tag: "alert", sessionId, alertId, kind: "done" }),
		);
	await page.addInitScript(() => {
		Object.defineProperty(navigator.serviceWorker, "getRegistration", {
			value: async () => ({
				pushManager: {
					getSubscription: async () => {
						const mode = document.body?.dataset["push"];
						if (mode === "unknown") throw new Error("unknown push status");
						return mode === "off" ? null : {};
					},
				},
			}),
		});
		Object.defineProperty(window.Notification, "permission", {
			value: "denied",
		});
	});
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const remoteRow = page.getByTestId("paired-session");
	await expect(remoteRow).toBeVisible();
	const env = await remoteRow.getAttribute("data-environment");
	if (!env) throw new Error("No paired machine");
	const localRow = page
		.locator(`[data-session-id="${sessionId}"]:not([data-environment])`)
		.first();
	await localRow.click();
	const click = (data: object) =>
		page.evaluate(
			(data) =>
				navigator.serviceWorker.dispatchEvent(
					new MessageEvent("message", {
						data: { type: "navigate_to_session", ...data },
					}),
				),
			data,
		);
	const open = page.getByRole("button", { name: "Open session", exact: true });
	const receipts = () =>
		page.evaluate(() =>
			Object.keys(localStorage).filter(
				(key) => key.startsWith("conduit-alert:") && key.includes("same"),
			),
		);
	// The old socket can send a resubscribe during shutdown. Only the first
	// synchronized Chunk proves the daemon has registered the live subscriber.
	const subscribed = (from = 0) =>
		log
			.since(from)
			.some(
				(entry) =>
					entry.recipient === "B" &&
					entry.operation === "SubscribeAlerts" &&
					entry.event === "accepted",
			);
	try {
		await expect.poll(() => subscribed()).toBe(true);
		await Promise.all([send(a), send(b), send(b)]);
		await expect(open).toHaveCount(1);
		await expect.poll(receipts).toHaveLength(1);
		await open.click();
		await expect
			.poll(() => new URL(page.url()).searchParams.get("env"))
			.toBe(env);
		await click({ sessionId, url: `https://wrong.example/s/${sessionId}` });
		expect(new URL(page.url()).searchParams.get("env")).toBe(env);
		await click({ sessionId });
		await expect
			.poll(() => new URL(page.url()).searchParams.get("env"))
			.toBeNull();
		const before = log.since().length;
		await b.restart();
		await expect.poll(() => subscribed(before)).toBe(true);
		await host.context().clearCookies();
		await host.goto(remote.origin);
		await signIn(host);
		await settings(host);
		await host.getByRole("button", { name: "Refresh devices" }).click();
		await expect(
			host.getByRole("button", { name: "Revoke device" }),
		).toBeVisible();
		await page.evaluate(() => {
			document.body.dataset["push"] = "unknown";
		});
		await send(b);
		await send(b, "after-reconnect");
		await expect(open).toHaveCount(1);
		await host.getByRole("button", { name: "Revoke device" }).click();
		await expect(remoteRow).toHaveCount(0);
		await expect(open).toHaveCount(0);
		await click({ sessionId, environmentId: env });
		await expect(page).toHaveURL(new RegExp(`/s/${sessionId}$`));
	} finally {
		await log.attach(info);
	}
});
