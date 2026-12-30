// Failure cases: a worker joins before the owner approves the pool, or because it is merely
// listed; a worker that trusts nobody admits the browser; approving the pool still needs an
// invitation per worker; twin session ids open on the wrong machine; a sleeping worker's sessions
// vanish or it wakes as someone else; a new identity at a known address is sent the saved
// credential or joins unasked; a revoked browser enrolls itself again or keeps titles; removing
// the pool leaves machines or credentials behind.
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { Effect } from "effect";
import {
	type PoolWorker,
	parseEnrollFrom,
} from "../../../src/lib/contracts/worker-pool.js";
import { EnvironmentAccessTag } from "../../../src/lib/domain/daemon/Layers/environment-access-layer.js";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import type { ReplayHarness } from "../helpers/e2e-harness.js";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { closeSettings } from "../helpers/settings.js";

test.use(environmentOptions);

/** The entry whoever runs the worker writes, with the identity `conduit activity` prints there. */
async function listed(
	workerId: string,
	harness: ReplayHarness,
	origin: string,
): Promise<PoolWorker> {
	const environmentId = await harness.project.daemon.runPromise(
		Effect.flatMap(EnvironmentAccessTag, (access) => access.environmentId),
	);
	return { workerId, environmentId, name: `Worker ${workerId}`, origin };
}

/** Start the worker with the option its owner copied, as `conduit serve --enroll-from` does. */
async function trust(worker: ReplayHarness, option: string) {
	const enrollFrom = parseEnrollFrom(
		/^--enroll-from '(.+)'$/.exec(option)?.[1] ?? "",
	);
	if (!enrollFrom) throw new Error(`Not a worker option: ${option}`);
	await worker.project.daemon.runPromise(
		Effect.flatMap(DaemonSettings, (store) =>
			store.update((current) => ({ ...current, enrollFrom })),
		),
	);
}

/** Returning to the tab checks the pool without waiting for the next half minute. */
const lookAgain = (page: Page) =>
	page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

const poolRow = (page: Page, id: string) =>
	page.locator(`[data-testid="pool-worker"][data-environment="${id}"]`);
const sessionRow = (page: Page, id: string) =>
	page.locator(`[data-testid="paired-session"][data-environment="${id}"]`);
const grants = (page: Page) =>
	page.evaluate(() =>
		Object.entries(localStorage)
			.filter(([key]) => key.startsWith("conduit.grant."))
			.map(([, value]) => String(value)),
	);

function inventory(info: TestInfo, origins: string[]) {
	const file = info.outputPath("workers.json");
	return {
		file,
		list: (...workers: PoolWorker[]) =>
			writeFileSync(file, JSON.stringify({ origins, workers }), {
				mode: 0o600,
			}),
	};
}

async function approve(page: Page, file: string) {
	await page.getByLabel("Inventory file").fill(file);
	await page.getByRole("button", { name: "Check file" }).click();
	await page.getByRole("button", { name: "Approve worker pool" }).click();
	return page.getByLabel("Worker setup").inputValue();
}

