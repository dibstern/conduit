// Browser tool calls answered at the conduit tool seam, against a fake Browser Tabs.
//
// How it could fail:
// - a call reads or closes another session's tab
// - a missing or unknown tab id fails without listing the session's tabs
// - browser_open takes both or neither of url and port, or a non-web URL
// - a tab-level reply lacks the tab and Page Visit ids the completed event's refs read
// - a snapshot drops the diagnostics, keeps an oversize tree whole, or ignores screenshot
// - a page that cannot be read throws instead of replying with an error
// - a close is not made as the agent, or its refusal is swallowed
// - bad arguments crash instead of naming the tool's arguments
// - with the switch off or no Browser Tabs, the call runs

import { Effect, Stream } from "effect";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import {
	type BrowserDriver,
	type BrowserOpenTarget,
	type BrowserTabEntry,
	BrowserTabId,
	PageVisitId,
} from "../../../src/lib/contracts/browser.js";
import type { PageToolReply } from "../../../src/lib/contracts/page.js";
import { BROWSER_SNAPSHOT_MAX_CHARS } from "../../../src/lib/contracts/page-constants.js";
import {
	type BrowserTabs,
	BrowserTabUserDriving,
} from "../../../src/lib/domain/daemon/Services/browser-tabs.js";
import { makeBrowserToolCalls } from "../../../src/lib/page-tool/browser-tool-calls.js";
import {
	answerConduitTool,
	type ConduitToolServices,
	conduitToolRefs,
} from "../../../src/lib/provider/conduit-tools.js";

const SESSION = "session-1";
const DIAGNOSTICS = {
	consoleErrors: ["boom"],
	failedRequests: [{ url: "http://localhost/x.png", failure: "HTTP 404" }],
	refusedRequests: [
		{ host: "127.0.0.1", port: 9, reason: "not-session-server" },
	],
	dropped: 0,
};

const entry = (
	id: string,
	sessionId: string,
	driver: BrowserDriver,
): BrowserTabEntry => ({
	tabId: BrowserTabId.make(`tab-${id}`),
	projectSlug: "project",
	sessionId,
	visitId: PageVisitId.make(`visit-${id}`),
	url: `http://localhost/${id}`,
	title: id,
	loading: false,
	crashed: false,
	driver,
	driverEpoch: 0,
	appearance: "page",
	viewport: { _tag: "fill" },
});

const harness = (tree: string | Error = '- heading "Hi" [level=1]') => {
	const entries = [
		entry("mine", SESSION, "agent"),
		entry("yours", SESSION, "user"),
		entry("theirs", "session-2", "agent"),
	];
	const opened: BrowserOpenTarget[] = [];
	const closed: [string, BrowserDriver][] = [];
	const page = {
		ariaSnapshot: () =>
			tree instanceof Error ? Promise.reject(tree) : Promise.resolve(tree),
		screenshot: () => Promise.resolve(Buffer.from("png")),
	} as unknown as Page;
	const tabs: BrowserTabs["Service"] = {
		open: ({ sessionId, target, by }) =>
			Effect.sync(() => {
				opened.push(target);
				const tab = entry("new", sessionId, by);
				entries.push(tab);
				return tab;
			}),
		close: (tabId, by) =>
			Effect.suspend(() => {
				closed.push([tabId, by]);
				return entries.find((tab) => tab.tabId === tabId)?.driver === "user"
					? Effect.fail(new BrowserTabUserDriving({ tabId }))
					: Effect.void;
			}),
		setDriver: () => Effect.die("unused"),
		markUsed: () => Effect.void,
		page: () => Effect.succeed(page),
		diagnostics: () => Effect.succeed(DIAGNOSTICS),
		attach: () => Effect.die("unused"),
		navigate: () => Effect.die("unused"),
		setViewport: () => Effect.die("unused"),
		setAppearance: () => Effect.die("unused"),
		list: Stream.suspend(() => Stream.make([...entries])),
	};
	const services: ConduitToolServices = {
		browserTools: makeBrowserToolCalls({ tabs, enabled: Effect.succeed(true) }),
	};
	const ask = (toolName: string, args: unknown, using = services) =>
		Effect.runPromise(
			answerConduitTool(using, SESSION, { toolName, arguments: args }),
		);
	return { ask, opened, closed };
};

const textOf = (reply: PageToolReply) => {
	if (!reply.ok) throw new Error(reply.error);
	const [first] = reply.content;
	if (first?.type !== "text") throw new Error("The reply has no text first.");
	return first.text;
};

const json = (reply: PageToolReply): Record<string, unknown> =>
	JSON.parse(textOf(reply));

