// T3 preview regressions: stale frames across reconnects, resize without
// redial, and refusing input on handback. Identical IDs on both hosts.
import { expect } from "@playwright/test";
import { BrowserTabs } from "../../../src/lib/domain/daemon/Services/browser-tabs.js";
import { openTab } from "../helpers/environment-content.js";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";

test.use(environmentOptions);
test("Browser Tabs drive only the chosen host", async ({
	page,
	hosts: { a, b, local, remote, host, invite },
}, info) => {
	const sessionId = decodeURIComponent(a.projectUrl.slice(3));
	const log = recordEnvironment(page, local.origin, remote.origin);
	const dials: string[] = [];
	page.on("websocket", (socket) => {
		const url = new URL(socket.url());
		if (url.pathname === "/browser-stream")
			dials.push(
				[
					url.port === new URL(remote.origin).port ? "B" : "A",
					url.searchParams.get("viewer"),
				].join("/"),
			);
	});
	const left = await openTab(sessionId, a, "red"),
		right = await openTab(sessionId, b, "blue");
	// Give both installations A's tab id in this browser. Restore B's real
	// wire id only at its own boundary, including ticket acquisition.
	await page.addInitScript(
		({ left, right, port }) => {
			const request = window.fetch;
			window.fetch = (url, init) =>
				request(
					url,
					new URL(String(url), location.href).port === port &&
						typeof init?.body === "string"
						? { ...init, body: init.body.replaceAll(left, right) }
						: init,
				);
			window.WebSocket = class extends WebSocket {
				constructor(url: string | URL, protocols?: string | string[]) {
					const remote = new URL(url, location.href).port === port;
					super(remote ? String(url).replaceAll(left, right) : url, protocols);
					if (remote)
						this.addEventListener("message", (e) => {
							if (typeof e.data === "string" && e.data.includes(right))
								Object.defineProperty(e, "data", {
									value: e.data.replaceAll(right, left),
								});
						});
				}
				override send(data: Parameters<WebSocket["send"]>[0]) {
					super.send(
						new URL(this.url).port === port && typeof data === "string"
							? data.replaceAll(left, right)
							: data,
					);
				}
			};
		},
		{ left: left.tabId, right: right.tabId, port: new URL(remote.origin).port },
	);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await host
		.getByRole("checkbox", { name: "Allow interactive access" })
		.check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const other = page.getByTestId("paired-session");
	const here = page.locator(
		`[data-testid="browser-place-session"][data-session-id="${sessionId}"]`,
	);
	const there = page.locator(
		`[data-testid="browser-place-session"]:not([data-session-id="${sessionId}"])`,
	);
	const rail = page.getByTestId("views-rail-browser");
	const frame = page.getByTestId("browser-frame");
	const toggle = page.getByTestId("browser-driver-toggle");
	const color = () =>
		frame.evaluate((c: HTMLCanvasElement) => {
			const pixel = c
				.getContext("2d")
				?.getImageData(c.width / 2, c.height / 2, 1, 1).data;
			if (!pixel?.[3]) return "";
			return (pixel[0] ?? 0) > (pixel[2] ?? 0) ? "red" : "blue";
		});
	try {
		await other.click();
		await expect(rail).toBeVisible();
		await expect.poll(() => dials).toContain("B/mini");
		await rail.click();
		await expect.poll(color).toBe("blue");
		await toggle.click();
		await expect(toggle).toHaveAttribute("data-driver", "user");
		await frame.click();
		await expect.poll(() => right.target.title()).toBe("clicked");
		expect(await left.target.title()).toBe("");
		await page.setViewportSize({ width: 1332, height: 827 });
		await expect.poll(color).toBe("blue");
		await toggle.click();
		await expect(toggle).toHaveAttribute("data-driver", "agent");
		await right.target.evaluate(() => {
			document.title = "agent";
		});
		await frame.click();
		await expect.poll(() => right.target.title()).toBe("agent");
		expect(log.count("A", "SetBrowserDriver")).toBe(0);
		expect(dials.filter((d) => d === "B/full")).toHaveLength(1);
		await here.click();
		await expect.poll(color).toBe("red");
		expect(await right.target.title()).toBe("agent");
		// Resolve a ticket only after its pane has been torn down. A late
		// credential must never create a viewer, including on the next host.
		await page.evaluate(() => {
			const request = window.fetch;
			window.fetch = async (input, init) => {
				const response = await request(input, init);
				if (
					typeof init?.body === "string" &&
					init.body.includes("viewer=full")
				) {
					window.fetch = request;
					document.body.dataset["heldViewer"] = "true";
					await new Promise<void>((resolve) =>
						window.addEventListener("releaseViewer", () => resolve(), {
							once: true,
						}),
					);
				}
				return response;
			};
		});
		await there.click();
		await expect(page.locator("body")).toHaveAttribute(
			"data-held-viewer",
			"true",
		);
		await here.click();
		await expect.poll(color).toBe("red");
		await page.evaluate(() => window.dispatchEvent(new Event("releaseViewer")));
		await expect.poll(color).toBe("red");
		expect(dials.filter((d) => d === "B/full")).toHaveLength(1);
		await there.click();
		await expect.poll(color).toBe("blue");
		expect(dials).toContain("B/mini");
		expect(dials.filter((d) => d === "B/full")).toHaveLength(2);
		await host.getByRole("button", { name: "Refresh devices" }).click();
		await host.getByRole("button", { name: "Revoke device" }).click();
		await expect(frame).toHaveCount(0);
		await expect(page.getByTestId("browser-player-frame")).toHaveCount(0);
	} finally {
		await log.attach(info);
		await info.attach("viewer-dials", {
			body: JSON.stringify(dials),
			contentType: "application/json",
		});
	}
});

test("a page set to stream stays streamed when its paired machine drops and returns", async ({
	page,
	hosts: { b, a, remote, host, invite },
}) => {
	const site = "https://shop.example/";
	const shop = { contentType: "text/html", body: "<h1>Shop</h1>" };
	const { tabId, target } = await openTab(
		decodeURIComponent(a.projectUrl.slice(3)),
		b,
		"blue",
		"user",
	);
	await target.route(`${site}**`, (route) => route.fulfill(shop));
	await page.route(`${site}**`, (route) => route.fulfill(shop));
	await b.project.daemon.runPromise(
		BrowserTabs.use((tabs) => tabs.navigate(tabId, { _tag: "url", url: site })),
	);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await host
		.getByRole("checkbox", { name: "Allow interactive access" })
		.check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const other = page.getByTestId("paired-session");
	const itself = page.getByTestId("browser-device");
	const stream = page.getByTestId("browser-frame");
	await other.click();
	await page.getByTestId("views-rail-browser").click();
	await expect(
		itself.contentFrame().getByRole("heading", { name: "Shop" }),
	).toBeVisible();
	await page.getByRole("button", { name: "This device" }).click();
	await expect(stream).toBeVisible();

	const descriptor = `${remote.origin}/environment/descriptor`;
	await page.route(descriptor, (route) => route.abort());
	remote.disconnect();
	await expect(stream).toHaveCount(0);
	await page.unroute(descriptor);
	await expect(stream).toBeVisible();
	await expect(itself).toHaveCount(0);
});
