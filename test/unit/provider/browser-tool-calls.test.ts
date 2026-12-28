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
// - navigate or wait_for takes none or several of their targets, or navigate a non-web URL
// - act, navigate or evaluate on a tab the user drives runs, or says the tab was not closed
// - an evaluate value over the cap comes back whole
// - typing or pressing where the page has focus moves no agent pointer
// - a Run's stop leaves its call waiting, misses a call that arrives after it, or stops another Run's call
// - a dialog answer is not made as the agent, carries extra keys such as
//   credentials, or a page held by a dialog is read anyway
// - status hides the pending dialog or the appearance
// - resize takes both or neither of a viewport and a size, or maps one wrongly
// - a resize or appearance refusal is swallowed
// - a dialog answer runs without asking in plan mode, or resize or appearance asks

import { Effect, Fiber, Stream } from "effect";
import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import {
	type BrowserDriver,
	type BrowserOpenTarget,
	type BrowserTabEntry,
	BrowserTabId,
	type PageDialog,
	PageVisitId,
} from "../../../src/lib/contracts/browser.js";
import type { PageToolReply } from "../../../src/lib/contracts/page.js";
import {
	BROWSER_EVALUATE_MAX_RESULT_BYTES,
	BROWSER_SNAPSHOT_MAX_CHARS,
} from "../../../src/lib/contracts/page-constants.js";
import {
	BrowserDialogAnswered,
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
	yours: null,
	frameable: false,
});

const CONFIRM: PageDialog = {
	dialogId: "dialog-1",
	kind: "confirm",
	message: "Sure?",
};