describe("browser tool calls", () => {
	it("lists only the session's tabs", async () => {
		const { ask } = harness();
		const listed = json(await ask("browser_list", undefined));
		expect(listed["tabs"]).toMatchObject([
			{ tabId: "tab-mine" },
			{ tabId: "tab-yours" },
		]);
		expect(json(await ask("browser_status", {}))).toEqual(listed);
	});

	it("names the tab and Page Visit, which the refs read", async () => {
		const { ask } = harness();
		const reply = await ask("browser_status", { tabId: "tab-mine" });
		expect(json(reply)).toMatchObject({ tabId: "tab-mine", driver: "agent" });
		expect(conduitToolRefs("browser_status", textOf(reply))).toEqual({
			refs: { _tag: "browserTab", tabId: "tab-mine", visitId: "visit-mine" },
		});
	});

	it("answers a missing or another session's tab id with this session's tabs", async () => {
		const { ask } = harness();
		const missing = await ask("browser_snapshot", {});
		expect(missing).toMatchObject({ ok: false });
		expect(missing.ok || missing.error).toMatch(
			/^browser_snapshot needs a tabId\. This session's tabs: .*tab-mine.*tab-yours/,
		);
		const theirs = await ask("browser_close", { tabId: "tab-theirs" });
		expect(theirs.ok || theirs.error).toMatch(
			/^Browser tab tab-theirs is gone; open it again\. This session's tabs: /,
		);
	});

	it("opens a web URL or a port as the agent, and nothing else", async () => {
		const { ask, opened } = harness();
		expect(
			json(await ask("browser_open", { url: "https://example.com" })),
		).toMatchObject({
			tabId: "tab-new",
			visitId: "visit-new",
			driver: "agent",
		});
		await ask("browser_open", { port: 5173 });
		expect(opened).toEqual([
			{ _tag: "url", url: "https://example.com" },
			{ _tag: "server", port: 5173 },
		]);
		for (const args of [{}, { url: "https://example.com", port: 1 }])
			expect(await ask("browser_open", args)).toEqual({
				ok: false,
				error: "browser_open takes a url or a port, not both.",
			});
		expect(await ask("browser_open", { url: "file:///etc/passwd" })).toEqual({
			ok: false,
			error:
				"browser_open opens http and https URLs only, not file:///etc/passwd.",
		});
		expect(await ask("browser_open", { port: "80" })).toMatchObject({
			ok: false,
		});
	});

	it("snapshots with diagnostics, a cap and an optional screenshot", async () => {
		const { ask } = harness();
		const plain = await ask("browser_snapshot", { tabId: "tab-mine" });
		expect(json(plain)).toMatchObject({
			tabId: "tab-mine",
			snapshot: '- heading "Hi" [level=1]',
			...DIAGNOSTICS,
		});
		expect(plain.ok && plain.content).toHaveLength(1);
		const shot = await ask("browser_snapshot", {
			tabId: "tab-mine",
			screenshot: true,
		});
		expect(shot.ok && shot.content[1]).toEqual({
			type: "image",
			mimeType: "image/png",
			data: Buffer.from("png").toString("base64"),
		});

		const long = harness("x".repeat(BROWSER_SNAPSHOT_MAX_CHARS + 1));
		const capped = json(
			await long.ask("browser_snapshot", { tabId: "tab-mine" }),
		);
		expect(capped["snapshot"]).toHaveLength(BROWSER_SNAPSHOT_MAX_CHARS);
		expect(capped["truncated"]).toBe(
			`The snapshot stops at ${BROWSER_SNAPSHOT_MAX_CHARS} of ${BROWSER_SNAPSHOT_MAX_CHARS + 1} characters.`,
		);

		const broken = harness(new Error("Target closed"));
		expect(await broken.ask("browser_snapshot", { tabId: "tab-mine" })).toEqual(
			{
				ok: false,
				error: "Conduit could not read the page: Target closed",
			},
		);
	});

	it("closes as the agent and relays a refusal", async () => {
		const { ask, closed } = harness();
		expect(json(await ask("browser_close", { tabId: "tab-mine" }))).toEqual({
			tabId: "tab-mine",
			visitId: "visit-mine",
			closed: true,
		});
		expect(await ask("browser_close", { tabId: "tab-yours" })).toEqual({
			ok: false,
			error: new BrowserTabUserDriving({ tabId: "tab-yours" }).message,
		});
		expect(closed).toEqual([
			["tab-mine", "agent"],
			["tab-yours", "agent"],
		]);
	});

	it("names the arguments a malformed call should have had", async () => {
		const { ask } = harness();
		expect(await ask("browser_close", { tabId: 7 })).toEqual({
			ok: false,
			error: "browser_close takes a string tabId.",
		});
		expect(
			await ask("browser_snapshot", { tabId: "tab-mine", screenshot: "yes" }),
		).toEqual({
			ok: false,
			error:
				"browser_snapshot takes a string tabId and an optional boolean screenshot.",
		});
	});

	it("refuses every call while the switch is off or Browser Tabs is missing", async () => {
		const { ask, opened } = harness();
		const off = await ask("browser_open", { url: "https://example.com" }, {});
		expect(off).toMatchObject({
			ok: false,
			error: expect.stringMatching(/^Browser tools are turned off/),
		});
		const disabled: ConduitToolServices = {
			browserTools: {
				enabled: Effect.succeed(false),
				call: () => Effect.die("ran while off"),
			},
		};
		expect(await ask("browser_list", undefined, disabled)).toEqual(off);
		expect(opened).toEqual([]);
	});
});
