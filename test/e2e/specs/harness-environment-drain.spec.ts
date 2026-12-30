// Failures: a paired machine's drain is invisible in this tab, reads as this
// machine's own, or is cancelled on the wrong machine; a device without server
// controls is offered the button.
import { expect } from "@playwright/test";
import { Effect } from "effect";
import { Admission } from "../../../src/lib/domain/daemon/Services/admission.js";
import type { ReplayHarness } from "../helpers/e2e-harness.js";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";

const gate = (machine: ReplayHarness) =>
	machine.project.daemon.runPromise(Admission);

test.use(environmentOptions);
test("a paired machine's drain shows here and is cancelled on that machine", async ({
	page,
	hosts: { a, b, remote, host, invite },
}, info) => {
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	for (const access of ["interactive access", "server controls"])
		await host.getByRole("checkbox", { name: `Allow ${access}` }).check();
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const row = page.getByTestId("paired-session");
	await row.click();
	const notice = page.getByText("takes no new work");
	const group = page.getByRole("button", { name: /· Draining/ });
	const cancel = page.getByRole("button", { name: "Take work again" });
	await expect(notice).toHaveCount(0);

	const [own, other] = await Promise.all([gate(a), gate(b)]);
	const { id } = await Effect.runPromise(own.begin);
	await Effect.runPromise(other.begin);
	await page.reload();
	await expect(group).toBeVisible();
	// One notice for this machine, one that names the paired one.
	await expect(notice).toHaveCount(2);
	await expect(notice.filter({ hasText: "This server" })).toHaveCount(1);
	await page.screenshot({ path: info.outputPath("draining.png") });

	// Without server controls the notice stays and the button goes.
	const controls = host.getByRole("checkbox", {
		name: "Server controls",
		exact: true,
	});
	await host.getByRole("button", { name: "Refresh devices" }).click();
	await controls.uncheck();
	await expect(cancel).toHaveCount(1);
	await expect(notice).toHaveCount(2);
	await controls.check();
	await expect(cancel).toHaveCount(2);

	const paired = page
		.getByRole("status")
		.filter({ hasText: "takes no new work" })
		.filter({ hasNotText: "This server" });
	await paired.getByRole("button", { name: "Take work again" }).click();
	await expect(group).toHaveCount(0);
	await expect(notice).toHaveCount(1);
	expect(other.drain()).toBeNull();
	expect(own.drain()?.id).toBe(id);
});