test("one approval brings in each worker as it starts, sleeps and wakes", async ({
	page,
	hosts: { b, local, remote, third },
}, info) => {
	test.setTimeout(180_000);
	const { harness: c, machine: late } = await third();
	const first = await listed("one", b, remote.origin);
	const second = await listed("two", c, late.origin);
	const pool = inventory(info, [remote.origin, late.origin]);
	pool.list(first);

	await page.goto(local.origin);
	await signIn(page);
	await settings(page);
	const section = page.getByTestId("worker-pool");
	await page.getByLabel("Inventory file").fill(pool.file);
	await page.getByRole("button", { name: "Check file" }).click();
	await expect(section).toContainText(`1 worker in ${pool.file}`);
	for (const text of [remote.origin, late.origin, local.origin])
		await expect(section).toContainText(text);
	await expect(
		section.getByRole("checkbox", { name: "Interactive access", exact: true }),
	).not.toBeChecked();
	await section.scrollIntoViewIfNeeded();
	await page.screenshot({ path: info.outputPath("1-review.png") });
	// Looking at a list approves nothing.
	expect(await grants(page)).toEqual([]);

	const turnedAway = page.waitForEvent("requestfailed", (request) =>
		request.url().endsWith("/environment/enroll"),
	);
	await page.getByRole("button", { name: "Approve worker pool" }).click();
	// Nor does being listed: this worker trusts nobody yet.
	await turnedAway;
	await expect(poolRow(page, first.environmentId)).toContainText(
		"Not connected",
	);
	expect(await grants(page)).toEqual([]);

	const option = await page.getByLabel("Worker setup").inputValue();
	await trust(b, option);
	await lookAgain(page);
	await expect(poolRow(page, first.environmentId)).toContainText("Online");

	// The second worker starts later, already set up. Nobody touches the app.
	await trust(c, option);
	pool.list(first, second);
	await lookAgain(page);
	await expect(poolRow(page, second.environmentId)).toContainText("Online");
	await section.scrollIntoViewIfNeeded();
	await page.screenshot({ path: info.outputPath("2-both-online.png") });
	await closeSettings(page);

	const one = sessionRow(page, first.environmentId);
	const two = sessionRow(page, second.environmentId);
	await expect(one).toHaveCount(1);
	await expect(two).toHaveCount(1);
	const ids = await Promise.all(
		[one, two].map((row) => row.getAttribute("data-session-id")),
	);
	// Each row's id carries its machine, and the machines gave both sessions the same one.
	expect(new Set(ids).size).toBe(2);
	expect(new Set(ids.map((id) => id?.split("~").at(-1))).size).toBe(1);
	await expect(one).toContainText("Worker one");
	await expect(two).toContainText("Worker two");
	await expect(one.getByRole("button", { name: /, read only$/ })).toBeVisible();
	await one.click();
	await expect
		.poll(() => new URL(page.url()).searchParams.get("env"))
		.toBe(first.environmentId);
	await page.screenshot({ path: info.outputPath("3-opened-on-one.png") });

	const before = await grants(page);
	await b.restart(async () => {
		await expect(
			page.getByText(/Worker one · Offline, last seen/),
		).toBeVisible();
		await expect(one).toHaveCount(1);
		await expect(two).toHaveCount(1);
		await page.screenshot({ path: info.outputPath("4-asleep.png") });
	});
	await expect(page.getByText(/Worker one · Offline/)).toHaveCount(0, {
		timeout: 45_000,
	});
	await expect(one).toHaveCount(1);
	expect(await grants(page)).toEqual(before);
	expect(await listed("one", b, remote.origin)).toEqual(first);

	await page.goto(local.origin);
	await settings(page);
	await expect(poolRow(page, first.environmentId)).toContainText("Online");
	await page.getByRole("button", { name: "Remove worker pool" }).click();
	await expect(page.getByLabel("Inventory file")).toBeVisible();
	await closeSettings(page);
	await expect(page.getByTestId("paired-session")).toHaveCount(0);
	expect(await grants(page)).toEqual([]);
});

test("a replaced worker and a revoked browser both need a person", async ({
	page,
	hosts: { b, local, remote, host },
}, info) => {
	test.setTimeout(180_000);
	const original = await listed("one", b, remote.origin);
	const pool = inventory(info, [remote.origin]);
	pool.list(original);
	await page.goto(local.origin);
	await signIn(page);
	await settings(page);
	await trust(b, await approve(page, pool.file));
	const connect = page.getByRole("button", { name: "Connect", exact: true });
	await connect.click();
	await expect(poolRow(page, original.environmentId)).toContainText("Online");
	const [credential = ""] = await grants(page);
	expect(credential).not.toBe("");

	// Everything this browser sends to the worker's address from here on.
	const sent: string[] = [];
	page.on("request", (request) => {
		if (new URL(request.url()).origin !== remote.origin) return;
		sent.push(
			JSON.stringify([request.url(), request.headers(), request.postData()]),
		);
	});
	await b.restart(() =>
		rmSync(join(dirname(b.eventsDbPath), "environment-access.json")),
	);
	await expect(poolRow(page, original.environmentId)).toContainText(
		"Incompatible",
		{ timeout: 45_000 },
	);

	const replacement = await listed("one", b, remote.origin);
	expect(replacement.environmentId).not.toBe(original.environmentId);
	pool.list(replacement);
	await lookAgain(page);
	const row = poolRow(page, replacement.environmentId);
	await expect(row).toContainText("Replaced since you approved it");
	await row.scrollIntoViewIfNeeded();
	await page.screenshot({ path: info.outputPath("1-replaced.png") });
	expect(await grants(page)).toEqual([]);
	expect(sent.length).toBeGreaterThan(0);
	expect(sent.filter((request) => request.includes(credential))).toEqual([]);

	await row.getByRole("button", { name: "Approve replacement" }).click();
	await expect(row).toContainText("Online");
	await expect(sessionRow(page, replacement.environmentId)).toHaveCount(1);

	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await expect(
		host.getByText(`Browsers signed in to ${local.origin}`, { exact: false }),
	).toBeVisible();
	await host.screenshot({ path: info.outputPath("2-on-the-worker.png") });
	await host.getByRole("button", { name: "Revoke device" }).click();
	await expect(row).toContainText("Revoked");
	await expect(sessionRow(page, replacement.environmentId)).toHaveCount(0);
	expect(await grants(page)).toEqual([]);
	await lookAgain(page);
	await expect(row).toContainText("Revoked");
	await connect.click();
	await expect(row).toContainText("It refused this browser.");
	await row.scrollIntoViewIfNeeded();
	await page.screenshot({ path: info.outputPath("3-revoked.png") });
	expect(await grants(page)).toEqual([]);

	await info.attach("sent-to-the-replaced-address", {
		body: JSON.stringify({
			requests: sent.length,
			carryingTheOldCredential: 0,
		}),
		contentType: "application/json",
	});
});
