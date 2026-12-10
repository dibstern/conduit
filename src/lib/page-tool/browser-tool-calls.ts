// The daemon's answer to the Browser Tools runners forward for their sessions.
// Every call reads Daemon Settings again, and an agent reaches only its own
// session's tabs, each named by id. A tab-level result is JSON text naming the
// tab and its Page Visit, which the completed event's refs are parsed from.
// A Run's stop answers its calls in flight at once and leaves their tabs open.

import { Deferred, Duration, Effect, Option, Schema, Stream } from "effect";
import type { Locator, Page } from "playwright-core";
import {
	type BrowserNavigation,
	BrowserTabAppearance,
	type BrowserTabEntry,
	type BrowserToolName,
	BrowserViewport,
} from "../contracts/browser.js";
import type { PageToolContent, PageToolReply } from "../contracts/page.js";
import {
	BROWSER_ACTION_TIMEOUT_MS,
	BROWSER_EVALUATE_MAX_RESULT_BYTES,
	BROWSER_SNAPSHOT_MAX_CHARS,
	BROWSER_VIEWPORT_MAX_PX,
	BROWSER_VIEWPORT_MIN_PX,
	BROWSER_WAIT_MAX_MS,
} from "../contracts/page-constants.js";
import {
	type BrowserTabCrashed,
	BrowserTabDialogPending,
	BrowserTabGone,
	type BrowserTabNavigationFailed,
	type BrowserTabs,
	type BrowserTabUserDriving,
} from "../domain/daemon/Services/browser-tabs.js";

/** The Browser Tools this handler answers; the rest join with their tickets. */
export type BrowserToolCallName = Extract<
	BrowserToolName,
	| "browser_open"
	| "browser_status"
	| "browser_list"
	| "browser_snapshot"
	| "browser_close"
	| "browser_navigate"
	| "browser_act"
	| "browser_evaluate"
	| "browser_wait_for"
	| "browser_dialog"
	| "browser_resize"
	| "browser_set_appearance"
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
			/** The Run whose stop cancels the call; a wake turn has none. */
			readonly runId?: string | undefined;
		},
	) => Effect.Effect<PageToolReply>;
	/**
	 * Answers a session's calls in flight, those of the named Runs or every one,
	 * as stopped, and returns once they have: their answers go out before a stop.
	 */
	readonly cancel: (
		sessionId: string,
		runIds?: readonly string[],
	) => Effect.Effect<void>;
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

const Port = Schema.Int.check(
	Schema.isBetween({ minimum: 1, maximum: 65_535 }),
);
const NavigateArgs = Schema.Struct({
	tabId: Schema.optionalKey(Schema.String),
	url: Schema.optionalKey(Schema.NonEmptyString),
	port: Schema.optionalKey(Port),
	history: Schema.optionalKey(Schema.Literals(["back", "forward", "reload"])),
});
const ActArgs = Schema.Struct({
	tabId: Schema.optionalKey(Schema.String),
	action: Schema.Literals([
		"click",
		"type",
		"press",
		"hover",
		"select",
		"drag",
		"scroll",
	]),
	ref: Schema.optionalKey(Schema.String),
	x: Schema.optionalKey(Schema.Finite),
	y: Schema.optionalKey(Schema.Finite),
	text: Schema.optionalKey(Schema.String),
	key: Schema.optionalKey(Schema.NonEmptyString),
	values: Schema.optionalKey(Schema.Array(Schema.String)),
	toRef: Schema.optionalKey(Schema.String),
	toX: Schema.optionalKey(Schema.Finite),
	toY: Schema.optionalKey(Schema.Finite),
	deltaX: Schema.optionalKey(Schema.Finite),
	deltaY: Schema.optionalKey(Schema.Finite),
});
const EvaluateArgs = Schema.Struct({
	tabId: Schema.optionalKey(Schema.String),
	expression: Schema.NonEmptyString,
});
const WaitArgs = Schema.Struct({
	tabId: Schema.optionalKey(Schema.String),
	text: Schema.optionalKey(Schema.NonEmptyString),
	ref: Schema.optionalKey(Schema.String),
	selector: Schema.optionalKey(Schema.NonEmptyString),
	url: Schema.optionalKey(Schema.NonEmptyString),
	timeoutMs: Schema.optionalKey(
		Schema.Int.check(
			Schema.isBetween({ minimum: 0, maximum: BROWSER_WAIT_MAX_MS }),
		),
	),
});
const DialogArgs = Schema.Struct({
	tabId: Schema.optionalKey(Schema.String),
	accept: Schema.Boolean,
	promptText: Schema.optionalKey(Schema.String),
});
const ResizeArgs = Schema.Struct({
	tabId: Schema.optionalKey(Schema.String),
	viewport: Schema.optionalKey(
		Schema.Literals(["fill", "phone", "tablet", "desktop"]),
	),
	width: Schema.optionalKey(Schema.Int),
	height: Schema.optionalKey(Schema.Int),
});
const AppearanceArgs = Schema.Struct({
	tabId: Schema.optionalKey(Schema.String),
	appearance: BrowserTabAppearance,
});

