import { randomUUID } from "node:crypto";
import {
	Array as Arr,
	Clock,
	Context,
	Effect,
	Exit,
	FiberSet,
	Layer,
	Option,
	Schedule,
	Scope,
	Semaphore,
	SubscriptionRef,
} from "effect";
import type { BrowserContext, Page } from "playwright-core";
import {
	type BrowserDriver,
	type BrowserOpenTarget,
	type BrowserTabEntry,
	BrowserTabId,
	PageVisitId,
} from "../../../contracts/browser.js";
import {
	BROWSER_TAB_IDLE_CLOSE_MS,
	BROWSER_TABS_MAX,
	BROWSER_TABS_PER_SESSION_MAX,
} from "../../../contracts/page-constants.js";
import {
	BrowserDriverStale,
	BrowserTabCrashed,
	BrowserTabDaemonFull,
	BrowserTabGone,
	BrowserTabSessionFull,
	BrowserTabs,
	BrowserTabUnavailable,
} from "../Services/browser-tabs.js";
import { DaemonConfigRefTag } from "../Services/daemon-config-ref.js";
import { OwnerScopes } from "../Services/owner-scopes.js";
import { PageBrowser } from "../Services/page-browser.js";
import { SessionActivityTag } from "../Services/session-activity.js";
import { SessionDirectory } from "../Services/session-directory.js";
import { leaseSessionBrowserContext } from "../Services/session-network-policy.js";

/** One Session Browser Context. A crash leaves it listed under its tabs but no longer reused. */
interface SessionContext {
	readonly sessionId: string;
	readonly scope: Scope.Closeable;
	readonly context: BrowserContext;
	readonly tabIds: Set<BrowserTabId>;
	closed: boolean;
	crashed: boolean;
}

interface Tab {
	entry: BrowserTabEntry;
	readonly page: Page;
	readonly home: SessionContext;
	lastUsed: number;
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
	// Runs Playwright's event callbacks until the layer closes.
	readonly run: (effect: Effect.Effect<void>) => unknown;
	// What leasing a context under the session network policy reads.
	readonly leasing: Context.Context<
		PageBrowser | SessionActivityTag | DaemonConfigRefTag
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
		return publish(r);
	});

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

const unavailable = (reason: string) =>
	Effect.fail(new BrowserTabUnavailable({ reason }));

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
			update(r, tabId, { title, url: page.url(), loading: false }),
		),
		Effect.catch(() => update(r, tabId, { loading: false })),
	);

const addTab = (
	r: Registry,
	home: SessionContext,
	page: Page,
	entry: Pick<BrowserTabEntry, "projectSlug" | "driver" | "visitId" | "url">,
	settle: () => Promise<unknown>,
) =>
	Effect.gen(function* () {
		const tabId = BrowserTabId.make(`tab-${randomUUID()}`);
		const opened: BrowserTabEntry = {
			...entry,
			tabId,
			sessionId: home.sessionId,
			title: "",
			loading: true,
			crashed: false,
			driverEpoch: 0,
			appearance: "page",
			viewport: { _tag: "fill" },
		};
		r.tabs.set(tabId, {
			entry: opened,
			page,
			home,
			lastUsed: yield* Clock.currentTimeMillis,
		});
		home.tabIds.add(tabId);
		page.on("popup", (popup) => r.run(adopt(r, tabId, popup)));
		page.on("framenavigated", (frame) => {
			if (frame === page.mainFrame())
				r.run(update(r, tabId, { url: frame.url() }));
		});
		page.on("load", () => r.run(refresh(r, tabId, page)));
		page.on("close", () => r.run(dropSelfClosed(r, tabId, page)));
		r.run(
			Effect.promise(() => settle().catch(() => {})).pipe(
				Effect.andThen(refresh(r, tabId, page)),
			),
		);
		yield* publish(r);
		return opened;
	});

// A page that closed itself (window.close) leaves the list. Asking its context
// for cookies fails once the context closed or Chromium died, so a closed or
// crashed context's tabs stay as they are.
const dropSelfClosed = (r: Registry, tabId: BrowserTabId, page: Page) =>
	Effect.tryPromise(() => page.context().cookies()).pipe(
		Effect.andThen(closeTab(r, tabId)),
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

const discard = (r: Registry, home: SessionContext) => {
	home.closed = true;
	for (const tabId of home.tabIds) r.tabs.delete(tabId);
	home.tabIds.clear();
	forget(r, home);
};

const markCrashed = (r: Registry, home: SessionContext) =>
	Effect.suspend(() => {
		home.crashed = true;
		forget(r, home);
		for (const tabId of home.tabIds)
			patch(r, tabId, { crashed: true, loading: false });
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
				closed: false,
				crashed: false,
			};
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
			Effect.andThen(
				closeIfEmpty(home),
				unavailable(
					"The session's browser closed while the tab opened; try again.",
				),
			),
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
					{ projectSlug, driver: by, visitId: visitFor(by), url },
					() => page.goto(url),
				);
			}),
		),
	);

const removeTab = (r: Registry, tabId: BrowserTabId) =>
	Effect.flatMap(tabOf(r, tabId), (tab) =>
		Effect.suspend(() => {
			r.tabs.delete(tabId);
			tab.home.tabIds.delete(tabId);
			return Effect.andThen(
				publish(r),
				tab.home.tabIds.size === 0
					? Scope.close(tab.home.scope, Exit.void)
					: Effect.promise(() => tab.page.close().catch(() => {})),
			);
		}),
	);

const closeTab = (r: Registry, tabId: BrowserTabId) =>
	r.lock.withPermits(1)(removeTab(r, tabId));

const markUsed = (r: Registry, tabId: BrowserTabId) =>
	Effect.flatMap(tabOf(r, tabId), (tab) =>
		Effect.map(Clock.currentTimeMillis, (now) => {
			tab.lastUsed = now;
		}),
	);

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
			tab.entry = { ...tab.entry, driver, driverEpoch: epoch + 1 };
			return Effect.andThen(markUsed(r, tabId), publish(r));
		},
	);

// Each tab's idle time is read just before it closes, so a tab used while the
// reaper waited for the lock stays.
const reapIdle = (r: Registry, idleCloseMs: number) =>
	r.lock.withPermits(1)(
		Effect.flatMap(Clock.currentTimeMillis, (now) =>
			Effect.forEach(
				[...r.tabs.keys()],
				(tabId) =>
					tabOf(r, tabId).pipe(
						Effect.filterOrFail((tab) => now - tab.lastUsed >= idleCloseMs),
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
					Context.add(DaemonConfigRefTag, yield* DaemonConfigRefTag),
				),
				owners: yield* OwnerScopes,
			};
			yield* Effect.forkScoped(
				reapIdle(r, idleCloseMs).pipe(
					Effect.repeat(Schedule.spaced(Math.max(idleCloseMs / 10, 100))),
				),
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
				close: (tabId) => closeTab(r, tabId),
				setDriver: (tabId, driver, epoch) => setDriver(r, tabId, driver, epoch),
				markUsed: (tabId) => markUsed(r, tabId),
				page: (tabId) => Effect.map(liveTab(r, tabId), (tab) => tab.page),
				list: SubscriptionRef.changes(r.list),
			});
		}),
	);
