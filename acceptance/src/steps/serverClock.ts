import { expect, type Page } from "@playwright/test";
import { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
import type { StubTable } from "../../../test/helpers/stub-ws-rpc.js";
import type { StepHandler } from "../runtime.js";
import { requireRpcControl } from "./shared.js";

/**
 * Answer the page's server time request with `stub`, then show the page again:
 * it measures the server's clock on every visible (ADR-0018). Resolves once the
 * page has had the reply.
 */
async function answerServerTime(
	page: Page,
	stub: NonNullable<StubTable["GetServerTime"]>,
): Promise<void> {
	const rpc = requireRpcControl(page);
	const previous = rpc.onReply;
	let replied = false;
	rpc.onReply = (request) => {
		previous?.(request);
		if (request.tag === "GetServerTime") replied = true;
	};
	rpc.setStubs({ GetServerTime: stub });
	await page.evaluate(() =>
		document.dispatchEvent(new Event("visibilitychange")),
	);
	await expect
		.poll(() => replied, { message: "A shown page asks the server's time" })
		.toBe(true);
	// The reply left before this round trip, so the page has read it.
	await page.evaluate(() => undefined);
}

export const serverClockHandlers: StepHandler[] = [
	{
		name: "set the server's clock against the page's",
		match: /^the server's clock is (-?\d+) seconds ahead of the page's$/,
		run: async ({ world, match }) => {
			const ahead = Number(match[1]) * 1000;
			await answerServerTime(world.page, async () => ({
				now: (await world.page.evaluate(() => Date.now())) + ahead,
			}));
		},
	},
	{
		name: "answer the server time request as an older daemon",
		match: /^the daemon does not know the server's time$/,
		run: async ({ world }) => {
			// An older daemon fails only this request. A thrown defect would make
			// the mock end the whole socket, so fail it as a typed error instead.
			await answerServerTime(world.page, () => {
				throw new WsRpcError({ message: "Unknown request tag: GetServerTime" });
			});
		},
	},
];
