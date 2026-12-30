// T3 Code's route identity rule exercised with the same raw session ID on A and B.
// Fail on a lost, replayed or misdirected message, including a queued send that
// drains after switching the selected row. Counts come from each durable ledger.
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";
import { AppPage } from "../page-objects/app.page.js";

test.use(environmentOptions);
function admissions(path: string) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		return db
			.prepare(
				"SELECT json_extract(data,'$.inputId') AS id, count(*) AS n FROM events WHERE type='input.admitted' GROUP BY 1",
			)
			.all();
	} finally {
		db.close();
	}
}

test("interactive B follows host picks, defaults and drafts through an A outage", async ({
	page,
	hosts: { a, local, remote, host, invite },
}) => {
	const log = recordEnvironment(page, local.origin, remote.origin);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await host
		.getByRole("checkbox", { name: "Allow interactive access" })
		.check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	await page.getByTestId("paired-session").click();
	const app = new AppPage(page);
	await expect(app.input).toBeEditable();
	await expect.poll(() => log.count("B", "GetModels")).toBeGreaterThan(0);
	const before = log.count("B", "GetModels");
	await host.evaluate(
		async (sessionId) => {
			const socket = new WebSocket("/rpc");
			await new Promise<void>((resolve) => {
				socket.onopen = () => resolve();
			});
			const write = (tag: string, payload: object, id: string) =>
				new Promise<void>((resolve, reject) => {
					socket.onmessage = (event) => {
						const reply = JSON.parse(event.data);
						if (reply.requestId !== id) return;
						if (reply.exit._tag === "Success") resolve();
						else reject(new Error(tag + JSON.stringify(reply.exit)));
					};
					socket.send(
						JSON.stringify({
							_tag: "Request",
							id,
							tag,
							payload: { _tag: tag, ...payload },
							headers: [],
						}),
					);
				});
			await write(
				"SetDefaultPermissionMode",
				{ projectSlug: "e2e-replay", mode: "acceptEdits" },
				"1",
			);
			await write(
				"SwitchModel",
				{ sessionId, modelId: "nemotron-3-super-free", providerId: "opencode" },
				"2",
			);
			socket.close();
		},
		decodeURIComponent(a.projectUrl.slice(3)),
	);
	await expect
		.configure({ soft: true })
		.poll(() => log.count("B", "GetModels"), { timeout: 4000 })
		.toBeGreaterThan(before);
	await page.getByRole("button", { name: / · Online/ }).click();
	await page.getByRole("button", { name: "New session on e2e-replay" }).click();
	const mode = page.locator(
		'[data-testid="permission-mode-badge"]:visible, [data-testid="composer-word-approvals"]:visible',
	);
	await expect
		.soft(mode)
		.toHaveAttribute("data-hot", "true", { timeout: 4000 });
	local.stop();
	await expect
		.poll(
			() =>
				log.since().filter((e) => e.recipient === "A" && e.event === "close")
					.length,
		)
		.toBeGreaterThan(0);
	await expect(page.locator("#connect-overlay")).toBeHidden({ timeout: 4000 });
	await app.input.fill("draft on B");
	await expect.poll(() => log.count("B", "SyncInputDraft")).toBeGreaterThan(0);
	await app.sendMessage("launch on B");
	await expect(page).toHaveURL(/\/s\/[^?]+\?env=/);
	expect(log.count("B", "CreateSession")).toBe(1);
});

