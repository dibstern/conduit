import { randomUUID } from "node:crypto";
import {
	Array as Arr,
	Clock,
	Context,
	Deferred,
	Effect,
	Equal,
	Exit,
	Fiber,
	FiberSet,
	Layer,
	Match,
	Option,
	PubSub,
	Queue,
	Schedule,
	Schema,
	Scope,
	Semaphore,
	Stream,
	SubscriptionRef,
} from "effect";
import type {
	BrowserContext,
	CDPSession,
	Dialog,
	ElementHandle,
	Frame,
	Page,
	Request,
	Response,
} from "playwright-core";
import {
	type BrowserDriver,
	type BrowserFrame,
	type BrowserNavigation,
	type BrowserOpenTarget,
	type BrowserStreamDown,
	type BrowserStreamUp,
	type BrowserTabAppearance,
	type BrowserTabEntry,
	BrowserTabId,
	type BrowserViewerKind,
	type BrowserViewport,
	PageDialog,
	PageFields,
	PageVisitId,
	type SelectMenu,
} from "../../../contracts/browser.js";
import {
	BROWSER_ACTION_TIMEOUT_MS,
	BROWSER_TAB_IDLE_CLOSE_MS,
	BROWSER_TABS_MAX,
	BROWSER_TABS_PER_SESSION_MAX,
} from "../../../contracts/page-constants.js";
import {
	BrowserDialogAnswered,
	BrowserDriverStale,
	BrowserSignInDismissOnly,
	BrowserTabAgentDrives,
	BrowserTabCrashed,
	BrowserTabDaemonFull,
	type BrowserTabDiagnostics,
	BrowserTabDialogPending,
	BrowserTabGone,
	type BrowserTabInput,
	BrowserTabNavigationFailed,
	BrowserTabSessionFull,
	BrowserTabs,
	BrowserTabUnavailable,
	BrowserTabUserDriving,
} from "../Services/browser-tabs.js";
import { DaemonSettings } from "../Services/daemon-settings.js";
import { OwnerScopes } from "../Services/owner-scopes.js";
import { PageBrowser } from "../Services/page-browser.js";
import type { PublicProxyRefusal } from "../Services/public-proxy.js";
import { SessionActivityTag } from "../Services/session-activity.js";
import { SessionDirectory } from "../Services/session-directory.js";
import { leaseSessionBrowserContext } from "../Services/session-network-policy.js";
import {
	type Diagnostics,
	noDiagnostics,
	note,
	watchDiagnostics,
} from "./browser-tab-diagnostics.js";
import {
	ADAPT_MS,
	adaptQuality,
	applyInput,
	BEST_QUALITY,
	type CastFrame,
	type CastQuality,
	chooseOptions,
	colorSchemeFor,
	editableFocus,
	FIELDS_BINDING,
	FIELDS_SHOWN,
	FOCUS_BINDING,
	failedPageNavigation,
	focusedSelect,
	history,
	navigationReport,
	onFrames,
	type PageInput,
	pageNavigation,
	READ_REGION,
	READ_SCROLL_MAP,
	type RecentRefusals,
	type Region,
	type RegionRead,
	readIn,
	readOverscan,
	recast,
	refusalOf,
	rememberRefusals,
	type Screencast,
	type ScrollMapRead,
	SELECT_BINDING,
	screencastFor,
	selectedText,
	selectOptions,
	shownUrl,
	unseenWorld,
	viewportSize,
	WATCH_FIELDS,
	WATCH_FOCUS,
	WATCH_SELECTS,
	watchMotion,
} from "./browser-tab-page.js";
import { makeFrameEncoder } from "./browser-tab-video.js";
import { makeViewerSlots, type ViewerSlots } from "./browser-tab-viewer.js";

/** One Session Browser Context. A crash leaves it listed under its tabs but no longer reused. */
interface SessionContext {
	readonly sessionId: string;
	readonly scope: Scope.Closeable;
	readonly context: BrowserContext;
	readonly tabIds: Set<BrowserTabId>;
	// What the context's proxy refused, read when a navigation fails.
	readonly refusals: PubSub.Subscription<PublicProxyRefusal<string>>;
	readonly recent: RecentRefusals;
	/** How many refusals had been seen when each top-level navigation started. */
	readonly started: WeakMap<Request, number>;
	// The credentials you signed in with, by origin, for every tab in the context.
	readonly signIns: Map<string, SignIn>;
	closed: boolean;
	crashed: boolean;
}

type SignIn = { readonly username: string; readonly password: string };

interface DialogAnswer {
	readonly accept: boolean;
	readonly promptText?: string;
	readonly signIn?: SignIn;
}

interface Tab {
	entry: BrowserTabEntry;
	readonly page: Page;
	readonly cdp: Promise<CDPSession>;
	// Changes to the page land one at a time, in the order they were asked for.
	readonly changes: Semaphore.Semaphore;
	readonly home: SessionContext;
	lastUsed: number;
	readonly viewers: Set<ViewerSlots>;
	// Each tag's last broadcast, so a viewer that attaches sees the tab at once.
	readonly latest: Map<BrowserStreamDown["_tag"], BrowserStreamDown>;
	// Serializes screencast restarts as viewers come and go.
	readonly screen: Semaphore.Semaphore;
	// Runs one agent action at a time.
	readonly agent: Semaphore.Semaphore;
	// Ends every viewer's stream when the tab leaves the list.
	readonly gone: Deferred.Deferred<void>;
	screencast: Screencast | undefined;
	// The full cast's quality, stepped by how well its viewers keep up.
	quality: CastQuality;
	// `moving` while the page scrolls or zooms, so frames go smaller.
	tier: BrowserFrame["tier"];
	// Each frame that moved the page from the last.
	readonly moves: Queue.Queue<void>;
	// Numbers the tab's frames, so a viewer acks them.
	seq: number;
	// Steps when the page navigates or resizes, so a viewer's frames of the old
	// layout no longer match.
	epoch: number;
	// The theme of the viewer that last attached or switched.
	theme: "light" | "dark" | undefined;
	// The size of the full viewer that last attached or resized.
	fill: { readonly width: number; readonly height: number } | undefined;
	// Where the last frame showed the page, and its pinch zoom: page pixels to
	// frame pixels.
	place: {
		readonly scrollX: number;
		readonly scrollY: number;
		readonly zoom: number;
	};
	// A world in the page that the page can't see into, made once per document.
	world: Promise<number> | undefined;
	// The scroll region's last read, until the region or the document changes.
	region: Option.Option<Region>;
	// The region read that arriving frames share, so a busy page has one at a time.
	reading: Promise<Option.Option<Region>> | undefined;
	// Each frame's send, in the order the frames came.
	framing: Promise<void>;
	// Reads the scroll map one at a time.
	readonly mapping: Semaphore.Semaphore;
	// An overscan is read one at a time; a scroll that settles meanwhile has it
	// read again after.
	overscanning: "idle" | "reading" | "again";
	// The epoch whose last overscan read was slow, which gets no more.
	slowOverscan: number | undefined;
	// Set while a region gone from the page has a fresh map on its way.
	remapping: boolean;
	// Each full viewer's size, the newest report last.
	readonly sizes: Map<
		ViewerSlots,
		{ readonly width: number; readonly height: number }
	>;
	refused: { host: string; port: number; reason: string } | undefined;
	// Whether the page now arriving lets conduit frame it, listed once it shows.
	frameable: boolean;
	diagnostics: Diagnostics;
	// The modifier keys your input holds down in the page.
	readonly held: Set<string>;
	// The page's open dialog, cleared the moment it is answered.
	dialog:
		| {
				readonly shown: PageDialog;
				readonly answer: (answer: DialogAnswer) => Promise<unknown>;
		  }
		| undefined;
	// The select whose menu your viewers draw, until you choose or leave the page.
	select: OpenSelect | undefined;
	// Counts menu openings and closes, so an opening that something else overtook is dropped.
	selectOpenings: number;
}

interface OpenSelect {
	readonly menu: SelectMenu;
	readonly element: ElementHandle<HTMLSelectElement>;
	readonly frame: Frame;
}

/** The daemon's tabs. Every change is synchronous, then published. */
interface Registry {
	readonly tabs: Map<BrowserTabId, Tab>;
	// The current, uncrashed context of each session with tabs.
	readonly contexts: Map<string, SessionContext>;
	// Serializes opening, closing and adopting popups, so caps hold while a
	// context launches. Owner Scope finalizers never take it: a session can
	// close while an open waits on that session's Owner Scope.
	readonly lock: Semaphore.Semaphore;
	readonly list: SubscriptionRef.SubscriptionRef<readonly BrowserTabEntry[]>;
	// Runs Playwright's event callbacks, and agent actions, until the layer closes.
	readonly run: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;
	// What leasing a context under the session network policy reads.
	readonly leasing: Context.Context<
		PageBrowser | SessionActivityTag | DaemonSettings
	>;
	readonly owners: OwnerScopes["Service"];
}

