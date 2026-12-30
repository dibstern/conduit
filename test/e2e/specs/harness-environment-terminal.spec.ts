// T3 terminalSession's equal-cursor reset case. The two real PTY hosts
// allocate random UUIDs, so present the first one from each as the same
// wire ID, translating that ID back only on the host's own socket.
import { expect } from "@playwright/test";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";

test.use(environmentOptions);
test("same-ID terminal switches without replay or cross-machine input", async ({
	page,
	hosts: { a, host, invite, local, remote },
}, info) => {
	const log = recordEnvironment(page, local.origin, remote.origin);
	const alias = "local-pty-00000000-0000-4000-8000-000000000000";
	await page.addInitScript((common) => {
		const ids = new Map<string, string>();
		window.WebSocket = class extends WebSocket {
			constructor(...args: ConstructorParameters<typeof WebSocket>) {
				super(...args);
				const host = new URL(this.url).host;
				this.addEventListener("message", (e) => {
					if (typeof e.data !== "string" || !e.data.includes("local-pty-"))
						return;
					const id = e.data.match(/local-pty-[a-f0-9-]{36}/)?.[0];
					if (!id) return;
					ids.set(host, id);
					Object.defineProperty(e, "data", {
						value: e.data.replaceAll(id, common),
					});
				});
			}
			override send(data: Parameters<WebSocket["send"]>[0]) {
				const id = ids.get(new URL(this.url).host);
				super.send(
					id && typeof data === "string" ? data.replaceAll(common, id) : data,
				);
			}
		};
	}, alias);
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
		`[data-session-id="${decodeURIComponent(a.projectUrl.slice(3))}"]:not([data-environment])`,
	);
	const rail = page.getByTestId("views-rail-terminal");
	const panel = page.locator("#terminal-panel");
	const output = panel.locator(".xterm-rows");
	const input = panel.locator(".xterm-helper-textarea");
	const marker = async (label: string) => {
		await expect(panel.locator(".term-tab")).toHaveAttribute(
			"data-pty-id",
			alias,
		);
		await input.focus();
		await page.keyboard.insertText(`printf 'HOST_%s\\n' ${label}`);
		await page.keyboard.press("Enter");
		await expect(output).toContainText("HOST_" + label);
	};
	try {
		await other.click();
		await expect(rail).toBeVisible();
		await rail.click();
		await marker("B");
		expect(log.count("A", "PtyInput")).toBe(0);
		const sent = log.count("B", "PtyInput");
		expect(sent).toBeGreaterThan(0);
		await here.click();
		await expect(output).toHaveCount(0);
		await panel.getByTitle("New terminal", { exact: true }).click();
		await marker("A");
		await expect(output).not.toContainText("HOST_B");
		expect(log.count("B", "PtyInput")).toBe(sent);
		const localInputs = log.count("A", "PtyInput");
		await other.click();
		await expect(output).toContainText("HOST_B");
		await expect(output).not.toContainText("HOST_A");
		await page.setViewportSize({ width: 1370, height: 890 });
		await expect.poll(() => log.count("B", "ResizePty")).toBeGreaterThan(0);
		remote.disconnect();
		await expect
			.poll(() => log.count("B", "SubscribePtys"))
			.toBeGreaterThanOrEqual(3);
		await expect(output).toContainText("HOST_B");
		expect((await output.innerText()).split("HOST_B")).toHaveLength(2);
		expect(log.count("A", "PtyInput")).toBe(localInputs);
		await host.getByRole("button", { name: "Refresh devices" }).click();
		await expect(
			host.getByRole("button", { name: "Revoke device" }),
		).toBeVisible();
		await host
			.getByText("Customize permissions", { exact: true })
			.last()
			.click();
		const write = host
			.getByRole("checkbox", { name: "Use terminals", exact: true })
			.last();
		await write.uncheck();
		const close = panel.getByTitle("Close terminal", { exact: true });
		await expect(close).toHaveCount(0);
		await expect(output).toContainText("HOST_B");
		const inputs = log.count("B", "PtyInput");
		await input.focus({ timeout: 4000 });
		await page.keyboard.insertText("blocked");
		await write.check({ timeout: 4000 });
		await expect(close).toBeVisible();
		expect(log.count("B", "PtyInput")).toBe(inputs);
		await close.click();
		await expect.poll(() => log.count("B", "ClosePty")).toBe(1);
		await here.click();
		await expect
			.poll(() => log.count("A", "SubscribePtys"))
			.toBeGreaterThanOrEqual(2);
		await rail.click();
		await expect(output).toContainText("HOST_A");
		expect(log.count("A", "ClosePty")).toBe(0);
		await host.getByRole("button", { name: "Refresh devices" }).click();
		await host
			.getByRole("checkbox", { name: "Interactive access", exact: true })
			.uncheck();
		await expect(
			other.getByRole("button", { name: /, read only$/ }),
		).toBeVisible();
		await other.click();
		await expect(rail).toHaveCount(0);
		await expect(input).toHaveCount(0);
	} finally {
		await log.attach(info);
	}
});