test("queued input stays on its original machine across same-ID selection", async ({
	page,
	hosts: { a, b, local, remote, host, invite },
}, info) => {
	const log = recordEnvironment(page, local.origin, remote.origin);
	const errors: string[] = [];
	for (const actor of [page, host])
		actor.on("pageerror", (e) => errors.push(e.name));
	await host.goto(remote.origin);
	await expect(host.getByPlaceholder("PIN (4-8 digits)")).toBeVisible();
	await signIn(host);
	await settings(host);
	await host
		.getByRole("checkbox", { name: "Allow interactive access" })
		.check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const row = page.getByTestId("paired-session");
	const localRow = page.locator(
		`[data-session-id="${decodeURIComponent(a.projectUrl.slice(3))}"]:not([data-environment])`,
	);
	const app = new AppPage(page);
	const counts = () => ({
		A: admissions(a.eventsDbPath),
		B: admissions(b.eventsDbPath),
	});
	try {
		await expect(row).toBeVisible();
		await row.click();
		const id = await row.getAttribute("data-environment");
		await expect(page).toHaveURL(local.origin + a.projectUrl + "?env=" + id);
		await expect.poll(() => log.count("B", "SubscribeSessionDetail")).toBe(1);
		await expect(app.input).toBeEditable();
		await expect.poll(() => log.count("B", "GetFileTree")).toBeGreaterThan(0);
		expect(log.count("B", "SubscribeInstances")).toBe(1);
		expect(log.count("B", "SubscribeDrafts")).toBe(1);
		expect(log.count("B", "SubscribeApprovals")).toBe(1);
		const now = Date.now();
		await page.clock.setFixedTime(now);
		for (let i = 0; i < 6; i++) await app.sendMessage(`paired input ${i}`);
		await expect(
			page.getByText("Message queued — sending shortly"),
		).toBeVisible();
		await localRow.click();
		await expect(page).toHaveURL(local.origin + a.projectUrl);
		await page.clock.setFixedTime(now + 11000);
		await expect.poll(() => counts().B.length, { timeout: 20000 }).toBe(6);
		expect(counts().A).toHaveLength(0);
		expect(counts().B.every(({ n }) => n === 1)).toBe(true);
		expect(log.count("A", "input.submit")).toBe(0);
		expect(log.count("B", "input.submit")).toBe(6);
		// MockOpenCodeServer replays recorded prompts and replies. Its durable
		// output identifies the remote transcript independently of optimistic text.
		await expect(app.messages).not.toContainText(
			"Hello, reply with just the word pong",
		);
		await page.goBack();
		await expect(app.messages).toContainText(
			"Hello, reply with just the word pong",
		);
		expect(log.count("B", "SubscribeInstances")).toBe(1);
		await page.reload();
		await expect(app.messages).toContainText(
			"Hello, reply with just the word pong",
		);
		await page.goForward();
		await expect(page).toHaveURL(local.origin + a.projectUrl);
		await expect(app.messages).not.toContainText(
			"Hello, reply with just the word pong",
		);
		await page.getByRole("button", { name: / · Online/ }).click();
		const launch = page.getByRole("button", {
			name: "New session on e2e-replay",
		});
		await expect(launch).toBeVisible();
		await launch.click();
		await expect(page).toHaveURL(/\/draft\/[^?]+\?.*env=/);
		await app.sendMessage("remote launch");
		await expect.poll(() => counts().B.length).toBe(7);
		await expect(page).toHaveURL(/\/s\/[^?]+\?env=/);
		expect(log.count("B", "CreateSession")).toBe(1);
		expect(log.count("A", "CreateSession")).toBe(0);
		expect(log.count("B", "input.submit")).toBe(6);
		expect(counts().A).toHaveLength(0);
		expect(errors).toEqual([]);
		await info.attach("remote-launch", {
			body: await page.screenshot(),
			contentType: "image/png",
		});
	} finally {
		await info.attach("input-admissions", {
			body: JSON.stringify(counts()),
			contentType: "application/json",
		});
		await log.attach(info);
	}
});