/** Each session's tabs together, in the order they opened. */
const publish = (r: Registry) =>
	SubscriptionRef.update(r.list, () =>
		Object.values(
			Arr.groupBy(
				[...r.tabs.values()].map((tab) => tab.entry),
				(entry) => entry.sessionId,
			),
		).flat(),
	);

const patch = (
	r: Registry,
	tabId: BrowserTabId,
	change: Partial<BrowserTabEntry>,
) => {
	const tab = r.tabs.get(tabId);
	if (tab !== undefined) tab.entry = { ...tab.entry, ...change };
};

const update = (
	r: Registry,
	tabId: BrowserTabId,
	change: Partial<BrowserTabEntry>,
) =>
	Effect.suspend(() => {
		patch(r, tabId, change);
		r.run(announce(r, tabId));
		return publish(r);
	});

const broadcast = (
	tab: Tab,
	message: BrowserStreamDown,
	paintedAt?: number,
) => {
	tab.latest.set(message._tag, message);
	for (const viewer of tab.viewers) viewer.deliver(message, paintedAt);
};

const watched = (r: Registry, tabId: BrowserTabId) =>
	Effect.filterOrFail(tabOf(r, tabId), (tab) => tab.viewers.size > 0);

const withCdp = <A>(tab: Tab, use: (cdp: CDPSession) => Promise<A>) =>
	Effect.tryPromise(async () => use(await tab.cdp));

/** Tells the tab's viewers where it is. A crashed page has no history to ask. */
const announce = (r: Registry, tabId: BrowserTabId) =>
	watched(r, tabId).pipe(
		Effect.flatMap((tab) =>
			(tab.entry.crashed
				? Effect.succeed({ canGoBack: false, canGoForward: false })
				: withCdp(tab, history)
			).pipe(
				Effect.map((moves) =>
					broadcast(tab, navigationReport(tab.entry, moves, tab.refused)),
				),
			),
		),
		Effect.ignore,
	);

const reportFocus = (r: Registry, tabId: BrowserTabId) =>
	watched(r, tabId).pipe(
		Effect.flatMap((tab) =>
			Effect.tryPromise(() => editableFocus(tab.page)).pipe(
				Effect.map((focus) => broadcast(tab, focus)),
			),
		),
		Effect.ignore,
	);

const tabShowing = (r: Registry, page: Page) =>
	Effect.fromNullishOr([...r.tabs.values()].find((tab) => tab.page === page));

const focusMoved = (r: Registry, page: Page) =>
	tabShowing(r, page).pipe(
		Effect.flatMap((tab) => reportFocus(r, tab.entry.tabId)),
		Effect.ignore,
	);

const decodeFields = Schema.decodeUnknownEffect(PageFields);

/** Tells the tab's viewers where its page's fields show, once the page's word for it checks out. */
const fieldsShown = (r: Registry, page: Page, rects: unknown) =>
	tabShowing(r, page).pipe(
		Effect.flatMap((tab) =>
			Effect.map(decodeFields(rects), (fields) =>
				broadcast(tab, {
					_tag: "fields",
					rects: fields.slice(0, FIELDS_SHOWN),
				}),
			),
		),
		Effect.ignore,
	);

/** Forgets the open menu, and stops your viewers drawing it. Openings under way are dropped. */
const closeSelect = (tab: Tab) => {
	tab.selectOpenings += 1;
	if (tab.select === undefined) return;
	void tab.select.element.dispose().catch(() => {});
	tab.select = undefined;
	broadcast(tab, { _tag: "selectMenu", menu: null });
};

// Only your clicks and keys open a menu: the agent picks options by value.
const selectOpened = (r: Registry, page: Page, frame: Frame) =>
	tabShowing(r, page).pipe(
		Effect.filterOrFail((tab) => tab.entry.driver === "user"),
		Effect.flatMap((tab) => {
			tab.selectOpenings += 1;
			const opening = tab.selectOpenings;
			return Effect.tryPromise(() => openSelect(tab, frame, opening));
		}),
		Effect.ignore,
	);

const openSelect = async (tab: Tab, frame: Frame, opening: number) => {
	const element = await focusedSelect(frame);
	if (element !== null)
		showSelect(
			tab,
			{ frame, element, menu: await menuOf(element, tab.place.zoom) },
			opening,
		);
};

/** The select's menu, its box in frame pixels, unless it has no box to hang under. */
const menuOf = async (
	element: ElementHandle<HTMLSelectElement>,
	zoom: number,
) => {
	const [{ multiple, options }, box] = await Promise.all([
		element.evaluate(selectOptions),
		element.boundingBox(),
	]);
	return box === null
		? undefined
		: {
				selectId: `select-${randomUUID()}`,
				multiple,
				anchor: {
					x: box.x * zoom,
					y: box.y * zoom,
					width: box.width * zoom,
					height: box.height * zoom,
				},
				options,
			};
};

// A later opening, or a close since this one began, wins.
const showSelect = (
	tab: Tab,
	{
		menu,
		...select
	}: Omit<OpenSelect, "menu"> & { menu: SelectMenu | undefined },
	opening: number,
) => {
	if (!stillOpening(tab, opening, menu))
		return void select.element.dispose().catch(() => {});
	closeSelect(tab);
	tab.select = { ...select, menu };
	broadcast(tab, { _tag: "selectMenu", menu });
};

const stillOpening = (
	tab: Tab,
	opening: number,
	menu: SelectMenu | undefined,
): menu is SelectMenu => menu !== undefined && tab.selectOpenings === opening;

/** Closes the menu of a select whose document `frame` just left. An opening under way may be in that document, so it is dropped. */
const frameLeft = (tab: Tab, frame: Frame) => {
	tab.selectOpenings += 1;
	if (Option.isSome(openMenu(tab, (select) => select.frame === frame)))
		closeSelect(tab);
};

/** The open menu, if `meant` picks it. */
const openMenu = (tab: Tab, meant: (select: OpenSelect) => boolean) =>
	Option.filter(Option.fromNullishOr(tab.select), meant);

/** Closes `select`'s menu unless another has taken its place. */
const closeMenu = (tab: Tab, select: OpenSelect) => {
	if (tab.select === select) closeSelect(tab);
};

// A choice for a menu no longer open is dropped; null closes it unchanged.
const chooseFromMenu = (
	tab: Tab,
	{ selectId, values }: Extract<BrowserTabInput, { _tag: "selectChoice" }>,
) =>
	Effect.suspend(() =>
		Option.match(
			openMenu(tab, (select) => select.menu.selectId === selectId),
			{
				onNone: () => Effect.void,
				onSome: (select) =>
					Effect.tryPromise(() => pickOptions(select, values)).pipe(
						Effect.ignore,
						Effect.ensuring(Effect.sync(() => closeMenu(tab, select))),
					),
			},
		),
	);

const pickOptions = async (
	{ element }: OpenSelect,
	values: readonly string[] | null,
) => {
	if (values !== null) await element.evaluate(chooseOptions, values);
};

const takeRefusals = (home: SessionContext) =>
	PubSub.takeUpTo(home.refusals, Number.POSITIVE_INFINITY).pipe(
		Effect.map((refusals) => rememberRefusals(home.recent, refusals)),
	);

// Only a refusal that follows a navigation's start can explain its failure.
const navigationStarted = (home: SessionContext, request: Request) =>
	takeRefusals(home).pipe(
		Effect.map(() => home.started.set(request, home.recent.seen)),
	);

// A top-level navigation that failed shows the URL it tried, and the policy's
// refusal if that is why. The proxy reports a refusal before Chromium hears of
// it, so the refusal is already waiting when the failure arrives.
const navigationFailed = (
	r: Registry,
	home: SessionContext,
	request: Request,
) =>
	takeRefusals(home).pipe(
		Effect.map(() => failedPageNavigation(request)),
		Effect.filterOrFail((failed) => failed),
		Effect.andThen(() => tabShowing(r, request.frame().page())),
		Effect.flatMap((tab) => {
			tab.refused = refusalOf(
				request.url(),
				home.recent,
				home.started.get(request) ?? 0,
			);
			return update(r, tab.entry.tabId, {
				url: request.url(),
				frameable: false,
				title: "",
				loading: false,
			});
		}),
		Effect.ignore,
	);

