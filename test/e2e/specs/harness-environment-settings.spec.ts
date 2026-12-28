// Equal account ids, different machines: an old save must never update the
// pane now on screen. A disappearing grant must never select a local account.
import { expect } from "@playwright/test";
import { Effect } from "effect";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";

test.use(environmentOptions);
test("a delayed setting response cannot change the replacement pane", async ({
	page,
	hosts: { a, b, local, remote, host, invite },
}, info) => {
	const log = recordEnvironment(page, local.origin, remote.origin);
	const read = (h: typeof a) =>
		h.project.daemon.runPromise(
			Effect.flatMap(DaemonSettings, (service) => service.get),
		);
	for (const h of [a, b])
		await h.project.daemon.runPromise(
			Effect.flatMap(DaemonSettings, (service) =>
				service.update((current) => ({ ...current, sessionTools: false })),
			),
		);
	await page.addInitScript((origin) => {
		window.WebSocket = class extends WebSocket {
			private save?: string;
			override send(data: Parameters<WebSocket["send"]>[0]) {
				if (
					typeof data === "string" &&
					data.startsWith("{") &&
					new URL(this.url).host === new URL(origin).host
				) {
					const req = JSON.parse(data);
					if (req._tag === "Request" && req.tag === "SetSessionTools")
						this.save = req.id;
				}
				super.send(data);
			}
			constructor(...args: ConstructorParameters<typeof WebSocket>) {
				super(...args);
				this.addEventListener("message", (event) => {
					if (
						!this.save ||
						typeof event.data !== "string" ||
						!event.data.startsWith("{")
					)
						return;
					const response = JSON.parse(event.data);
					if (response._tag !== "Exit" || response.requestId !== this.save)
						return;
					event.stopImmediatePropagation();
					delete this.save;
					document.body.dataset["saveHeld"] = "yes";
					window.addEventListener(
						"releaseSave",
						() =>
							this.dispatchEvent(
								new MessageEvent("message", { data: event.data }),
							),
						{ once: true },
					);
				});
			}
		};
	}, remote.origin);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	for (const access of ["interactive", "administrative"])
		await host
			.getByRole("checkbox", { name: `Allow ${access} access` })
			.check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const row = page.getByTestId("paired-session");
	await row.click();
	const id = await row.getAttribute("data-environment");
	if (!id) throw new Error("Expected paired id");
	await settings(page);
	const target = page.getByLabel("Settings machine");
	const toggle = page.getByRole("switch", { name: "Toggle session tools" });
	try {
		await expect(target).toHaveValue(id);
		await expect(toggle).toHaveAttribute("aria-checked", "false");
		await toggle.click();
		await expect(page.locator("body")).toHaveAttribute("data-save-held", "yes");
		await target.selectOption("local");
		await page.evaluate(() => window.dispatchEvent(new Event("releaseSave")));
		await expect(toggle).toHaveAttribute("aria-checked", "false");
		expect((await read(b)).sessionTools).toBe(true);
		expect((await read(a)).sessionTools).toBe(false);
		await target.selectOption(id);
		await expect(toggle).toHaveAttribute("aria-checked", "true");
		await page.reload();
		await expect(row).toBeVisible();
		await settings(page);
		await expect(target).toHaveValue(id);
		await expect(toggle).toHaveAttribute("aria-checked", "true");
		await host.getByRole("button", { name: "Refresh devices" }).click();
		await host
			.getByRole("checkbox", { name: "Administrative access", exact: true })
			.uncheck();
		await expect(toggle).toHaveCount(0);
		await expect(target).toHaveValue(id);
		expect(log.count("A", "SetSessionTools")).toBe(0);
		expect(log.count("B", "SetSessionTools")).toBe(1);
	} finally {
		await log.attach(info);
	}
});

test("equal provider names retain their own config, auth and polling lifetime", async ({
	page,
	hosts: { local, remote, host, invite, b },
}, info) => {
	const log = recordEnvironment(page, local.origin, remote.origin);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await host
		.getByRole("checkbox", { name: "Allow administrative access" })
		.check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const row = page.getByTestId("paired-session");
	await row.click();
	const id = await row.getAttribute("data-environment");
	if (!id) throw new Error("Missing environment");
	await settings(page);
	const target = page.getByLabel("Settings machine");
	const account = page
		.locator('[data-driver="codex"]')
		.filter({ hasText: "Equal name" })
		.first();
	const field = page.getByTestId("instance-form-configdir");
	const auth = page.getByTestId("codex-auth-account");
	const folder = (name: string) => info.outputPath(name, "codex");
	try {
		for (const [machine, name] of [
			[id, "B"],
			["local", "A"],
		] as const) {
			await target.selectOption(machine);
			await page.getByTestId("add-instance-btn").click();
			await page.getByTestId("instance-form-driver-codex").click();
			await page.getByTestId("instance-form-name").fill("Equal name");
			await field.fill(folder(name));
			await page.getByTestId("instance-form-save").click();
			await expect(account).toBeVisible();
			await account.getByRole("button").first().click();
			await expect(auth).toBeVisible();
			await account.getByTestId("edit-instance-btn").click();
			await expect(field).toHaveValue(folder(name));
		}
		expect(log.count("A", "AddInstance")).toBe(1);
		expect(log.count("B", "AddInstance")).toBe(1);
		expect(log.count("B", "GetCodexAuth")).toBeGreaterThan(0);
		await target.selectOption(id);
		await account.getByRole("button").first().click();
		await account.getByTestId("edit-instance-btn").click();
		await expect(field).toHaveValue(folder("B"));
		const other = host
			.locator('[data-driver="codex"]')
			.filter({ hasText: "Equal name" })
			.first();
		await other.getByRole("button").first().click();
		await other.getByTestId("remove-instance-btn").click();
		await host.getByTestId("confirm-modal-action").click();
		await expect(account).toHaveCount(0);
		await expect(field).toHaveCount(0);
		await expect(auth).toHaveCount(0);
		await target.selectOption("local");
		await expect(account).toBeVisible();
		await page.evaluate(() => {
			document.body.dataset["noReload"] = "yes";
		});
		await b.restart();
		await expect(row).toBeVisible();
		await expect(page.locator("body")).toHaveAttribute("data-no-reload", "yes");
		await expect(target).toHaveValue("local");
		await expect(account).toBeVisible();
	} finally {
		await log.attach(info);
	}
});
