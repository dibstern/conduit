// Failures: a drain is invisible in a tab already open or opened later, a
// refused send loses the draft or looks sent, or cancelling leaves the server
// refusing work.
import { writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { ChatPage } from "../page-objects/chat.page.js";

test("a drain shows in the app, keeps a refused draft, and can be cancelled there", async ({
	page,
	harness,
}, testInfo) => {
	const browser = await harness.connect();
	const sessionId = await browser.createSession("Drain proof");
	const app = new AppPage(page);
	const chat = new ChatPage(page);
	const banner = page.getByText("takes no new work");
	const text = "send this once the drain is over";
	const admitted = () => {
		const db = new Database(harness.daemonStorePath(), { readonly: true });
		try {
			return db
				.prepare(
					"SELECT 1 FROM events WHERE type = 'input.admitted' AND session_id = ?",
				)
				.all(sessionId).length;
		} finally {
			db.close();
		}
	};

	await app.goto(`${harness.baseUrl}/s/${sessionId}`);
	await expect(banner).toHaveCount(0);
	const drain = await harness.requestRpc({ _tag: "BeginDrain" });
	await expect(banner).toBeVisible();
	await page.reload();
	await expect(banner).toBeVisible();

	await app.sendMessage(text);
	await expect(page.getByText("Nothing was started").first()).toBeVisible();
	await expect(app.input).toHaveValue(text);
	expect(admitted()).toBe(0);
	await page.screenshot({ path: testInfo.outputPath("draining.png") });

	await page.getByRole("button", { name: "Take work again" }).click();
	await expect(banner).toHaveCount(0);
	const after = await harness.requestRpc({ _tag: "GetActivity" });
	expect(after.drain).toBeNull();
	await app.sendMessage(text);
	await expect.poll(admitted).toBe(1);
	await chat.waitForStreamingComplete();
	writeFileSync(
		testInfo.outputPath("drain-proof.json"),
		JSON.stringify({ sessionId, drain, after }, null, 2),
	);
});