type Yours = NonNullable<BrowserTabEntry["yours"]>;

// Only the first page to show after you send the tab somewhere is where that landed.
const landOn =
	(page: NonNullable<Yours["landed"]>) =>
	(yours: Yours): Yours => ({ ...yours, landed: yours.landed ?? page });

const changeYours = (
	{ yours }: BrowserTabEntry,
	change: (yours: Yours) => Yours,
) => yours && change(yours);

const navigated = (r: Registry, tab: Tab, address: string) =>
	Effect.suspend(() => {
		const { url, ...shown } = shownUrl(address);
		// What shows for a refused address isn't a page, and the tab already names the address.
		if (url === undefined) return update(r, tab.entry.tabId, shown);
		tab.refused = undefined;
		const page = { url, frameable: tab.frameable };
		return update(r, tab.entry.tabId, {
			...shown,
			...page,
			yours: changeYours(tab.entry, landOn(page)),
		});
	});

type OpenDialog = NonNullable<Tab["dialog"]>;

/** Shows the tab's dialog in its entry and on its stream. */
const showDialog = (r: Registry, tab: Tab, dialog: OpenDialog) =>
	Effect.suspend(() => {
		tab.dialog = dialog;
		tab.entry = { ...tab.entry, dialog: dialog.shown };
		broadcast(tab, { _tag: "dialog", dialog: dialog.shown });
		return publish(r);
	});

/** Clears the tab's dialog from its entry and its stream. */
const clearDialog = (r: Registry, tab: Tab) =>
	Effect.suspend(() => {
		tab.dialog = undefined;
		const { dialog: _shown, ...entry } = tab.entry;
		tab.entry = entry;
		broadcast(tab, { _tag: "dialog", dialog: null });
		return publish(r);
	});

const isDialogKind = Schema.is(PageDialog.fields.kind);

// Playwright leaves a dialog open while the page has a listener, until it is answered.
const dialogOpened = (r: Registry, tab: Tab, dialog: Dialog) => {
	const kind = dialog.type();
	return isDialogKind(kind)
		? showDialog(r, tab, pageDialog(dialog, kind))
		: Effect.promise(() => dialog.dismiss());
};

const pageDialog = (dialog: Dialog, kind: PageDialog["kind"]): OpenDialog => {
	const defaultValue = dialog.defaultValue();
	return {
		shown: {
			dialogId: `dialog-${randomUUID()}`,
			kind,
			message: dialog.message(),
			...(defaultValue === "" ? {} : { defaultValue }),
		},
		answer: answerPage(dialog),
	};
};

const answerPage =
	(dialog: Dialog) =>
	({ accept, promptText }: DialogAnswer) =>
		accept ? dialog.accept(promptText) : dialog.dismiss();

const mainFrameNavigation = (page: Page, request: Request) =>
	request.isNavigationRequest() && request.frame() === page.mainFrame();

const limitsFramers = (directive: string) =>
	/^\s*frame-ancestors(\s|$)/i.test(directive) && !/\s\*(\s|$)/.test(directive);

// Conduit's address varies, so only a page that names no framer, or allows any, counts.
const letsAnyoneFrame = ({
	"x-frame-options": options,
	"content-security-policy": policies = "",
}: Readonly<Record<string, string>>) =>
	options === undefined && !policies.split(/[;,]/).some(limitsFramers);

// A redirect answers first, so the last answer is the page's own.
const noteFraming = (tab: Tab, response: Response) => {
	if (mainFrameNavigation(tab.page, response.request()))
		tab.frameable = letsAnyoneFrame(response.headers());
};

const challenged = (response: Response) =>
	response.status() === 401 &&
	response.headers()["www-authenticate"] !== undefined;

// Chromium shows a sign-in page's 401 body rather than ask; conduit holds it as
// a dialog. Dismissing it just clears it; signing in hands the context your
// credentials for that origin, and loads the page again with them.
const signInAsked = (r: Registry, tab: Tab, response: Response) =>
	Effect.when(
		Effect.suspend(() =>
			showDialog(r, tab, signInDialog(tab, new URL(response.url()))),
		),
		Effect.sync(
			() =>
				challenged(response) &&
				mainFrameNavigation(tab.page, response.request()),
		),
	);

const signInDialog = (tab: Tab, { host, origin }: URL): OpenDialog => ({
	shown: {
		dialogId: `dialog-${randomUUID()}`,
		kind: "httpAuth",
		message: `${host} asks you to sign in.`,
	},
	answer: ({ accept, signIn }) =>
		signInTo(tab, origin, accept ? signIn : undefined),
});

const signInTo = async (tab: Tab, origin: string, signIn?: SignIn) => {
	if (signIn === undefined) return;
	const { signIns, context } = tab.home;
	signIns.set(origin, signIn);
	await context.setHTTPCredentials(
		[...signIns].map(([origin, signIn]) => ({ ...signIn, origin })),
	);
	await tab.page.reload({ waitUntil: "commit" });
};

const signingIn = (tab: Tab) => tab.dialog?.shown.kind === "httpAuth";

// Leaving a sign-in page leaves its sign-in behind.
const signInLeft = (r: Registry, tab: Tab, request: Request) =>
	Effect.when(
		clearDialog(r, tab),
		Effect.sync(() => signingIn(tab) && mainFrameNavigation(tab.page, request)),
	);

const tabOf = (r: Registry, tabId: BrowserTabId) =>
	Effect.suspend(() => {
		const tab = r.tabs.get(tabId);
		return tab === undefined
			? Effect.fail(new BrowserTabGone({ tabId }))
			: Effect.succeed(tab);
	});

const liveTab = (r: Registry, tabId: BrowserTabId) =>
	Effect.flatMap(tabOf(r, tabId), (tab) =>
		tab.entry.crashed
			? Effect.fail(new BrowserTabCrashed({ tabId }))
			: Effect.succeed(tab),
	);

const diagnosticsOf = (r: Registry, tabId: BrowserTabId) =>
	r.tabs.get(tabId)?.diagnostics;

// The proxy cannot tell which page asked, so each tab lists the refusal.
const noteRefusal = (
	r: Registry,
	home: SessionContext,
	{ host, port, reason }: Diagnostics["refusedRequests"][number],
) => {
	for (const tabId of home.tabIds)
		note(diagnosticsOf(r, tabId), (d) =>
			d.refusedRequests.push({ host, port, reason }),
		);
};

const takeDiagnostics = (r: Registry, tabId: BrowserTabId) =>
	Effect.map(tabOf(r, tabId), (tab): BrowserTabDiagnostics => {
		const taken = tab.diagnostics;
		tab.diagnostics = noDiagnostics();
		return taken;
	});

const unavailable = (reason: string) =>
	Effect.fail(new BrowserTabUnavailable({ reason }));

const CLOSED_WHILE_OPENING =
	"The session's browser closed while the tab opened; try again.";

const ensureSessionRoom = (r: Registry, sessionId: string) =>
	Effect.suspend(() =>
		[...r.tabs.values()].filter((tab) => tab.entry.sessionId === sessionId)
			.length >= BROWSER_TABS_PER_SESSION_MAX
			? Effect.fail(new BrowserTabSessionFull({ sessionId }))
			: Effect.void,
	);

const ensureDaemonRoom = (r: Registry) =>
	Effect.suspend(() =>
		r.tabs.size >= BROWSER_TABS_MAX
			? Effect.fail(new BrowserTabDaemonFull())
			: Effect.void,
	);

const ensureRoom = (r: Registry, sessionId: string) =>
	Effect.andThen(ensureSessionRoom(r, sessionId), ensureDaemonRoom(r));

const refresh = (r: Registry, tabId: BrowserTabId, page: Page) =>
	Effect.tryPromise(() => page.title()).pipe(
		Effect.flatMap((title) =>
			update(r, tabId, { title, ...shownUrl(page.url()), loading: false }),
		),
		Effect.catch(() => update(r, tabId, { loading: false })),
	);

