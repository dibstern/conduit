// A Browser Tab's page reports, collected between snapshots.
//
// How it could fail:
// - a console message that is not an error, or a response under 400, is reported
// - a failed request with no failure text is lost
// - reports past the cap are kept, or are not counted as dropped
// - a report for a tab that already left the list throws

import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { BROWSER_DIAGNOSTICS_MAX } from "../../../src/lib/contracts/page-constants.js";
import {
	type Diagnostics,
	noDiagnostics,
	watchDiagnostics,
} from "../../../src/lib/domain/daemon/Layers/browser-tab-diagnostics.js";

const watched = () => {
	const page = new EventEmitter();
	let diagnostics: Diagnostics | undefined = noDiagnostics();
	watchDiagnostics(page as unknown as Pick<Page, "on">, () => diagnostics);
	return {
		page,
		current: () => diagnostics,
		leave: () => {
			diagnostics = undefined;
		},
	};
};

const consoleMessage = (type: string, text: string) => ({
	type: () => type,
	text: () => text,
});

it("keeps console errors, failed requests and error responses only", () => {
	const { page, current } = watched();
	page.emit("console", consoleMessage("log", "hello"));
	page.emit("console", consoleMessage("error", "boom"));
	page.emit("pageerror", new Error("thrown"));
	page.emit("requestfailed", {
		url: () => "http://localhost/a.js",
		failure: () => ({ errorText: "net::ERR_FAILED" }),
	});
	page.emit("requestfailed", {
		url: () => "http://localhost/b.js",
		failure: () => null,
	});
	page.emit("response", { url: () => "http://localhost/", status: () => 200 });
	page.emit("response", {
		url: () => "http://localhost/c.png",
		status: () => 404,
	});
	expect(current()).toEqual({
		consoleErrors: ["boom", "thrown"],
		failedRequests: [
			{ url: "http://localhost/a.js", failure: "net::ERR_FAILED" },
			{ url: "http://localhost/b.js", failure: "failed" },
			{ url: "http://localhost/c.png", failure: "HTTP 404" },
		],
		refusedRequests: [],
		dropped: 0,
	});
});

it("counts reports past the cap, and ignores a tab that left", () => {
	const { page, current, leave } = watched();
	for (let index = 0; index < BROWSER_DIAGNOSTICS_MAX + 2; index += 1)
		page.emit("pageerror", new Error(`error ${index}`));
	expect(current()?.consoleErrors).toHaveLength(BROWSER_DIAGNOSTICS_MAX);
	expect(current()?.dropped).toBe(2);
	leave();
	expect(() => page.emit("pageerror", new Error("late"))).not.toThrow();
});
