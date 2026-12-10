// The daemon's answer to the Browser Tools runners forward for their sessions.
// Every call reads Daemon Settings again, and an agent reaches only its own
// session's tabs, each named by id. A tab-level result is JSON text naming the
// tab and its Page Visit, which the completed event's refs are parsed from.

import { Duration, Effect, Option, Schema, Stream } from "effect";
import type { Page } from "playwright-core";
import type { BrowserTabEntry, BrowserToolName } from "../contracts/browser.js";
import type { PageToolContent, PageToolReply } from "../contracts/page.js";
import {
	BROWSER_ACTION_TIMEOUT_MS,
	BROWSER_SNAPSHOT_MAX_CHARS,
} from "../contracts/page-constants.js";
import {
	BrowserTabGone,
	type BrowserTabs,
} from "../domain/daemon/Services/browser-tabs.js";

/** The Browser Tools this handler answers; the rest join with their tickets. */
export type BrowserToolCallName = Extract<
	BrowserToolName,
	| "browser_open"
	| "browser_status"
	| "browser_list"
	| "browser_snapshot"
	| "browser_close"
>;

export interface BrowserToolCalls {
	/** Daemon Settings has Browser tools on: a runner starting now declares them. */
	readonly enabled: Effect.Effect<boolean>;
	/** Never fails: a problem is a reply the agent can act on. */
	readonly call: (
		sessionId: string,
		call: {
			readonly toolName: BrowserToolCallName;
			readonly arguments: unknown;
		},
	) => Effect.Effect<PageToolReply>;
}

const TabArgs = Schema.Struct({ tabId: Schema.optionalKey(Schema.String) });
const SnapshotArgs = Schema.Struct({
	tabId: Schema.optionalKey(Schema.String),
	screenshot: Schema.optionalKey(Schema.Boolean),
});
const OpenArgs = Schema.Struct({
	url: Schema.optionalKey(Schema.NonEmptyString),
	port: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
	),
});

const decodeTabArgs = Schema.decodeUnknownEffect(TabArgs);
const decodeSnapshotArgs = Schema.decodeUnknownEffect(SnapshotArgs);
const decodeOpenArgs = Schema.decodeUnknownEffect(OpenArgs);

const ARGUMENTS: Record<BrowserToolCallName, string> = {
	browser_open: "browser_open takes a url or a port, not both.",
	browser_status: "browser_status takes an optional string tabId.",
	browser_list: "browser_list takes no arguments.",
	browser_snapshot:
		"browser_snapshot takes a string tabId and an optional boolean screenshot.",
	browser_close: "browser_close takes a string tabId.",
};

const text = (
	result: object,
	...more: readonly PageToolContent[]
): PageToolReply => ({
	ok: true,
	content: [{ type: "text", text: JSON.stringify(result) }, ...more],
});

const summary = (entry: BrowserTabEntry) => ({
	tabId: entry.tabId,
	url: entry.url,
	title: entry.title,
	driver: entry.driver,
});

const status = (entry: BrowserTabEntry) => ({
	tabId: entry.tabId,
	visitId: entry.visitId,
	url: entry.url,
	title: entry.title,
	loading: entry.loading,
	crashed: entry.crashed,
	driver: entry.driver,
	viewport: entry.viewport,
});

const listing = (entries: readonly BrowserTabEntry[]) =>
	entries.length === 0
		? "This session has no tabs; browser_open opens one."
		: `This session's tabs: ${JSON.stringify(entries.map(summary))}`;

/** http and https only: a tab never reads local files or browser internals. */
const webUrl = (url: string) =>
	URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol);

type Tabs = BrowserTabs["Service"];

const sessionTabs = (tabs: Tabs, sessionId: string) =>
	Stream.runHead(tabs.list).pipe(
		Effect.map((list) =>
			Option.getOrElse(list, () => []).filter(
				(entry) => entry.sessionId === sessionId,
			),
		),
	);

const listTabs = (tabs: Tabs, sessionId: string) =>
	Effect.map(sessionTabs(tabs, sessionId), (entries) =>
		text({ tabs: entries.map(status) }),
	);

/** The session's tab by id; a missing or unknown id gets the session's tabs back. */
const tabOf = (
	tabs: Tabs,
	sessionId: string,
	tool: BrowserToolCallName,
	tabId: string | undefined,
) =>
	Effect.flatMap(sessionTabs(tabs, sessionId), (entries) => {
		const entry = entries.find((tab) => tab.tabId === tabId);
		if (entry !== undefined)
			return Effect.as(Effect.ignore(tabs.markUsed(entry.tabId)), entry);
		return Effect.fail(
			tabId === undefined
				? `${tool} needs a tabId. ${listing(entries)}`
				: `${new BrowserTabGone({ tabId }).message} ${listing(entries)}`,
		);
	});

/** The tab once its open settles, or as it is when the wait runs out. */
const settled = (tabs: Tabs, entry: BrowserTabEntry) =>
	tabs.list.pipe(
		Stream.map((list) => list.find((tab) => tab.tabId === entry.tabId)),
		Stream.filter((tab) => tab === undefined || !tab.loading),
		Stream.runHead,
		Effect.timeoutOption(Duration.millis(BROWSER_ACTION_TIMEOUT_MS)),
		Effect.map((tab) => Option.getOrUndefined(Option.flatten(tab)) ?? entry),
	);