const addTab = (
	r: Registry,
	home: SessionContext,
	page: Page,
	entry: Pick<
		BrowserTabEntry,
		"projectSlug" | "driver" | "visitId" | "url" | "yours"
	>,
	settle: () => Promise<unknown>,
) =>
	Effect.gen(function* () {
		const tabId = BrowserTabId.make(`tab-${randomUUID()}`);
		const opened: BrowserTabEntry = {
			...entry,
			tabId,
			sessionId: home.sessionId,
			frameable: false,
			title: "",
			loading: true,
			crashed: false,
			driverEpoch: 0,
			appearance: "page",
			viewport: { _tag: "fill" },
		};
		const tab: Tab = {
			entry: opened,
			page,
			cdp: page.context().newCDPSession(page),
			changes: yield* Semaphore.make(1),
			home,
			lastUsed: yield* Clock.currentTimeMillis,
			viewers: new Set(),
			latest: new Map(),
			screen: yield* Semaphore.make(1),
			agent: yield* Semaphore.make(1),
			gone: yield* Deferred.make<void>(),
			screencast: undefined,
			quality: BEST_QUALITY,
			tier: "sharp",
			moves: yield* Queue.unbounded<void>(),
			seq: 0,
			epoch: 0,
			theme: undefined,
			// Until a full viewer reports its size, Fill is the size the tab opened at.
			fill: Option.getOrUndefined(Option.fromNullishOr(page.viewportSize())),
			place: { scrollX: 0, scrollY: 0, zoom: 1 },
			world: undefined,
			region: Option.none(),
			reading: undefined,
			framing: Promise.resolve(),
			mapping: yield* Semaphore.make(1),
			remapping: false,
			overscanning: "idle",
			slowOverscan: undefined,
			sizes: new Map(),
			refused: undefined,
			frameable: false,
			diagnostics: noDiagnostics(),
			held: new Set(),
			dialog: undefined,
			select: undefined,
			selectOpenings: 0,
		};
		r.tabs.set(tabId, tab);
		home.tabIds.add(tabId);
		tab.cdp.then(
			(cdp) => onFrames(cdp, (frame) => streamFrame(r, tab, frame)),
			() => {},
		);
		r.run(
			Effect.raceFirst(
				watchMotion(tab.moves, (tier) =>
					// Once the page settles, the sharp frames come with its map.
					Effect.andThen(
						Effect.when(mapScroll(r, tab), Effect.succeed(tier === "sharp")),
						Effect.suspend(() => {
							tab.tier = tier;
							return recastFor(tab);
						}),
					),
				),
				Deferred.await(tab.gone),
			),
		);
		page.on("popup", (popup) => r.run(adopt(r, tabId, popup)));
		page.on("framenavigated", (frame) => {
			frameLeft(tab, frame);
			if (frame !== page.mainFrame()) return;
			tab.world = undefined;
			tab.region = Option.none();
			tab.epoch += 1;
			r.run(navigated(r, tab, frame.url()));
		});
		page.on("framedetached", (frame) => frameLeft(tab, frame));
		page.on("load", () => {
			r.run(refresh(r, tabId, page));
			r.run(mapScroll(r, tab));
		});
		page.on("dialog", (dialog) => r.run(dialogOpened(r, tab, dialog)));
		page.on("request", (request) => r.run(signInLeft(r, tab, request)));
		page.on("response", (response) => {
			noteFraming(tab, response);
			r.run(signInAsked(r, tab, response));
		});
		watchDiagnostics(page, () => diagnosticsOf(r, tabId));
		page.on("crash", () =>
			r.run(update(r, tabId, { crashed: true, loading: false })),
		);
		page.on("close", () => r.run(dropSelfClosed(r, tabId, page)));
		r.run(
			Effect.promise(() => settle().catch(() => {})).pipe(
				Effect.andThen(refresh(r, tabId, page)),
				Effect.andThen(mapScroll(r, tab)),
			),
		);
		yield* publish(r);
		return opened;
	});

// How long a frame waits on its region's read. A read answers on the page's
// next animation frame, which a loaded machine delays well past 100ms; a frame
// sent before it says where the region was a frame ago. A page too busy to
// answer sooner gets the last read, so its frames never queue behind it.
const REGION_WAIT_MS = 250;

/** Runs one of the scroll map's scripts where the page can't see it. */
const readUnseen = async <A>(tab: Tab, expression: string) => {
	const cdp = await tab.cdp;
	const world = (tab.world ??= unseenWorld(cdp));
	return world
		.then((id) => readIn<A>(cdp, id, expression))
		.catch((error: unknown) => {
			if (tab.world === world) tab.world = undefined;
			throw error;
		});
};

// A hung page never answers, and must not hold up the next map or settling sharp.
const MAP_WAIT_MS = 1_000;

/** Reads where the page scrolls and tells the viewers; a new region starts a new epoch. */
const mapScroll = (r: Registry, tab: Tab) =>
	tab.mapping.withPermits(1)(
		Effect.suspend(() => {
			const epoch = tab.epoch;
			return Effect.tryPromise(() =>
				readUnseen<ScrollMapRead>(tab, READ_SCROLL_MAP),
			).pipe(
				Effect.timeout(MAP_WAIT_MS),
				// A map read across a new epoch is of the layout before it, and every new epoch maps afresh.
				Effect.filterOrFail(() => tab.epoch === epoch),
				Effect.flatMap(({ changed, ...map }) => {
					if (changed) {
						tab.epoch += 1;
						tab.region = Option.none();
					}
					broadcast(tab, { _tag: "scrollMap", epoch: tab.epoch, ...map });
					r.run(overscan(tab));
					return Effect.when(castAgain(tab), Effect.succeed(changed));
				}),
				Effect.ignore,
			);
		}),
	);

// A read slower than this would stall the page each time it settles. Tests
// raise it, since on a loaded machine any read can take this long.
const overscanSlowMs = () =>
	Number(process.env["CONDUIT_TEST_OVERSCAN_SLOW_MS"] ?? 150);
// A hung page answers no read, and must not hold the next one off.
const OVERSCAN_WAIT_MS = 2_000;

/**
 * Sends the scroll region a screen either side of where it is, for a full
 * viewer you drive to show where you drag before a frame comes. One read at a
 * time: asked while one reads, it reads once more after.
 */
const overscan = (tab: Tab): Effect.Effect<void> =>
	Effect.suspend(() => {
		if (tab.overscanning === "idle") return startOverscan(tab);
		tab.overscanning = "again";
		return Effect.void;
	});

// Only unzoomed, and none for the rest of an epoch whose last read was slow,
// however it ended.
const startOverscan = (tab: Tab): Effect.Effect<void> => {
	const wanted = [
		tab.entry.driver === "user",
		tab.place.zoom === 1,
		tab.slowOverscan !== tab.epoch,
		[...tab.viewers].some((viewer) => viewer.kind === "full"),
	].every(Boolean);
	if (!wanted) return Effect.void;
	tab.overscanning = "reading";
	const epoch = tab.epoch;
	const started = Date.now();
	return sendOverscan(tab, epoch).pipe(
		Effect.ensuring(Effect.suspend(() => endOverscan(tab, epoch, started))),
	);
};

const sendOverscan = (tab: Tab, epoch: number) =>
	Effect.tryPromise(async () => {
		const cdp = await tab.cdp;
		return { cdp, world: await (tab.world ??= unseenWorld(cdp)) };
	}).pipe(
		Effect.flatMap(({ cdp, world }) => readOverscan(cdp, world)),
		Effect.timeout(OVERSCAN_WAIT_MS),
		// One read across a new epoch is of the layout before it.
		Effect.filterOrFail(() => tab.epoch === epoch),
		Effect.flatMap((read) =>
			Effect.sync(() => broadcast(tab, { _tag: "overscan", epoch, ...read })),
		),
		Effect.ignore,
	);

const endOverscan = (tab: Tab, epoch: number, started: number) => {
	if (Date.now() - started > overscanSlowMs()) tab.slowOverscan = epoch;
	const again = tab.overscanning === "again";
	tab.overscanning = "idle";
	return Effect.asVoid(Effect.when(overscan(tab), Effect.succeed(again)));
};

/**
 * The region as read after `at`: the last read if it is, else the read under
 * way or a new one, so a busy page has one read at a time.
 */
const readRegion = (
	r: Registry,
	tab: Tab,
	at: number,
): Promise<Tab["region"]> =>
	Option.exists(tab.region, (region) => region.at > at)
		? Promise.resolve(tab.region)
		: (tab.reading ??= startRead(r, tab).finally(() => {
				tab.reading = undefined;
			}));

// A read that lands after a new epoch began is of the region before, and is dropped.
const startRead = (r: Registry, tab: Tab) => {
	const epoch = tab.epoch;
	return readUnseen<RegionRead>(tab, READ_REGION).then(
		(read) => (tab.epoch === epoch ? keepRegion(r, tab, read) : tab.region),
		() => tab.region,
	);
};

