// ─── Browser Tabs ───────────────────────────────────────────────────────────
// Every Browser Tab in the daemon. A session's tabs share one Session Browser
// Context, leased from the Page Browser in the session's Owner Scope and
// discarded with its last tab, so removing or detaching the session closes
// them. Tabs live in memory only: a daemon restart loses every one.

import { Context, Data, type Effect, type Stream } from "effect";
import type { Page } from "playwright-core";
import type {
	BrowserDriver,
	BrowserOpenTarget,
	BrowserTabEntry,
	BrowserTabId,
} from "../../../contracts/browser.js";
import {
	BROWSER_TABS_MAX,
	BROWSER_TABS_PER_SESSION_MAX,
} from "../../../contracts/page-constants.js";

export class BrowserTabSessionFull extends Data.TaggedError(
	"BrowserTabSessionFull",
)<{ readonly sessionId: string }> {
	get message(): string {
		return `This session already has ${BROWSER_TABS_PER_SESSION_MAX} tabs open; close one first.`;
	}
}

export class BrowserTabDaemonFull extends Data.TaggedError(
	"BrowserTabDaemonFull",
) {
	get message(): string {
		return `Conduit already has ${BROWSER_TABS_MAX} tabs open; close one first.`;
	}
}

/** The tab could not be opened: the session is unknown or closed, or the Page Browser is not ready. */
export class BrowserTabUnavailable extends Data.TaggedError(
	"BrowserTabUnavailable",
)<{ readonly reason: string }> {
	get message(): string {
		return this.reason;
	}
}

/** Closed, reaped, or lost when the daemon restarted. */
export class BrowserTabGone extends Data.TaggedError("BrowserTabGone")<{
	readonly tabId: string;
}> {
	get message(): string {
		return `Browser tab ${this.tabId} is gone; open it again.`;
	}
}

export class BrowserTabCrashed extends Data.TaggedError("BrowserTabCrashed")<{
	readonly tabId: string;
}> {
	get message(): string {
		return `Browser tab ${this.tabId} crashed; close it and open it again.`;
	}
}

/** Someone switched the Driver first: the epoch sent is no longer the tab's. */
export class BrowserDriverStale extends Data.TaggedError("BrowserDriverStale")<{
	readonly tabId: string;
}> {
	get message(): string {
		return "Someone else switched who drives this tab first.";
	}
}

export interface BrowserTabsShape {
	/**
	 * Opens a tab in the session's context. Whoever opens it drives it, and an
	 * agent's open starts a Page Visit.
	 */
	readonly open: (input: {
		readonly sessionId: string;
		readonly target: BrowserOpenTarget;
		readonly by: BrowserDriver;
	}) => Effect.Effect<
		BrowserTabEntry,
		BrowserTabSessionFull | BrowserTabDaemonFull | BrowserTabUnavailable
	>;
	/** Closing a session's last tab discards its context. */
	readonly close: (tabId: BrowserTabId) => Effect.Effect<void, BrowserTabGone>;
	/** Refused unless `epoch` is the tab's current Driver epoch; an accepted switch bumps it. */
	readonly setDriver: (
		tabId: BrowserTabId,
		driver: BrowserDriver,
		epoch: number,
	) => Effect.Effect<void, BrowserTabGone | BrowserDriverStale>;
	/** Tool calls, viewers and input: the idle clock's only input. */
	readonly markUsed: (
		tabId: BrowserTabId,
	) => Effect.Effect<void, BrowserTabGone>;
	readonly page: (
		tabId: BrowserTabId,
	) => Effect.Effect<Page, BrowserTabGone | BrowserTabCrashed>;
	/** Every tab, grouped by session: the current list, then the list after each change. */
	readonly list: Stream.Stream<readonly BrowserTabEntry[]>;
}

export class BrowserTabs extends Context.Service<
	BrowserTabs,
	BrowserTabsShape
>()("BrowserTabs") {}