test("revocation rejects a queued sixth send and a stale link stays off A", async ({
	page,
	hosts: { a, b, local, remote, host, invite },
}, info) => {
	const log = recordEnvironment(page, local.origin, remote.origin);
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await host
		.getByRole("checkbox", { name: "Allow interactive access" })
		.check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const row = page.getByTestId("paired-session");
	await row.click();
	const app = new AppPage(page);
	await expect(app.input).toBeEditable();
	const now = Date.now();
	await page.clock.setFixedTime(now);
	for (let i = 0; i < 6; i++) await app.sendMessage("before revocation " + i);
	await expect.poll(() => admissions(b.eventsDbPath).length).toBe(5);
	await expect(
		page.getByText("Message queued — sending shortly"),
	).toBeVisible();
	await host.getByRole("button", { name: "Refresh devices" }).click();
	await host.getByRole("button", { name: "Revoke device" }).click();
	await expect(page.getByText(/· Revoked/).first()).toBeVisible();
	await expect(app.input).toHaveCount(0);
	await expect(app.messages).toHaveCount(0);
	await page.clock.setFixedTime(now + 12000);
	// A live local message queued behind it witnesses the drain.
	await page
		.locator(
			`[data-session-id="${decodeURIComponent(a.projectUrl.slice(3))}"]:not([data-environment])`,
		)
		.click();
	await app.sendMessage("only on A");
	await expect
		.poll(() => admissions(a.eventsDbPath).length, { timeout: 16000 })
		.toBe(1);
	expect(admissions(b.eventsDbPath)).toHaveLength(5);
	expect(log.count("B", "input.submit")).toBe(5);
	expect(log.count("A", "input.submit")).toBe(1);
	await page.goto(local.origin + a.projectUrl + "?env=" + crypto.randomUUID());
	await expect(
		page.getByText("Pair this machine to open this link."),
	).toBeVisible();
	await expect(app.input).toHaveCount(0);
	await log.attach(info);
});

for (const tag of ["CreateSession", "input.submit"]) {
	test(
		"a lost " + tag + " reply never replays the original command",
		async ({ page, hosts: { a, b, local, remote, host, invite } }, info) => {
			const log = recordEnvironment(page, local.origin, remote.origin);
			await page.addInitScript(
				({ origin, tag }) => {
					let lost = false;
					window.WebSocket = class extends WebSocket {
						private pending: string | undefined;
						override send(data: Parameters<WebSocket["send"]>[0]) {
							if (
								!lost &&
								typeof data === "string" &&
								new URL(this.url).host === new URL(origin).host &&
								data.startsWith("{")
							) {
								const frame = JSON.parse(data);
								if (frame._tag === "Request" && frame.tag === tag) {
									this.pending = frame.id;
								}
							}
							super.send(data);
						}
						constructor(...args: ConstructorParameters<typeof WebSocket>) {
							super(...args);
							this.addEventListener("message", (event) => {
								if (
									lost ||
									!this.pending ||
									typeof event.data !== "string" ||
									!event.data.startsWith("{")
								)
									return;
								const frame = JSON.parse(event.data);
								if (frame._tag === "Exit" && frame.requestId === this.pending) {
									lost = true;
									document.documentElement.dataset["lost"] = tag;
									event.stopImmediatePropagation();
									this.close();
								}
							});
						}
					};
				},
				{ origin: remote.origin, tag },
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
			const row = page.getByTestId("paired-session");
			if (tag === "CreateSession") {
				await page.getByRole("button", { name: / · Online/ }).click();
				await page
					.getByRole("button", { name: "New session on e2e-replay" })
					.click();
			} else await row.click();
			const app = new AppPage(page);
			await app.sendMessage("single admission");
			await expect(page.locator("html")).toHaveAttribute("data-lost", tag);
			await expect
				.poll(() => log.count("B", "SubscribeShell"))
				.toBeGreaterThanOrEqual(2);
			await expect(row.first().getByTestId("session-computer")).toHaveAttribute(
				"data-access",
				"interactive",
			);
			expect(admissions(a.eventsDbPath)).toHaveLength(0);
			expect(admissions(b.eventsDbPath)).toMatchObject([{ n: 1 }]);
			expect(log.count("B", tag)).toBe(1);
			expect(
				log.count(
					"B",
					tag === "CreateSession" ? "input.submit" : "CreateSession",
				),
			).toBe(0);
			await log.attach(info);
		},
	);
}