const open = (tabs: Tabs, sessionId: string, args: typeof OpenArgs.Type) =>
	Effect.gen(function* () {
		if ((args.url === undefined) === (args.port === undefined))
			return yield* Effect.fail(ARGUMENTS.browser_open);
		if (args.url !== undefined && !webUrl(args.url))
			return yield* Effect.fail(
				`browser_open opens http and https URLs only, not ${args.url}.`,
			);
		const opened = yield* tabs
			.open({
				sessionId,
				target:
					args.url !== undefined
						? { _tag: "url", url: args.url }
						: { _tag: "server", port: args.port ?? 0 },
				by: "agent",
			})
			.pipe(Effect.mapError((error) => error.message));
		return text(status(yield* settled(tabs, opened)));
	});

const read = <A>(what: string, run: () => Promise<A>) =>
	Effect.tryPromise({
		try: run,
		catch: (cause) =>
			`Conduit could not ${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
	});

const screenshotOf = (
	page: Page,
	wanted: boolean | undefined,
): Effect.Effect<PageToolContent[], string> =>
	wanted === true
		? Effect.map(
				read("take a screenshot", () =>
					page.screenshot({ type: "png", timeout: BROWSER_ACTION_TIMEOUT_MS }),
				),
				(png) => [
					{
						type: "image",
						mimeType: "image/png",
						data: png.toString("base64"),
					},
				],
			)
		: Effect.succeed([]);

const snapshotOf = (tree: string) =>
	tree.length > BROWSER_SNAPSHOT_MAX_CHARS
		? {
				snapshot: tree.slice(0, BROWSER_SNAPSHOT_MAX_CHARS),
				truncated: `The snapshot stops at ${BROWSER_SNAPSHOT_MAX_CHARS} of ${tree.length} characters.`,
			}
		: { snapshot: tree };

const snapshot = (
	tabs: Tabs,
	sessionId: string,
	args: typeof SnapshotArgs.Type,
) =>
	Effect.gen(function* () {
		const entry = yield* settled(
			tabs,
			yield* tabOf(tabs, sessionId, "browser_snapshot", args.tabId),
		);
		const page = yield* tabs
			.page(entry.tabId)
			.pipe(Effect.mapError((error) => error.message));
		const tree = yield* read("read the page", () =>
			page.ariaSnapshot({ mode: "ai", timeout: BROWSER_ACTION_TIMEOUT_MS }),
		);
		const screenshot = yield* screenshotOf(page, args.screenshot);
		const diagnostics = yield* tabs
			.diagnostics(entry.tabId)
			.pipe(Effect.mapError((error) => error.message));
		return text(
			{ ...status(entry), ...snapshotOf(tree), ...diagnostics },
			...screenshot,
		);
	});

const close = (tabs: Tabs, sessionId: string, tabId: string | undefined) =>
	Effect.gen(function* () {
		const entry = yield* tabOf(tabs, sessionId, "browser_close", tabId);
		yield* tabs
			.close(entry.tabId, "agent")
			.pipe(Effect.mapError((error) => error.message));
		return text({ tabId: entry.tabId, visitId: entry.visitId, closed: true });
	});

const tabStatus = (tabs: Tabs, sessionId: string, tabId: string | undefined) =>
	tabId === undefined
		? listTabs(tabs, sessionId)
		: Effect.map(tabOf(tabs, sessionId, "browser_status", tabId), (entry) =>
				text(status(entry)),
			);

const answer = (
	tabs: Tabs,
	sessionId: string,
	toolName: BrowserToolCallName,
	args: unknown,
): Effect.Effect<PageToolReply, string> => {
	const input = args ?? {};
	const invalid = () => ARGUMENTS[toolName];
	const tabArgs = decodeTabArgs(input).pipe(Effect.mapError(invalid));
	switch (toolName) {
		case "browser_open":
			return Effect.flatMap(
				decodeOpenArgs(input).pipe(Effect.mapError(invalid)),
				(input) => open(tabs, sessionId, input),
			);
		case "browser_list":
			return listTabs(tabs, sessionId);
		case "browser_status":
			return Effect.flatMap(tabArgs, ({ tabId }) =>
				tabStatus(tabs, sessionId, tabId),
			);
		case "browser_snapshot":
			return Effect.flatMap(
				decodeSnapshotArgs(input).pipe(Effect.mapError(invalid)),
				(input) => snapshot(tabs, sessionId, input),
			);
		case "browser_close":
			return Effect.flatMap(tabArgs, ({ tabId }) =>
				close(tabs, sessionId, tabId),
			);
	}
};

export const makeBrowserToolCalls = (deps: {
	readonly tabs: Tabs;
	/** Daemon Settings has Browser tools on. */
	readonly enabled: Effect.Effect<boolean>;
}): BrowserToolCalls => ({
	enabled: deps.enabled,
	call: (sessionId, { toolName, arguments: args }) =>
		answer(deps.tabs, sessionId, toolName, args).pipe(
			Effect.catch((error) =>
				Effect.succeed<PageToolReply>({ ok: false, error }),
			),
		),
});