// A region gone from the page asks for a fresh map.
const keepRegion = (r: Registry, tab: Tab, read: RegionRead) => {
	tab.region = Option.fromNullishOr(read);
	if (read === null) remap(r, tab);
	return tab.region;
};

// One map at a time, however many frames find the region gone.
const remap = (r: Registry, tab: Tab) => {
	if (tab.remapping) return;
	tab.remapping = true;
	r.run(
		mapScroll(r, tab).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					tab.remapping = false;
				}),
			),
		),
	);
};

// A frame says where its region had scrolled: the page's scroll comes with the
// frame, a panel's from the first read of the region after the frame was drawn,
// which the frame waits on briefly. A later read may already show the next
// wheel step. Every frame reads, so how far a page scrolls stays fresh. The
// layer's runner keeps the wait, so a closed layer leaves no timer behind.
const regionAt = (
	r: Registry,
	tab: Tab,
	at: number,
): Promise<Tab["region"]> => {
	const read = readRegion(r, tab, at).then(() => readRegion(r, tab, at));
	return Option.exists(tab.region, ({ panel }) => panel === undefined)
		? Promise.resolve(tab.region)
		: new Promise((done) => {
				r.run(
					Effect.promise(() => read).pipe(
						Effect.timeoutOrElse({
							duration: REGION_WAIT_MS,
							orElse: () => Effect.sync(() => tab.region),
						}),
						Effect.map(done),
					),
				);
			});
};

// A frame that waited past a new epoch shows the layout before it, and is dropped.
const streamFrame = (r: Registry, tab: Tab, { at, ...frame }: CastFrame) => {
	const epoch = tab.epoch;
	const region = regionAt(r, tab, at);
	tab.framing = tab.framing.then(async () => {
		const header = Option.match(await region, {
			onNone: () => frame,
			onSome: ({ maxScrollY, panel }) => ({ ...frame, maxScrollY, ...panel }),
		});
		if (tab.epoch === epoch) sendFrame(tab, header, at);
	});
};

// Frames alone can't say the page moves: an animating page sends them nonstop
// and must still settle sharp, so only a frame that scrolled or zoomed it counts.
const sendFrame = (
	tab: Tab,
	header: Omit<CastFrame, "at"> & { readonly maxScrollY?: number },
	paintedAt: number,
) => {
	const place = {
		scrollX: header.scrollX,
		scrollY: header.scrollY,
		zoom: header.zoom,
	};
	if (!Equal.equals(place, tab.place)) Queue.offerUnsafe(tab.moves, undefined);
	tab.place = place;
	tab.seq += 1;
	broadcast(
		tab,
		{
			_tag: "frame",
			...header,
			seq: tab.seq,
			epoch: tab.epoch,
			tier: tab.tier,
			codec: "jpeg",
			key: true,
		},
		paintedAt,
	);
};

// A page that closed itself (window.close) leaves the list. Asking its context
// for cookies fails once the context closed or Chromium died, so a closed or
// crashed context's tabs stay as they are.
const dropSelfClosed = (r: Registry, tabId: BrowserTabId, page: Page) =>
	Effect.tryPromise(() => page.context().cookies()).pipe(
		Effect.andThen(r.lock.withPermits(1)(removeTab(r, tabId))),
		Effect.ignore,
	);

// A popup joins its opener's session, driven by whoever drives the opener. A
// closed or crashed opener, or a full session or daemon, closes it instead; one
// that already closed itself is never listed.
const adopt = (
	r: Registry,
	openerId: BrowserTabId,
	popup: Page,
): Effect.Effect<void> =>
	r.lock.withPermits(1)(
		liveTab(r, openerId).pipe(
			Effect.filterOrFail(() => !popup.isClosed()),
			Effect.tap((opener) => ensureRoom(r, opener.entry.sessionId)),
			Effect.flatMap((opener) =>
				addTab(
					r,
					opener.home,
					popup,
					{
						projectSlug: opener.entry.projectSlug,
						driver: opener.entry.driver,
						visitId: null,
						url: popup.url(),
						yours: null,
					},
					() => popup.waitForLoadState(),
				),
			),
			Effect.asVoid,
			Effect.catch(() => Effect.promise(() => popup.close().catch(() => {}))),
		),
	);

/** Stops reusing a context that closed or crashed. */
const forget = (r: Registry, home: SessionContext) => {
	if (r.contexts.get(home.sessionId) === home)
		r.contexts.delete(home.sessionId);
};

/** Takes the tab off the list and ends its viewers' streams. */
const unlist = (r: Registry, tabId: BrowserTabId) => {
	const tab = r.tabs.get(tabId);
	r.tabs.delete(tabId);
	if (tab !== undefined) Deferred.doneUnsafe(tab.gone, Effect.void);
};

const discard = (r: Registry, home: SessionContext) => {
	home.closed = true;
	for (const tabId of home.tabIds) unlist(r, tabId);
	home.tabIds.clear();
	forget(r, home);
};

const markCrashed = (r: Registry, home: SessionContext) =>
	Effect.suspend(() => {
		home.crashed = true;
		forget(r, home);
		for (const tabId of home.tabIds) {
			patch(r, tabId, { crashed: true, loading: false });
			r.run(announce(r, tabId));
		}
		return publish(r);
	});

// Leased in a child of the session's Owner Scope, so removing or detaching the
// session discards it, and closing it detaches it.
const openContext = (r: Registry, sessionId: string) =>
	Effect.gen(function* () {
		const owner = yield* r.owners.sessionScope(sessionId);
		const scope = yield* owner.acquire<Scope.Closeable, never, never>(
			Effect.flatMap(Effect.scope, (parent) => Scope.fork(parent)),
		);
		const home = yield* Effect.gen(function* () {
			const lease = yield* leaseSessionBrowserContext(sessionId).pipe(
				Effect.provideContext(r.leasing),
			);
			const home: SessionContext = {
				sessionId,
				scope,
				context: lease.context,
				tabIds: new Set(),
				refusals: yield* lease.refusals,
				recent: { seen: 0, byEndpoint: new Map() },
				started: new WeakMap(),
				signIns: new Map(),
				closed: false,
				crashed: false,
			};
			lease.context.on("request", (request) => {
				if (pageNavigation(request)) r.run(navigationStarted(home, request));
			});
			lease.context.on("requestfailed", (request) =>
				r.run(navigationFailed(r, home, request)),
			);
			// Every frame of every page, popups included, reports focus moving
			// and select menus opening. The bindings return nothing: Playwright
			// sends a binding's result back to the page, and a fiber can't cross.
			yield* Effect.tryPromise(() =>
				Promise.all([
					lease.context.exposeBinding(FOCUS_BINDING, ({ page }) => {
						r.run(focusMoved(r, page));
					}),
					lease.context.addInitScript(WATCH_FOCUS),
					lease.context.exposeBinding(SELECT_BINDING, ({ page, frame }) => {
						r.run(selectOpened(r, page, frame));
					}),
					lease.context.addInitScript(WATCH_SELECTS),
					lease.context.exposeBinding(
						FIELDS_BINDING,
						({ page }, rects: unknown) => {
							r.run(fieldsShown(r, page, rects));
						},
					),
					lease.context.addInitScript(WATCH_FIELDS),
				]),
			).pipe(Effect.catch(() => unavailable(CLOSED_WHILE_OPENING)));
			// Runs before the lease closes the context: its tabs leave the list first.
			yield* Effect.addFinalizer(() =>
				Effect.suspend(() => {
					discard(r, home);
					return publish(r);
				}),
			);
			yield* Effect.forkScoped(
				lease.crashed.pipe(Effect.andThen(markCrashed(r, home))),
			);
			const refusals = yield* lease.refusals;
			yield* Effect.forkScoped(
				PubSub.take(refusals).pipe(
					Effect.flatMap((refusal) =>
						Effect.sync(() => noteRefusal(r, home, refusal)),
					),
					Effect.forever,
				),
			);
			return home;
		}).pipe(
			Scope.provide(scope),
			Effect.onError(() => Scope.close(scope, Exit.void)),
		);
		r.contexts.set(sessionId, home);
		return home;
	}).pipe(
		Effect.catchTags({
			OwnerScopeClosedError: () => unavailable("The session is closed."),
			OwnerScopeProvenanceError: () =>
				unavailable(`Unknown session: ${sessionId}`),
			OwnerScopeProjectNotRegisteredError: () =>
				unavailable("The session's project is not open."),
			SessionDirectoryReadError: (error) => unavailable(error.message),
			PageBrowserInstalling: (error) => unavailable(error.reason),
			PageBrowserUnavailable: (error) => unavailable(error.reason),
			PageBrowserCrashed: () =>
				unavailable("The browser crashed while the tab opened; try again."),
		}),
	);