const harness = (
	tree: string | Error = '- heading "Hi" [level=1]',
	dialog?: PageDialog,
) => {
	const entries = [
		{ ...entry("mine", SESSION, "agent"), ...(dialog && { dialog }) },
		entry("yours", SESSION, "user"),
		entry("theirs", "session-2", "agent"),
	];
	const opened: BrowserOpenTarget[] = [];
	const closed: [string, BrowserDriver][] = [];
	let waiting = 0;
	let bothWait = () => {};
	const bothWaiting = new Promise<void>((resolve) => {
		bothWait = resolve;
	});
	const set: unknown[][] = [];
	const asked: string[] = [];
	const refusedIfYours = (tabId: string) =>
		entries.find((tab) => tab.tabId === tabId)?.driver === "user"
			? Effect.fail(new BrowserTabUserDriving({ tabId, outcome: "it did not" }))
			: Effect.void;
	const page = {
		ariaSnapshot: () =>
			tree instanceof Error ? Promise.reject(tree) : Promise.resolve(tree),
		screenshot: () => Promise.resolve(Buffer.from("png")),
		// A function runs against the document the test stubs.
		evaluate: (expression: string | (() => unknown)) =>
			Promise.resolve(
				typeof expression === "function"
					? expression()
					: expression === "big"
						? "x".repeat(BROWSER_EVALUATE_MAX_RESULT_BYTES)
						: { answer: 42 },
			),
		keyboard: { type: () => Promise.resolve(), press: () => Promise.resolve() },
		mouse: { move: () => Promise.resolve() },
		locator: () => ({
			count: () => Promise.resolve(1),
			first: () => ({ waitFor: () => Promise.resolve() }),
		}),
		waitForURL: () => Promise.resolve(),
		getByText: () => ({
			first: () => ({
				waitFor: () => {
					waiting += 1;
					if (waiting === 2) bothWait();
					return new Promise(() => {});
				},
			}),
		}),
	} as unknown as Page;
	const visited: unknown[] = [];
	const pointers: unknown[] = [];
	const drives = (tabId: string) =>
		entries.find((tab) => tab.tabId === tabId)?.driver === "agent";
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
					? Effect.fail(
							new BrowserTabUserDriving({
								tabId,
								outcome: "it was not closed",
							}),
						)
					: Effect.void;
			}),
		act: (tabId, run) =>
			drives(tabId)
				? run(page)
				: Effect.fail(
						new BrowserTabUserDriving({
							tabId,
							outcome: "the action did not run",
						}),
					),
		visit: (tabId, navigation) =>
			drives(tabId)
				? Effect.sync(() => {
						visited.push(navigation);
						return {
							...entry("mine", SESSION, "agent"),
							visitId: PageVisitId.make("visit-next"),
						};
					})
				: Effect.fail(
						new BrowserTabUserDriving({
							tabId,
							outcome: "the action did not run",
						}),
					),
		pointAt: (_tabId, point) => Effect.sync(() => void pointers.push(point)),
		setDriver: () => Effect.die("unused"),
		markUsed: () => Effect.void,
		page: () => Effect.succeed(page),
		diagnostics: () => Effect.succeed(DIAGNOSTICS),
		attach: () => Effect.die("unused"),
		navigate: () => Effect.die("unused"),
		setViewport: (tabId, viewport, by) =>
			Effect.suspend(() => {
				set.push(["viewport", tabId, viewport, by]);
				return refusedIfYours(tabId);
			}),
		setAppearance: (tabId, appearance, by) =>
			Effect.suspend(() => {
				set.push(["appearance", tabId, appearance, by]);
				return refusedIfYours(tabId);
			}),
		answerDialog: (tabId, answer, by) =>
			Effect.suspend(() => {
				set.push(["dialog", tabId, answer, by]);
				const shown = entries.find((tab) => tab.tabId === tabId)?.dialog;
				return shown
					? Effect.succeed(shown)
					: Effect.fail(new BrowserDialogAnswered({ tabId }));
			}),
		list: Stream.suspend(() => Stream.make([...entries])),
	};
	const browserTools = makeBrowserToolCalls({
		tabs,
		enabled: Effect.succeed(true),
	});
	const services: ConduitToolServices = {
		browserTools,
		approvals: {
			mode: () => Effect.succeed("full"),
			ask: () => Effect.die("a full session never asks"),
		},
	};
	// A plan session, which asks before an answer that changes the page.
	const planned: ConduitToolServices = {
		browserTools,
		approvals: {
			mode: () => Effect.succeed("plan"),
			ask: (_sessionId, tool) =>
				Effect.sync(() => {
					asked.push(tool.name);
					return "allowed";
				}),
		},
	};
	const ask = (
		toolName: string,
		args: unknown,
		using = services,
		runId?: string,
	) =>
		Effect.runPromise(
			answerConduitTool(using, SESSION, { toolName, arguments: args, runId }),
		);
	return {
		ask,
		opened,
		closed,
		visited,
		pointers,
		browserTools,
		bothWaiting,
		set,
		asked,
		askPlanned: (toolName: string, args: unknown) =>
			ask(toolName, args, planned),
	};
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
			error:
				"The user is driving this tab, so it was not closed. browser_status says who drives.",
		});
		expect(closed).toEqual([
			["tab-mine", "agent"],
			["tab-yours", "agent"],
		]);
	});

	it("answers a pending dialog as the agent, never with credentials", async () => {
		const { askPlanned: ask, set, asked } = harness(undefined, CONFIRM);
		expect(
			json(await ask("browser_status", { tabId: "tab-mine" })),
		).toMatchObject({ appearance: "page", dialog: CONFIRM });
		expect(await ask("browser_snapshot", { tabId: "tab-mine" })).toEqual({
			ok: false,
			error:
				"The page has a pending confirm dialog: answer it with browser_dialog first.",
		});
		expect(
			await ask("browser_dialog", {
				tabId: "tab-mine",
				accept: true,
				username: "ada",
				password: "secret",
			}),
		).toEqual({
			ok: false,
			error:
				"browser_dialog takes a string tabId, a boolean accept and, for a prompt, a string promptText. It never sends credentials: an HTTP sign-in can only be dismissed.",
		});
		expect(set).toEqual([]);
		const answer = { tabId: "tab-mine", accept: true, promptText: "Ada" };
		expect(json(await ask("browser_dialog", answer))).toEqual({
			tabId: "tab-mine",
			visitId: "visit-mine",
			answered: { kind: "confirm", message: "Sure?", accepted: true },
		});
		expect(set).toEqual([["dialog", "tab-mine", answer, "agent"]]);
		// Plan mode asks before each answer, even a malformed one.
		expect(asked).toEqual(["browser_dialog", "browser_dialog"]);

		expect(
			await harness().ask("browser_dialog", {
				tabId: "tab-mine",
				accept: false,
			}),
		).toEqual({
			ok: false,
			error: new BrowserDialogAnswered({ tabId: "tab-mine" }).message,
		});
	});

	it("resizes and sets the appearance as the agent, without asking", async () => {
		const { askPlanned: ask, set, asked } = harness();
		const resized = await ask("browser_resize", {
			tabId: "tab-mine",
			viewport: "phone",
		});
		expect(json(resized)).toEqual({
			tabId: "tab-mine",
			visitId: "visit-mine",
			viewport: { _tag: "preset", preset: "phone" },
		});
		await ask("browser_resize", { tabId: "tab-mine", viewport: "fill" });
		await ask("browser_resize", { tabId: "tab-mine", width: 300, height: 600 });
		expect(
			json(
				await ask("browser_set_appearance", {
					tabId: "tab-mine",
					appearance: "dark",
				}),
			),
		).toEqual({ tabId: "tab-mine", visitId: "visit-mine", appearance: "dark" });
		expect(set).toEqual([
			["viewport", "tab-mine", { _tag: "preset", preset: "phone" }, "agent"],
			["viewport", "tab-mine", { _tag: "fill" }, "agent"],
			[
				"viewport",
				"tab-mine",
				{ _tag: "size", width: 300, height: 600 },
				"agent",
			],
			["appearance", "tab-mine", "dark", "agent"],
		]);
		for (const args of [
			{ tabId: "tab-mine" },
			{ tabId: "tab-mine", width: 300 },
			{ tabId: "tab-mine", viewport: "phone", width: 300, height: 600 },
			{ tabId: "tab-mine", width: 100, height: 600 },
		])
			expect(await ask("browser_resize", args)).toMatchObject({
				ok: false,
				error: expect.stringMatching(
					/^browser_resize takes a string tabId and either a viewport/,
				),
			});
		expect(
			await ask("browser_set_appearance", {
				tabId: "tab-mine",
				appearance: "sepia",
			}),
		).toEqual({
			ok: false,
			error:
				"browser_set_appearance takes a string tabId and an appearance: page, follow, light or dark.",
		});
		expect(
			await ask("browser_resize", { tabId: "tab-yours", viewport: "fill" }),
		).toEqual({
			ok: false,
			error:
				"The user is driving this tab, so it did not. browser_status says who drives.",
		});
		expect(asked).toEqual([]);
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
				cancel: () => Effect.void,
			},
		};
		expect(await ask("browser_list", undefined, disabled)).toEqual(off);
		expect(opened).toEqual([]);
	});

	it("navigates to one web target and starts a Page Visit", async () => {
		const { ask, visited } = harness();
		const reply = await ask("browser_navigate", {
			tabId: "tab-mine",
			port: 5173,
		});
		expect(conduitToolRefs("browser_navigate", textOf(reply))).toEqual({
			refs: { _tag: "browserTab", tabId: "tab-mine", visitId: "visit-next" },
		});
		await ask("browser_navigate", { tabId: "tab-mine", history: "back" });
		expect(visited).toEqual([{ _tag: "server", port: 5173 }, { _tag: "back" }]);
		const usage = {
			ok: false,
			error:
				"browser_navigate takes a string tabId and one of a url, a port, or a history of back, forward or reload.",
		};
		expect(await ask("browser_navigate", { tabId: "tab-mine" })).toEqual(usage);
		expect(
			await ask("browser_navigate", {
				tabId: "tab-mine",
				port: 1,
				history: "reload",
			}),
		).toEqual(usage);
		expect(
			await ask("browser_navigate", { tabId: "tab-mine", url: "chrome://gpu" }),
		).toEqual({
			ok: false,
			error:
				"browser_navigate opens http and https URLs only, not chrome://gpu.",
		});
		expect(
			await ask("browser_wait_for", { tabId: "tab-mine", text: "a", url: "b" }),
		).toMatchObject({
			ok: false,
			error: expect.stringMatching(/^browser_wait_for takes/),
		});
	});

	it("refuses an agent action on a tab the user drives, naming the tool", async () => {
		const { ask } = harness();
		for (const [toolName, args] of [
			["browser_act", { action: "click", x: 1, y: 2 }],
			["browser_navigate", { history: "reload" }],
			["browser_evaluate", { expression: "1" }],
		] as const)
			expect(await ask(toolName, { tabId: "tab-yours", ...args })).toEqual({
				ok: false,
				error: `The user is driving this tab, so ${toolName} did not run. browser_status says who drives.`,
			});
	});

	it("points at the focused element when typing or pressing without a target", async () => {
		const { ask, pointers } = harness();
		const body = {};
		const field = {
			getBoundingClientRect: () => ({ x: 1, y: 2, width: 4, height: 4 }),
		};
		const focus = (activeElement: object) =>
			vi.stubGlobal("document", { body, activeElement });
		try {
			focus(field);
			for (const args of [
				{ action: "type", text: "Ada" },
				{ action: "press", key: "Enter" },
			])
				expect(
					await ask("browser_act", { tabId: "tab-mine", ...args }),
				).toMatchObject({ ok: true });
			// Nothing focused: the keys go to the page and the pointer stays put.
			focus(body);
			expect(
				await ask("browser_act", {
					tabId: "tab-mine",
					action: "press",
					key: "Tab",
				}),
			).toMatchObject({ ok: true });
		} finally {
			vi.unstubAllGlobals();
		}
		expect(pointers).toEqual([
			{ x: 3, y: 4 },
			{ x: 3, y: 4 },
		]);
	});

	it("waits for a selector, a ref or a URL", async () => {
		const { ask } = harness();
		for (const target of [
			{ selector: "output" },
			{ ref: "e1" },
			{ url: "**/signed" },
		])
			expect(
				json(await ask("browser_wait_for", { tabId: "tab-mine", ...target })),
			).toMatchObject({ tabId: "tab-mine" });
	});

	it("returns an evaluate value as JSON up to the cap", async () => {
		const { ask } = harness();
		expect(
			json(
				await ask("browser_evaluate", { tabId: "tab-mine", expression: "x" }),
			),
		).toMatchObject({ tabId: "tab-mine", value: { answer: 42 } });
		expect(
			await ask("browser_evaluate", { tabId: "tab-mine", expression: "big" }),
		).toEqual({
			ok: false,
			error: `The value is ${BROWSER_EVALUATE_MAX_RESULT_BYTES + 2} bytes as JSON, over the 64 KiB limit; return less, such as a slice or a count.`,
		});
	});

	it("answers a stopped Run's calls at once, and its late calls too", async () => {
		const { ask, browserTools, bothWaiting } = harness();
		const waitIn = (runId: string) =>
			Effect.runFork(
				Effect.promise(() =>
					ask(
						"browser_wait_for",
						{ tabId: "tab-mine", text: "Never" },
						undefined,
						runId,
					),
				),
			);
		const waiting = waitIn("run-1");
		const other = waitIn("run-2");
		await bothWaiting;
		await Effect.runPromise(browserTools.cancel(SESSION, ["run-1"]));
		const stopped = {
			ok: false,
			error:
				"The Run was stopped before browser_wait_for finished; the tab is still open.",
		};
		expect(await Effect.runPromise(Fiber.join(waiting))).toEqual(stopped);
		expect(
			await ask(
				"browser_wait_for",
				{ tabId: "tab-mine", text: "x" },
				undefined,
				"run-1",
			),
		).toEqual(stopped);
		expect(other.pollUnsafe()).toBeUndefined();
		await Effect.runPromise(browserTools.cancel(SESSION));
		expect(await Effect.runPromise(Fiber.join(other))).toEqual(stopped);
	});
});