const decodeTabArgs = Schema.decodeUnknownEffect(TabArgs);
const decodeDialogArgs = Schema.decodeUnknownEffect(DialogArgs);
const decodeResizeArgs = Schema.decodeUnknownEffect(ResizeArgs);
const decodeAppearanceArgs = Schema.decodeUnknownEffect(AppearanceArgs);
const decodeViewport = Schema.decodeUnknownEffect(BrowserViewport);
const decodeSnapshotArgs = Schema.decodeUnknownEffect(SnapshotArgs);
const decodeOpenArgs = Schema.decodeUnknownEffect(OpenArgs);
const decodeNavigateArgs = Schema.decodeUnknownEffect(NavigateArgs);
const decodeActArgs = Schema.decodeUnknownEffect(ActArgs);
const decodeEvaluateArgs = Schema.decodeUnknownEffect(EvaluateArgs);
const decodeWaitArgs = Schema.decodeUnknownEffect(WaitArgs);

const ARGUMENTS: Record<BrowserToolCallName, string> = {
	browser_open: "browser_open takes a url or a port, not both.",
	browser_status: "browser_status takes an optional string tabId.",
	browser_list: "browser_list takes no arguments.",
	browser_snapshot:
		"browser_snapshot takes a string tabId and an optional boolean screenshot.",
	browser_close: "browser_close takes a string tabId.",
	browser_navigate:
		"browser_navigate takes a string tabId and one of a url, a port, or a history of back, forward or reload.",
	browser_act:
		"browser_act takes a string tabId, an action of click, type, press, hover, select, drag or scroll, and a ref or x and y.",
	browser_evaluate:
		"browser_evaluate takes a string tabId and a non-empty string expression.",
	browser_wait_for: `browser_wait_for takes a string tabId, one of text, ref, selector or url, and an optional timeoutMs up to ${BROWSER_WAIT_MAX_MS}.`,
	browser_dialog:
		"browser_dialog takes a string tabId, a boolean accept and, for a prompt, a string promptText. It never sends credentials: an HTTP sign-in can only be dismissed.",
	browser_resize: `browser_resize takes a string tabId and either a viewport (fill, phone, tablet or desktop) or a whole-number width and height between ${BROWSER_VIEWPORT_MIN_PX} and ${BROWSER_VIEWPORT_MAX_PX}.`,
	browser_set_appearance:
		"browser_set_appearance takes a string tabId and an appearance: page, follow, light or dark.",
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
	appearance: entry.appearance,
	dialog: entry.dialog ?? null,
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

/** The page cannot be read or waited on while a dialog holds it. */
const unheld = (entry: BrowserTabEntry) =>
	entry.dialog === undefined
		? Effect.void
		: Effect.fail(
				new BrowserTabDialogPending({
					tabId: entry.tabId,
					kind: entry.dialog.kind,
				}).message,
			);

/** The tab once its open settles or a dialog holds it, or as it is when the wait runs out. */
const settled = (tabs: Tabs, entry: BrowserTabEntry) =>
	tabs.list.pipe(
		Stream.map((list) => list.find((tab) => tab.tabId === entry.tabId)),
		Stream.filter(
			(tab) => tab === undefined || !tab.loading || tab.dialog !== undefined,
		),
		Stream.runHead,
		Effect.timeoutOption(Duration.millis(BROWSER_ACTION_TIMEOUT_MS)),
		Effect.map((tab) => Option.getOrUndefined(Option.flatten(tab)) ?? entry),
	);

const onlyWebUrl = (tool: BrowserToolCallName, url: string | undefined) =>
	url === undefined || webUrl(url)
		? Effect.void
		: Effect.fail(`${tool} opens http and https URLs only, not ${url}.`);

/** Exactly one of the arguments named, or the tool's usage. */
const oneOf = (tool: BrowserToolCallName, given: readonly unknown[]) =>
	given.filter((value) => value !== undefined).length === 1
		? Effect.void
		: Effect.fail(ARGUMENTS[tool]);

const open = (tabs: Tabs, sessionId: string, args: typeof OpenArgs.Type) =>
	Effect.gen(function* () {
		yield* oneOf("browser_open", [args.url, args.port]);
		yield* onlyWebUrl("browser_open", args.url);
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
		yield* unheld(entry);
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

type TabError =
	| BrowserTabGone
	| BrowserTabCrashed
	| BrowserTabUserDriving
	| BrowserTabDialogPending
	| BrowserTabNavigationFailed;

/** An agent action's errors, told as the tool that was refused. */
const refusal =
	(tool: BrowserToolCallName) =>
	(error: string | TabError): string =>
		typeof error === "string"
			? error
			: error._tag === "BrowserTabUserDriving"
				? `The user is driving this tab, so ${tool} did not run. browser_status says who drives.`
				: error.message;

/** The tab as it is now, for an action's result. */
const current = (tabs: Tabs, entry: BrowserTabEntry) =>
	Effect.map(
		sessionTabs(tabs, entry.sessionId),
		(entries) => entries.find((tab) => tab.tabId === entry.tabId) ?? entry,
	);

const navigationOf = (args: typeof NavigateArgs.Type): BrowserNavigation =>
	args.url !== undefined
		? { _tag: "url", url: args.url }
		: args.port !== undefined
			? { _tag: "server", port: args.port }
			: { _tag: args.history ?? "reload" };

const navigate = (
	tabs: Tabs,
	sessionId: string,
	args: typeof NavigateArgs.Type,
) =>
	Effect.gen(function* () {
		yield* oneOf("browser_navigate", [args.url, args.port, args.history]);
		yield* onlyWebUrl("browser_navigate", args.url);
		const entry = yield* tabOf(tabs, sessionId, "browser_navigate", args.tabId);
		const visited = yield* tabs
			.visit(entry.tabId, navigationOf(args))
			.pipe(Effect.mapError(refusal("browser_navigate")));
		return text(status(visited));
	});

const STALE_REF = "stale ref, snapshot again";

// A ref from an older snapshot, or another document, matches nothing, and a
// locator on it would wait out its timeout.
const refLocator = (page: Page, ref: string) =>
	Effect.gen(function* () {
		const locator = page.locator(`aria-ref=${ref}`);
		const found = yield* read("find the element", () => locator.count());
		return found === 0 ? yield* Effect.fail(`${ref}: ${STALE_REF}.`) : locator;
	});

interface Point {
	readonly x: number;
	readonly y: number;
}

/** Where an action lands: an element in view, or a viewport point. */
interface Target {
	readonly locator?: Locator;
	readonly at: Point | undefined;
}

const elementTarget = (page: Page, ref: string) =>
	Effect.flatMap(refLocator(page, ref), (locator) =>
		read("find the element", async (): Promise<Target> => {
			await locator.scrollIntoViewIfNeeded({
				timeout: BROWSER_ACTION_TIMEOUT_MS,
			});
			const box = await locator.boundingBox({
				timeout: BROWSER_ACTION_TIMEOUT_MS,
			});
			return {
				locator,
				at:
					box === null
						? undefined
						: { x: box.x + box.width / 2, y: box.y + box.height / 2 },
			};
		}),
	);

const targetOf = (
	page: Page,
	ref: string | undefined,
	x: number | undefined,
	y: number | undefined,
): Effect.Effect<Target | undefined, string> =>
	ref !== undefined
		? elementTarget(page, ref)
		: x !== undefined && y !== undefined
			? Effect.succeed({ at: { x, y } })
			: Effect.succeed(undefined);

type ActInput = typeof ActArgs.Type;
type Action = ActInput["action"];

const timeout = { timeout: BROWSER_ACTION_TIMEOUT_MS };

/**
 * Runs the action on the element when there is one, at the point when there
 * is only that, or where the page has focus; it resolves to where the pointer
 * ends.
 */
const land = (
	action: Action,
	target: Target,
	onElement: (locator: Locator) => Promise<unknown>,
	atPoint: (at: Point) => Promise<unknown>,
	onFocus?: () => Promise<Point | undefined>,
) =>
	read(action, async () => {
		if (target.locator !== undefined) await onElement(target.locator);
		else if (target.at !== undefined) await atPoint(target.at);
		else return onFocus?.();
		return target.at;
	});

/**
 * Sends keys where the page has focus, moving the mouse to that element first
 * so the pointer viewers see stays where a later unaimed scroll lands.
 */
const atFocus = async (page: Page, keys: () => Promise<void>) => {
	const at = await page.evaluate(() => {
		const focused = document.activeElement;
		if (focused === null || focused === document.body) return undefined;
		const box = focused.getBoundingClientRect();
		return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	});
	if (at !== undefined) await page.mouse.move(at.x, at.y);
	await keys();
	return at;
};

const unaimed: Target = { at: undefined };

const dragBetween = (page: Page, from: Point, to: Point) =>
	read("drag", async () => {
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, { steps: 10 });
		await page.mouse.up();
		return to;
	});

/** Each action, given where it lands. */
const ACTIONS: Record<
	Action,
	(
		page: Page,
		args: ActInput,
		target: Target | undefined,
	) => Effect.Effect<Point | undefined, string>
> = {
	click: (page, _args, target) =>
		target === undefined
			? Effect.fail("click needs a ref, or x and y.")
			: land(
					"click",
					target,
					(locator) => locator.click(timeout),
					(at) => page.mouse.click(at.x, at.y),
				),
	hover: (page, _args, target) =>
		target === undefined
			? Effect.fail("hover needs a ref, or x and y.")
			: land(
					"hover",
					target,
					(locator) => locator.hover(timeout),
					(at) => page.mouse.move(at.x, at.y),
				),
	type: (page, { text }, target = unaimed) =>
		text === undefined
			? Effect.fail("type needs text.")
			: land(
					"type",
					target,
					(locator) => locator.fill(text, timeout),
					async (at) => {
						await page.mouse.click(at.x, at.y);
						await page.keyboard.type(text);
					},
					() => atFocus(page, () => page.keyboard.type(text)),
				),
	press: (page, { key }, target = unaimed) =>
		key === undefined
			? Effect.fail("press needs a key.")
			: land(
					"press",
					target,
					(locator) => locator.press(key, timeout),
					async (at) => {
						await page.mouse.click(at.x, at.y);
						await page.keyboard.press(key);
					},
					() => atFocus(page, () => page.keyboard.press(key)),
				),
	select: (page, { values }, target) =>
		target?.locator === undefined || values === undefined
			? Effect.fail("select needs a ref and values.")
			: land(
					"select",
					target,
					(locator) => locator.selectOption([...values], timeout),
					(at) => page.mouse.click(at.x, at.y),
				),
	scroll: (page, { deltaX = 0, deltaY = 0 }, target = unaimed) =>
		read("scroll", async () => {
			if (target.at !== undefined)
				await page.mouse.move(target.at.x, target.at.y);
			await page.mouse.wheel(deltaX, deltaY);
			return target.at;
		}),
	drag: (page, { toRef, toX, toY }, target) => {
		const from = target?.at;
		return from === undefined
			? Effect.fail("drag needs a ref on screen, or x and y, to start from.")
			: Effect.flatMap(targetOf(page, toRef, toX, toY), (to) =>
					to?.at === undefined
						? Effect.fail("drag needs a toRef on screen, or toX and toY.")
						: dragBetween(page, from, to.at),
				);
	},
};

/** Bounds an agent action, its wait for the tab included. */
const bounded = <A>(
	tool: BrowserToolCallName,
	work: Effect.Effect<A, string | TabError>,
) =>
	work.pipe(
		Effect.mapError(refusal(tool)),
		Effect.timeoutOrElse({
			duration: Duration.millis(BROWSER_ACTION_TIMEOUT_MS),
			orElse: () =>
				Effect.fail(
					`${tool} gave up after ${BROWSER_ACTION_TIMEOUT_MS / 1000} s.`,
				),
		}),
	);

const act = (tabs: Tabs, sessionId: string, args: ActInput) =>
	Effect.gen(function* () {
		const entry = yield* tabOf(tabs, sessionId, "browser_act", args.tabId);
		const pointer = yield* bounded(
			"browser_act",
			tabs.act(entry.tabId, (page) =>
				Effect.flatMap(targetOf(page, args.ref, args.x, args.y), (target) =>
					ACTIONS[args.action](page, args, target),
				),
			),
		);
		if (pointer !== undefined)
			yield* Effect.ignore(tabs.pointAt(entry.tabId, pointer));
		return text(status(yield* current(tabs, entry)));
	});

const evaluate = (
	tabs: Tabs,
	sessionId: string,
	args: typeof EvaluateArgs.Type,
) =>
	Effect.gen(function* () {
		const entry = yield* tabOf(tabs, sessionId, "browser_evaluate", args.tabId);
		const value = yield* bounded(
			"browser_evaluate",
			tabs.act(entry.tabId, (page) =>
				read("evaluate the expression", () =>
					page.evaluate<unknown>(args.expression),
				),
			),
		);
		const bytes = Buffer.byteLength(JSON.stringify(value) ?? "null");
		if (bytes > BROWSER_EVALUATE_MAX_RESULT_BYTES)
			return yield* Effect.fail(
				`The value is ${bytes} bytes as JSON, over the ${BROWSER_EVALUATE_MAX_RESULT_BYTES / 1024} KiB limit; return less, such as a slice or a count.`,
			);
		return text({ ...status(entry), value: value ?? null });
	});

/** What the wait watches for; a ref from an older snapshot fails at once. */
const waitedFor = (
	page: Page,
	args: typeof WaitArgs.Type,
	wait: { readonly timeout: number },
): Effect.Effect<() => Promise<unknown>, string> => {
	const visible = (locator: Locator) => () =>
		locator.first().waitFor({ state: "visible", ...wait });
	if (args.text !== undefined)
		return Effect.succeed(visible(page.getByText(args.text)));
	if (args.selector !== undefined)
		return Effect.succeed(visible(page.locator(args.selector)));
	if (args.ref !== undefined)
		return Effect.map(refLocator(page, args.ref), visible);
	const url = args.url ?? "";
	return Effect.succeed(() => page.waitForURL(url, wait));
};

const waitFor = (tabs: Tabs, sessionId: string, args: typeof WaitArgs.Type) =>
	Effect.gen(function* () {
		yield* oneOf("browser_wait_for", [
			args.text,
			args.ref,
			args.selector,
			args.url,
		]);
		const entry = yield* tabOf(tabs, sessionId, "browser_wait_for", args.tabId);
		yield* unheld(entry);
		const page = yield* tabs
			.page(entry.tabId)
			.pipe(Effect.mapError((error) => error.message));
		// Playwright waits forever on 0.
		const wait = {
			timeout: Math.max(1, args.timeoutMs ?? BROWSER_ACTION_TIMEOUT_MS),
		};
		const waiting = yield* waitedFor(page, args, wait);
		yield* read("see it in time", waiting);
		return text(status(yield* current(tabs, entry)));
	});

const dialog = (tabs: Tabs, sessionId: string, args: typeof DialogArgs.Type) =>
	Effect.gen(function* () {
		const entry = yield* tabOf(tabs, sessionId, "browser_dialog", args.tabId);
		const shown = yield* tabs
			.answerDialog(entry.tabId, args, "agent")
			.pipe(Effect.mapError((error) => error.message));
		return text({
			tabId: entry.tabId,
			visitId: entry.visitId,
			answered: {
				kind: shown.kind,
				message: shown.message,
				accepted: args.accept,
			},
		});
	});

/** Fill or a preset, or a width and height: exactly one. */
const resize = (tabs: Tabs, sessionId: string, args: typeof ResizeArgs.Type) =>
	Effect.gen(function* () {
		const viewport = yield* decodeViewport(
			args.viewport === undefined
				? { _tag: "size", width: args.width, height: args.height }
				: args.width !== undefined || args.height !== undefined
					? undefined
					: args.viewport === "fill"
						? { _tag: "fill" }
						: { _tag: "preset", preset: args.viewport },
		).pipe(Effect.mapError(() => ARGUMENTS.browser_resize));
		const entry = yield* tabOf(tabs, sessionId, "browser_resize", args.tabId);
		yield* tabs
			.setViewport(entry.tabId, viewport, "agent")
			.pipe(Effect.mapError((error) => error.message));
		return text({ tabId: entry.tabId, visitId: entry.visitId, viewport });
	});

const setAppearance = (
	tabs: Tabs,
	sessionId: string,
	args: typeof AppearanceArgs.Type,
) =>
	Effect.gen(function* () {
		const entry = yield* tabOf(
			tabs,
			sessionId,
			"browser_set_appearance",
			args.tabId,
		);
		yield* tabs
			.setAppearance(entry.tabId, args.appearance, "agent")
			.pipe(Effect.mapError((error) => error.message));
		return text({
			tabId: entry.tabId,
			visitId: entry.visitId,
			appearance: args.appearance,
		});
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
		default:
			return tabSetting(tabs, sessionId, toolName, input, invalid);
	}
};

/** The tools that answer the page's dialog or set the tab's size or appearance as the agent. */
const tabSetting = (
	tabs: Tabs,
	sessionId: string,
	toolName: Exclude<
		BrowserToolCallName,
		| "browser_open"
		| "browser_list"
		| "browser_status"
		| "browser_snapshot"
		| "browser_close"
	>,
	input: unknown,
	invalid: () => string,
): Effect.Effect<PageToolReply, string> => {
	switch (toolName) {
		case "browser_dialog":
			// Extra keys are refused, so credentials never reach a sign-in.
			return Effect.flatMap(
				decodeDialogArgs(input, { onExcessProperty: "error" }).pipe(
					Effect.mapError(invalid),
				),
				(input) => dialog(tabs, sessionId, input),
			);
		case "browser_resize":
			return Effect.flatMap(
				decodeResizeArgs(input).pipe(Effect.mapError(invalid)),
				(input) => resize(tabs, sessionId, input),
			);
		case "browser_set_appearance":
			return Effect.flatMap(
				decodeAppearanceArgs(input).pipe(Effect.mapError(invalid)),
				(input) => setAppearance(tabs, sessionId, input),
			);
		default:
			return agentAction(tabs, sessionId, toolName, input, invalid);
	}
};

/** The tools that change or read the page as the agent. */
const agentAction = (
	tabs: Tabs,
	sessionId: string,
	toolName:
		| "browser_navigate"
		| "browser_act"
		| "browser_evaluate"
		| "browser_wait_for",
	input: unknown,
	invalid: () => string,
): Effect.Effect<PageToolReply, string> => {
	switch (toolName) {
		case "browser_navigate":
			return Effect.flatMap(
				decodeNavigateArgs(input).pipe(Effect.mapError(invalid)),
				(input) => navigate(tabs, sessionId, input),
			);
		case "browser_act":
			return Effect.flatMap(
				decodeActArgs(input).pipe(Effect.mapError(invalid)),
				(input) => act(tabs, sessionId, input),
			);
		case "browser_evaluate":
			return Effect.flatMap(
				decodeEvaluateArgs(input).pipe(Effect.mapError(invalid)),
				(input) => evaluate(tabs, sessionId, input),
			);
		case "browser_wait_for":
			return Effect.flatMap(
				decodeWaitArgs(input).pipe(Effect.mapError(invalid)),
				(input) => waitFor(tabs, sessionId, input),
			);
	}
};

/** A call in flight, which its Run's stop answers. */
interface InFlight {
	readonly sessionId: string;
	readonly runId: string | undefined;
	readonly stop: Deferred.Deferred<void>;
	readonly settled: Deferred.Deferred<void>;
}

const stoppedAnswer = (tool: BrowserToolCallName): PageToolReply => ({
	ok: false,
	error: `The Run was stopped before ${tool} finished; the tab is still open.`,
});

export const makeBrowserToolCalls = (deps: {
	readonly tabs: Tabs;
	/** Daemon Settings has Browser tools on. */
	readonly enabled: Effect.Effect<boolean>;
}): BrowserToolCalls => {
	const inFlight = new Set<InFlight>();
	// A call can reach the daemon after its Run's stop, sent before the runner
	// heard of it.
	const stoppedRuns = new Set<string>();
	return {
		enabled: deps.enabled,
		call: (sessionId, { toolName, arguments: args, runId }) =>
			Effect.gen(function* () {
				const call: InFlight = {
					sessionId,
					runId,
					stop: yield* Deferred.make<void>(),
					settled: yield* Deferred.make<void>(),
				};
				return yield* Effect.acquireUseRelease(
					Effect.sync(() => inFlight.add(call)),
					() =>
						runId !== undefined && stoppedRuns.has(runId)
							? Effect.succeed(stoppedAnswer(toolName))
							: Effect.raceFirst(
									answer(deps.tabs, sessionId, toolName, args).pipe(
										Effect.catch((error) =>
											Effect.succeed<PageToolReply>({ ok: false, error }),
										),
									),
									Effect.as(Deferred.await(call.stop), stoppedAnswer(toolName)),
								),
					() =>
						Effect.sync(() => inFlight.delete(call)).pipe(
							Effect.andThen(Deferred.succeed(call.settled, undefined)),
						),
				);
			}),
		// Fences the Runs and takes the calls in flight in one step, so a call
		// registering in between cannot miss both.
		cancel: (sessionId, runIds) =>
			Effect.suspend(() => {
				for (const runId of runIds ?? []) stoppedRuns.add(runId);
				return Effect.forEach(
					[...inFlight].filter(
						(call) =>
							call.sessionId === sessionId &&
							(runIds === undefined ||
								(call.runId !== undefined && runIds.includes(call.runId))),
					),
					(call) =>
						Deferred.succeed(call.stop, undefined).pipe(
							Effect.andThen(Deferred.await(call.settled)),
						),
					{ discard: true, concurrency: "unbounded" },
				);
			}),
	};
};