const contextFor = (r: Registry, sessionId: string) =>
	Effect.suspend(() => {
		const home = r.contexts.get(sessionId);
		return home === undefined
			? openContext(r, sessionId)
			: Effect.succeed(home);
	});

const closeIfEmpty = (home: SessionContext) =>
	Effect.suspend(() =>
		home.tabIds.size === 0 ? Scope.close(home.scope, Exit.void) : Effect.void,
	);

/** A page in a context that is still up; a context the open itself made closes again. */
const newPage = (home: SessionContext) =>
	Effect.tryPromise(() => home.context.newPage()).pipe(
		Effect.filterOrFail(() => !(home.closed || home.crashed)),
		Effect.catch(() =>
			Effect.andThen(closeIfEmpty(home), unavailable(CLOSED_WHILE_OPENING)),
		),
	);

const projectOf = (directory: SessionDirectory["Service"], sessionId: string) =>
	directory.projectOf(sessionId).pipe(
		Effect.mapError(
			(error) => new BrowserTabUnavailable({ reason: error.message }),
		),
		Effect.flatMap(
			Option.match({
				onNone: () => unavailable(`Unknown session: ${sessionId}`),
				onSome: Effect.succeed,
			}),
		),
	);

const urlOf = (target: BrowserOpenTarget) =>
	target._tag === "url" ? target.url : `http://localhost:${target.port}/`;

// The agent's opens start a Page Visit; yours don't.
const visitFor = (by: BrowserDriver) =>
	by === "agent" ? PageVisitId.make(`visit-${randomUUID()}`) : null;

// Uninterruptible once it holds the lock, so a caller that goes away mid-open
// leaves no page or context the registry doesn't track.
const openTab = (
	r: Registry,
	directory: SessionDirectory["Service"],
	sessionId: string,
	target: BrowserOpenTarget,
	by: BrowserDriver,
) =>
	r.lock.withPermits(1)(
		Effect.uninterruptible(
			Effect.gen(function* () {
				const projectSlug = yield* projectOf(directory, sessionId);
				yield* ensureRoom(r, sessionId);
				const home = yield* contextFor(r, sessionId);
				const page = yield* newPage(home);
				const url = urlOf(target);
				return yield* addTab(
					r,
					home,
					page,
					{
						projectSlug,
						driver: by,
						visitId: visitFor(by),
						url,
						yours: yoursUnder(by, { sentUrl: url, landed: null }),
					},
					() => page.goto(url),
				);
			}),
		),
	);

const removeTab = (r: Registry, tabId: BrowserTabId) =>
	Effect.flatMap(tabOf(r, tabId), (tab) =>
		Effect.suspend(() => {
			unlist(r, tabId);
			tab.home.tabIds.delete(tabId);
			return Effect.andThen(
				publish(r),
				tab.home.tabIds.size === 0
					? Scope.close(tab.home.scope, Exit.void)
					: Effect.promise(() => tab.page.close().catch(() => {})),
			);
		}),
	);

const agentClosesUserTab = (by: BrowserDriver, tab: Tab) =>
	by === "agent" && tab.entry.driver === "user";

const closeTab = (r: Registry, tabId: BrowserTabId, by: BrowserDriver) =>
	r.lock.withPermits(1)(
		Effect.flatMap(
			tabOf(r, tabId),
			(tab): Effect.Effect<void, BrowserTabGone | BrowserTabUserDriving> =>
				agentClosesUserTab(by, tab)
					? Effect.fail(
							new BrowserTabUserDriving({
								tabId,
								outcome: "it was not closed",
							}),
						)
					: removeTab(r, tabId),
		),
	);

const markUsed = (r: Registry, tabId: BrowserTabId) =>
	Effect.flatMap(tabOf(r, tabId), (tab) =>
		Effect.map(Clock.currentTimeMillis, (now) => {
			tab.lastUsed = now;
		}),
	);

// Once the agent has driven a tab, it is never yours alone again.
const yoursUnder = (driver: BrowserDriver, yours: Yours | null) =>
	driver === "agent" ? null : yours;

// The epoch check and the switch are one synchronous step, so of two switches
// naming the same epoch only the first lands.
const setDriver = (
	r: Registry,
	tabId: BrowserTabId,
	driver: BrowserDriver,
	epoch: number,
) =>
	Effect.flatMap(
		tabOf(r, tabId),
		(tab): Effect.Effect<void, BrowserTabGone | BrowserDriverStale> => {
			if (epoch !== tab.entry.driverEpoch)
				return Effect.fail(new BrowserDriverStale({ tabId }));
			tab.entry = {
				...tab.entry,
				yours: yoursUnder(driver, tab.entry.yours),
				driver,
				driverEpoch: epoch + 1,
			};
			// The new Driver may change the select, so an open menu would go stale.
			closeSelect(tab);
			broadcast(tab, driverOf(tab.entry));
			return Effect.andThen(markUsed(r, tabId), publish(r));
		},
	);

const driverOf = (entry: BrowserTabEntry): BrowserStreamDown => ({
	_tag: "driver",
	driver: entry.driver,
	epoch: entry.driverEpoch,
});

/**
 * Restarts the tab's screencast. Chromium refuses one while a new page is still
 * swapping in, so a refused cast counts as none and the next adaptAll asks again.
 */
const startCast = (tab: Tab) =>
	Effect.ignore(
		withCdp(tab, (cdp) =>
			recast(cdp, tab.screencast).catch(() => {
				tab.screencast = undefined;
			}),
		),
	);

/** Runs one screencast while the tab has viewers, sized for who watches. */
const recastFor = (tab: Tab) =>
	tab.screen.withPermits(1)(
		Effect.suspend(() => {
			const cast = screencastFor(
				[...tab.viewers].map((viewer) => viewer.kind),
				tab.quality,
				tab.tier,
				tab.page.viewportSize(),
			);
			if (Equal.equals(cast, tab.screencast)) return Effect.void;
			tab.screencast = cast;
			return startCast(tab);
		}),
	);

/** Steps each tab's quality by how its viewers kept up, recasting on a step. */
const adaptAll = (r: Registry) =>
	Effect.suspend(() =>
		Effect.forEach(
			[...r.tabs.values()],
			(tab) => {
				tab.quality = adaptQuality(
					tab.quality,
					[...tab.viewers].map((viewer) => viewer.tally()),
				);
				return recastFor(tab);
			},
			{ discard: true },
		),
	);

/** Fails while a dialog holds the tab's page. */
const unheld = (tab: Tab) =>
	Effect.suspend(() =>
		tab.entry.dialog === undefined
			? Effect.void
			: Effect.fail(
					new BrowserTabDialogPending({
						tabId: tab.entry.tabId,
						kind: tab.entry.dialog.kind,
					}),
				),
	);

/** Fails once a dialog holds the tab's page. */
const dialogShown = (r: Registry, tab: Tab) =>
	SubscriptionRef.changes(r.list).pipe(Stream.runForEach(() => unheld(tab)));

// A dialog holds the page, and input, size and colour scheme changes wait behind it.
// The caller waits until its change lands or a dialog shows; it lands once the
// dialog is answered, which the caller may be the one to do.
const onPage = (r: Registry, tab: Tab, change: Effect.Effect<void>) =>
	Effect.gen(function* () {
		const landed = yield* Deferred.make<void>();
		r.run(
			tab.changes
				.withPermits(1)(change)
				.pipe(Effect.ensuring(Deferred.done(landed, Exit.void))),
		);
		yield* Effect.raceFirst(
			Deferred.await(landed),
			Effect.ignore(dialogShown(r, tab)),
		);
	});

const applyAppearance = (r: Registry, tab: Tab) =>
	onPage(
		r,
		tab,
		Effect.ignore(
			Effect.tryPromise(() =>
				tab.page.emulateMedia({
					colorScheme: colorSchemeFor(tab.entry.appearance, tab.theme),
				}),
			),
		),
	);

const applyViewport = (r: Registry, tab: Tab) =>
	Effect.suspend(() => {
		const size = viewportSize(tab.entry.viewport, tab.fill);
		return size === undefined
			? Effect.void
			: onPage(
					r,
					tab,
					Effect.ignore(
						Effect.tryPromise(() => tab.page.setViewportSize(size)),
					).pipe(
						Effect.andThen(
							Effect.sync(() => {
								tab.epoch += 1;
								tab.region = Option.none();
							}),
						),
						Effect.andThen(castAgain(tab)),
						// Forked: a dialog holds the read, and the change must not wait on it.
						Effect.andThen(
							Effect.sync(() => {
								r.run(mapScroll(r, tab));
							}),
						),
					),
				);
	});

