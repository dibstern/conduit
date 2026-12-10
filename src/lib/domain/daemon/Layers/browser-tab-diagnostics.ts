// What a Browser Tab's page reported since its last snapshot: console errors,
// requests that failed or answered 400 and up, and requests the session network
// policy refused. Each report is kept until the cap, then only counted.

import type { Page } from "playwright-core";
import { BROWSER_DIAGNOSTICS_MAX } from "../../../contracts/page-constants.js";
import type { BrowserTabDiagnostics } from "../Services/browser-tabs.js";

export interface Diagnostics extends BrowserTabDiagnostics {
	readonly consoleErrors: string[];
	readonly failedRequests: BrowserTabDiagnostics["failedRequests"][number][];
	readonly refusedRequests: BrowserTabDiagnostics["refusedRequests"][number][];
	dropped: number;
}

export const noDiagnostics = (): Diagnostics => ({
	consoleErrors: [],
	failedRequests: [],
	refusedRequests: [],
	dropped: 0,
});

/** A tab that already left the list has no diagnostics to add to. */
export const note = (
	diagnostics: Diagnostics | undefined,
	add: (diagnostics: Diagnostics) => void,
) => {
	if (diagnostics === undefined) return;
	const kept =
		diagnostics.consoleErrors.length +
		diagnostics.failedRequests.length +
		diagnostics.refusedRequests.length;
	if (kept < BROWSER_DIAGNOSTICS_MAX) add(diagnostics);
	else diagnostics.dropped += 1;
};

/** Notes the page's reports into its tab's current diagnostics. */
export const watchDiagnostics = (
	page: Pick<Page, "on">,
	current: () => Diagnostics | undefined,
) => {
	page.on("console", (message) => {
		if (message.type() === "error")
			note(current(), (d) => d.consoleErrors.push(message.text()));
	});
	page.on("pageerror", (error) =>
		note(current(), (d) => d.consoleErrors.push(error.message)),
	);
	page.on("requestfailed", (request) =>
		note(current(), (d) =>
			d.failedRequests.push({
				url: request.url(),
				failure: request.failure()?.errorText ?? "failed",
			}),
		),
	);
	page.on("response", (response) => {
		if (response.status() >= 400)
			note(current(), (d) =>
				d.failedRequests.push({
					url: response.url(),
					failure: `HTTP ${response.status()}`,
				}),
			);
	});
};