/** Restarts the screencast, whose frame at a new size Chromium otherwise holds until the page repaints. */
const castAgain = (tab: Tab) => tab.screen.withPermits(1)(startCast(tab));

/** Why `by`, who does not drive the tab, was refused; `outcome` says what the agent's call did not do. */
const notDriving = (tab: Tab, by: BrowserDriver, outcome: string) =>
	by === "agent"
		? new BrowserTabUserDriving({ tabId: tab.entry.tabId, outcome })
		: new BrowserTabAgentDrives({ tabId: tab.entry.tabId });

const userTab = (r: Registry, tabId: BrowserTabId) =>
	Effect.filterOrFail(
		liveTab(r, tabId),
		(tab) => tab.entry.driver === "user",
		() => new BrowserTabAgentDrives({ tabId }),
	);

/** Input counts only while you drive. */
const whenUserDrives = (tab: Tab, effect: Effect.Effect<void>) =>
	Effect.suspend(() => (tab.entry.driver === "user" ? effect : Effect.void));

// Your scroll moves the page even where its frames can't say so, inside a
// scrolling panel. It counts as the wheel comes, since a busy page takes each
// one so late that their motion would never add up, and again once the page
// has it, so the tab only settles after the last one lands.
const userScrolled = (tab: Tab) => {
	if (tab.entry.driver === "user") Queue.offerUnsafe(tab.moves, undefined);
};

// A pointer up may have focused a field, or focused none.
const focusAfter = (
	r: Registry,
	tab: Tab,
	input: Extract<BrowserStreamUp, { _tag: "pointer" }>,
) => (input.kind === "up" ? reportFocus(r, tab.entry.tabId) : Effect.void);

const fillTo = (
	r: Registry,
	tab: Tab,
	size: { width: number; height: number },
) =>
	Effect.suspend(() => {
		tab.fill = size;
		return tab.entry.viewport._tag === "fill"
			? applyViewport(r, tab)
			: Effect.void;
	});

const receive = (
	r: Registry,
	tab: Tab,
	viewer: ViewerSlots,
	message: BrowserTabInput,
): Effect.Effect<void> => {
	const input = (event: PageInput) =>
		whenUserDrives(
			tab,
			Effect.ignore(
				withCdp(tab, (cdp) =>
					applyInput(tab.page, cdp, tab.held, tab.place.zoom, event),
				),
			),
		);
	// A click that opens a dialog must not hold up your answer to it.
	const apply = (event: PageInput) => onPage(r, tab, input(event));
	return Match.valueTags(message, {
		pointer: (event) =>
			onPage(r, tab, Effect.andThen(input(event), focusAfter(r, tab, event))),
		wheel: (event) =>
			Effect.andThen(
				apply(event),
				Effect.sync(() => userScrolled(tab)),
			),
		pinch: apply,
		key: apply,
		text: apply,
		composition: apply,
		paste: apply,
		selectChoice: (choice) =>
			onPage(r, tab, whenUserDrives(tab, chooseFromMenu(tab, choice))),
		// Refused unless you drive, like the agent's answer.
		dialogAnswer: ({ _tag, ...answer }) =>
			Effect.ignore(answerDialog(r, tab.entry.tabId, answer, "user")),
		viewerTheme: ({ theme }) =>
			Effect.suspend(() => {
				tab.theme = theme;
				return applyAppearance(r, tab);
			}),
		viewerSize: ({ width, height }) =>
			Effect.suspend(() => {
				if (viewer.kind !== "full") return Effect.void;
				tab.sizes.delete(viewer);
				tab.sizes.set(viewer, { width, height });
				return fillTo(r, tab, { width, height });
			}),
	});
};

/** A leaving full viewer whose size Fill had hands Fill back to the one that reported before it. */
const forgetSize = (r: Registry, tab: Tab, viewer: ViewerSlots) =>
	Effect.suspend(() => {
		const handBack =
			[...tab.sizes.keys()].at(-1) === viewer
				? [...tab.sizes.values()].slice(-2, -1)
				: [];
		tab.sizes.delete(viewer);
		return Effect.forEach(handBack, (size) => fillTo(r, tab, size));
	});

const attach = (r: Registry, tabId: BrowserTabId, kind: BrowserViewerKind) =>
	Effect.gen(function* () {
		const tab = yield* liveTab(r, tabId);
		const viewer = yield* makeViewerSlots(kind, yield* makeFrameEncoder);
		yield* Effect.acquireRelease(
			Effect.sync(() => {
				tab.viewers.add(viewer);
				for (const message of tab.latest.values()) viewer.deliver(message);
				viewer.deliver(driverOf(tab.entry));
			}),
			// Leaving counts as use, so the idle clock starts from here.
			() =>
				Effect.suspend(() => {
					tab.viewers.delete(viewer);
					return Effect.all([
						Effect.ignore(markUsed(r, tabId)),
						recastFor(tab),
						forgetSize(r, tab, viewer),
					]);
				}),
		);
		yield* Effect.ignore(markUsed(r, tabId));
		yield* recastFor(tab);
		r.run(Effect.andThen(announce(r, tabId), reportFocus(r, tabId)));
		return {
			down: viewer.down,
			gone: Deferred.await(tab.gone),
			send: (message: BrowserTabInput) => receive(r, tab, viewer, message),
			scrolled: () => userScrolled(tab),
			// Reading the selection changes nothing, so it needs no driver.
			copy: Effect.tryPromise(() => selectedText(tab.page)).pipe(
				Effect.orElseSucceed(() => ""),
			),
			ack: viewer.ack,
			drawn: viewer.drawn,
			wantStats: viewer.wantStats,
			decodes: viewer.decodes,
			keyframe: viewer.keyframe,
		};
	});

const go = (
	page: Page,
	navigation: BrowserNavigation,
	options: { readonly timeout?: number } = {},
) => {
	const goTo = (target: BrowserOpenTarget) => page.goto(urlOf(target), options);
	return Match.valueTags(navigation, {
		url: goTo,
		server: goTo,
		back: () => page.goBack(options),
		forward: () => page.goForward(options),
		reload: () => page.reload(options),
	});
};

// The Driver is read once the action holds the tab, so an action queued
// behind another sees a switch made while it waited. Playwright can't take
// back an action it has begun, so one whose caller stops or gives up still
// holds the tab until it settles, and the next waits for it; one still
// queued is dropped.
const act = <A, E>(
	r: Registry,
	tabId: BrowserTabId,
	run: (page: Page) => Effect.Effect<A, E>,
) =>
	Effect.flatMap(tabOf(r, tabId), (tab) =>
		Effect.flatMap(
			Effect.sync(() =>
				r.run(
					tab.agent.withPermits(1)(
						Effect.uninterruptible(
							liveTab(r, tabId).pipe(
								Effect.filterOrFail(
									(live) => live.entry.driver === "agent",
									() =>
										new BrowserTabUserDriving({
											tabId,
											outcome: "the action did not run",
										}),
								),
								Effect.tap(unheld),
								Effect.tap(() => markUsed(r, tabId)),
								Effect.flatMap((live) => run(live.page)),
							),
						),
					),
				),
			),
			// The page waits on an open dialog, so its caller hears of it then. An action
			// still queued is dropped with it; one under way is uninterruptible and finishes.
			(held) =>
				Effect.raceFirst(
					Fiber.join(held),
					Effect.andThen(dialogShown(r, tab), Effect.never),
				).pipe(
					Effect.ensuring(Effect.sync(() => r.run(Fiber.interrupt(held)))),
				),
		),
	);

// The visit starts before the page loads, so a failed load still ends the
// last one; the tab shows wherever the page got to.
const visit = (
	r: Registry,
	tabId: BrowserTabId,
	navigation: BrowserNavigation,
) =>
	act(r, tabId, (page) =>
		Effect.gen(function* () {
			yield* update(r, tabId, { visitId: visitFor("agent"), loading: true });
			const loaded = yield* Effect.exit(
				Effect.tryPromise({
					try: () =>
						go(page, navigation, { timeout: BROWSER_ACTION_TIMEOUT_MS }),
					catch: (cause) =>
						new BrowserTabNavigationFailed({
							reason: cause instanceof Error ? cause.message : String(cause),
						}),
				}),
			);
			yield* refresh(r, tabId, page);
			yield* loaded;
			return (yield* tabOf(r, tabId)).entry;
		}),
	);

const pointAt = (
	r: Registry,
	tabId: BrowserTabId,
	point: { readonly x: number; readonly y: number },
) =>
	Effect.map(tabOf(r, tabId), (tab) =>
		broadcast(tab, { _tag: "agentPointer", ...point }),
	);

const sentTo = (entry: BrowserTabEntry, navigation: BrowserNavigation) => {
	const sent = (target: BrowserOpenTarget) =>
		changeYours(entry, () => ({ sentUrl: urlOf(target), landed: null }));
	const moved = () => entry.yours;
	return Match.valueTags(navigation, {
		url: sent,
		server: sent,
		back: moved,
		forward: moved,
		reload: moved,
	});
};

// Runs on after the call returns; the stream and the tab list report how it goes.
const navigate = (
	r: Registry,
	tabId: BrowserTabId,
	navigation: BrowserNavigation,
) =>
	Effect.gen(function* () {
		const tab = yield* userTab(r, tabId);
		yield* markUsed(r, tabId);
		// Chromium cannot leave a page whose dialog is open, so leaving dismisses it.
		if (tab.dialog !== undefined)
			yield* Effect.ignore(answerDialog(r, tabId, { accept: false }, "user"));
		yield* update(r, tabId, {
			loading: true,
			yours: sentTo(tab.entry, navigation),
		});
		// A failed navigation reports itself, and the page may still show the
		// URL it failed to leave.
		r.run(
			Effect.tryPromise(() => go(tab.page, navigation)).pipe(
				Effect.andThen(refresh(r, tabId, tab.page)),
				Effect.catch(() => update(r, tabId, { loading: false })),
			),
		);
	});

const setViewport = (
	r: Registry,
	tabId: BrowserTabId,
	viewport: BrowserViewport,
	by: BrowserDriver,
) =>
	Effect.gen(function* () {
		const tab = yield* Effect.filterOrFail(
			liveTab(r, tabId),
			(tab) => tab.entry.driver === by,
			(tab) => notDriving(tab, by, "the viewport did not change"),
		);
		yield* markUsed(r, tabId);
		yield* update(r, tabId, { viewport });
		yield* applyViewport(r, tab);
	});

const setAppearance = (
	r: Registry,
	tabId: BrowserTabId,
	appearance: BrowserTabAppearance,
	by: BrowserDriver,
) =>
	Effect.gen(function* () {
		// You set it from the menu whoever drives; the agent only while it drives.
		const tab = yield* Effect.filterOrFail(
			liveTab(r, tabId),
			(tab) => by === "user" || tab.entry.driver === "agent",
			() =>
				new BrowserTabUserDriving({
					tabId,
					outcome: "the appearance did not change",
				}),
		);
		yield* update(r, tabId, { appearance });
		yield* applyAppearance(r, tab);
	});

/** The tab's open dialog, if `dialogId` names it or names none; else it was answered. */
const dialogNamed = (tab: Tab, dialogId: string | undefined) =>
	Effect.mapError(
		Effect.fromOption(
			Option.filter(
				Option.fromNullishOr(tab.dialog),
				(dialog) =>
					dialogId === undefined || dialog.shown.dialogId === dialogId,
			),
		),
		() => new BrowserDialogAnswered({ tabId: tab.entry.tabId }),
	);

/** A sign-in is accepted only with credentials. */
const answerFits = (dialog: OpenDialog, answer: DialogAnswer) =>
	!signsIn(dialog, answer) || answer.signIn !== undefined;

const signsIn = (dialog: OpenDialog, answer: DialogAnswer) =>
	answer.accept && dialog.shown.kind === "httpAuth";

// Checking the dialog is still open and clearing it are one synchronous step,
// so of two answers only the first reaches the page; the later one is told so.
const takeDialog = (r: Registry, tab: Tab, dialog: OpenDialog) =>
	Effect.suspend(() => {
		if (tab.dialog !== dialog)
			return Effect.fail(new BrowserDialogAnswered({ tabId: tab.entry.tabId }));
		tab.dialog = undefined;
		return clearDialog(r, tab);
	});

const answerDialog = (
	r: Registry,
	tabId: BrowserTabId,
	answer: DialogAnswer & { readonly dialogId?: string },
	by: BrowserDriver,
) =>
	Effect.gen(function* () {
		const tab = yield* liveTab(r, tabId);
		const dialog = yield* dialogNamed(tab, answer.dialogId).pipe(
			Effect.filterOrFail(
				() => tab.entry.driver === by,
				() => notDriving(tab, by, "the dialog was not answered"),
			),
			Effect.filterOrFail(
				(dialog) => answerFits(dialog, answer),
				() => new BrowserSignInDismissOnly({ tabId }),
			),
		);
		yield* takeDialog(r, tab, dialog);
		// A page that navigated or closed meanwhile took its dialog with it.
		yield* Effect.ignore(Effect.tryPromise(() => dialog.answer(answer)));
		return dialog.shown;
	});

// Each tab's idle time is read just before it closes, so a tab used while the
// reaper waited for the lock stays. A watched tab is never idle.
const reapIdle = (r: Registry, idleCloseMs: number) =>
	r.lock.withPermits(1)(
		Effect.flatMap(Clock.currentTimeMillis, (now) =>
			Effect.forEach(
				[...r.tabs.keys()],
				(tabId) =>
					tabOf(r, tabId).pipe(
						Effect.filterOrFail(
							(tab) =>
								tab.viewers.size === 0 && now - tab.lastUsed >= idleCloseMs,
						),
						Effect.andThen(removeTab(r, tabId)),
						Effect.ignore,
					),
				{ discard: true },
			),
		),
	);

export const makeBrowserTabsLive = (
	options: { readonly idleCloseMs?: number | undefined } = {},
) =>
	Layer.effect(
		BrowserTabs,
		Effect.gen(function* () {
			const directory = yield* SessionDirectory;
			const idleCloseMs = options.idleCloseMs ?? BROWSER_TAB_IDLE_CLOSE_MS;
			const r: Registry = {
				tabs: new Map(),
				contexts: new Map(),
				lock: yield* Semaphore.make(1),
				list: yield* SubscriptionRef.make<readonly BrowserTabEntry[]>([]),
				run: yield* FiberSet.makeRuntime<never>(),
				// Only these: the layer's whole context would carry its Scope, and
				// leases would outlive their session.
				leasing: Context.make(PageBrowser, yield* PageBrowser).pipe(
					Context.add(SessionActivityTag, yield* SessionActivityTag),
					Context.add(DaemonSettings, yield* DaemonSettings),
				),
				owners: yield* OwnerScopes,
			};
			yield* Effect.forkScoped(
				reapIdle(r, idleCloseMs).pipe(
					Effect.repeat(Schedule.spaced(Math.max(idleCloseMs / 10, 100))),
				),
			);
			yield* Effect.forkScoped(
				adaptAll(r).pipe(Effect.repeat(Schedule.spaced(ADAPT_MS))),
			);
			// Before the Page Browser stops, so each context closes while it still can.
			yield* Effect.addFinalizer(() =>
				r.lock.withPermits(1)(
					Effect.forEach(
						new Set([...r.tabs.values()].map((tab) => tab.home)),
						(home) => Scope.close(home.scope, Exit.void),
					),
				),
			);
			return BrowserTabs.of({
				open: ({ sessionId, target, by }) =>
					openTab(r, directory, sessionId, target, by),
				close: (tabId, by) => closeTab(r, tabId, by),
				setDriver: (tabId, driver, epoch) => setDriver(r, tabId, driver, epoch),
				markUsed: (tabId) => markUsed(r, tabId),
				page: (tabId) => Effect.map(liveTab(r, tabId), (tab) => tab.page),
				attach: (tabId, viewer) => attach(r, tabId, viewer),
				act: (tabId, run) => act(r, tabId, run),
				visit: (tabId, navigation) => visit(r, tabId, navigation),
				pointAt: (tabId, point) => pointAt(r, tabId, point),
				navigate: (tabId, navigation) => navigate(r, tabId, navigation),
				setViewport: (tabId, viewport, by) =>
					setViewport(r, tabId, viewport, by),
				setAppearance: (tabId, appearance, by) =>
					setAppearance(r, tabId, appearance, by),
				answerDialog: (tabId, answer, by) => answerDialog(r, tabId, answer, by),
				diagnostics: (tabId) => takeDiagnostics(r, tabId),
				list: SubscriptionRef.changes(r.list),
			});
		}),
	);
