// ─── Browser Tabs ───────────────────────────────────────────────────────────
// Every Browser Tab in the daemon. A session's tabs share one Session Browser
// Context, leased from the Page Browser in the session's Owner Scope and
// discarded with its last tab, so removing or detaching the session closes
// them. Tabs live in memory only: a daemon restart loses every one.

import { Context, Data, type Effect, type Scope, type Stream } from "effect";
import type { Page } from "playwright-core";
import type {
	BrowserCodec,
	BrowserDriver,
	BrowserNavigation,
	BrowserOpenTarget,
	BrowserStreamDown,
	BrowserStreamUp,
	BrowserTabAppearance,
	BrowserTabEntry,
	BrowserTabId,
	BrowserViewerKind,
	BrowserViewport,
	PageDialog,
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

/** An agent asked to change a tab the user drives; `outcome` says what did not happen. */
export class BrowserTabUserDriving extends Data.TaggedError(
	"BrowserTabUserDriving",
)<{ readonly tabId: string; readonly outcome: string }> {
	get message(): string {
		return `The user is driving this tab, so ${this.outcome}. browser_status says who drives.`;
	}
}

/** The agent's navigation failed or ran out of time; the tab shows where it got to. */
export class BrowserTabNavigationFailed extends Data.TaggedError(
	"BrowserTabNavigationFailed",
)<{ readonly reason: string }> {
	get message(): string {
		return `The navigation failed: ${this.reason}`;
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

/** Your navigation and viewport choice wait for the toggle. */
export class BrowserTabAgentDrives extends Data.TaggedError(
	"BrowserTabAgentDrives",
)<{ readonly tabId: string }> {
	get message(): string {
		return "The agent drives this tab; take control first.";
	}
}

/** What a viewer sends, but a copy, which its own call answers, its acks and stream stats, the codecs it decodes and its keyframe asks. */
export type BrowserTabInput = Exclude<
	BrowserStreamUp,
	{ _tag: "copy" | "ack" | "wantStats" | "drawn" | "decodes" | "keyframe" }
>;

/** The first answer to a dialog wins; a later one, or one with no dialog open, gets this. */
export class BrowserDialogAnswered extends Data.TaggedError(
	"BrowserDialogAnswered",
)<{ readonly tabId: string }> {
	get message(): string {
		return "This dialog was already answered, or none is open.";
	}
}

/** An HTTP sign-in is accepted only with your credentials; the agent can only dismiss it. */
export class BrowserSignInDismissOnly extends Data.TaggedError(
	"BrowserSignInDismissOnly",
)<{ readonly tabId: string }> {
	get message(): string {
		return "An HTTP sign-in can only be dismissed: credentials are the user's.";
	}
}

/** A dialog holds the page, so the agent's action did not run, or did not finish. */
export class BrowserTabDialogPending extends Data.TaggedError(
	"BrowserTabDialogPending",
)<{ readonly tabId: string; readonly kind: PageDialog["kind"] }> {
	get message(): string {
		return `The page has a pending ${this.kind} dialog: answer it with browser_dialog first.`;
	}
}

/** One viewer on a tab's stream socket. */
export interface BrowserTabViewer {
	/**
	 * What the socket sends: the tab's current state, then each change. Each
	 * tag's newest message replaces one the viewer has not taken yet, so a slow
	 * viewer skips to the newest frame, and frames come no faster than the
	 * viewer's kind allows, nor more on the way than the viewer's link carries.
	 */
	readonly down: Stream.Stream<BrowserStreamDown>;
	/** Settles when the tab closes. */
	readonly gone: Effect.Effect<void>;
	/** Input is dropped unless you drive; theme and size reports always count. */
	readonly send: (message: BrowserTabInput) => Effect.Effect<void>;
	/**
	 * A wheel came from the viewer: the page moves from now, if you drive,
	 * not from when a busy page gets round to it.
	 */
	readonly scrolled: () => void;
	/** The page's selected text, whoever drives; empty if it can't be read. */
	readonly copy: Effect.Effect<string>;
	/** The viewer got the probe or frame `down` sent numbered `seq`, and all before it. */
	readonly ack: (seq: number) => void;
	/** While stream stats are on: the viewer drew frame `seq` `heldMs` after it arrived. */
	readonly drawn: (seq: number, heldMs: number) => void;
	/** Starts or stops the `stats` messages `down` sends once a second. */
	readonly wantStats: (on: boolean) => void;
	/** The viewer said which picture codecs it decodes. */
	readonly decodes: (codecs: readonly BrowserCodec[]) => void;
	/** The viewer's video decoder lost its place. */
	readonly keyframe: () => void;
}

/**
 * What a tab's page reported since the last read: console errors, requests that
 * failed or answered 400 and up, and requests the session network policy
 * refused. A refusal is the context's, so every tab of the session lists it.
 */
export interface BrowserTabDiagnostics {
	readonly consoleErrors: readonly string[];
	readonly failedRequests: readonly {
		readonly url: string;
		readonly failure: string;
	}[];
	readonly refusedRequests: readonly {
		readonly host: string;
		readonly port: number;
		readonly reason: string;
	}[];
	/** Reports past BROWSER_DIAGNOSTICS_MAX, counted but not kept. */
	readonly dropped: number;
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
	/**
	 * Closing a session's last tab discards its context. An agent may not close
	 * a tab the user drives; the Driver is read under the same lock as removal.
	 */
	readonly close: (
		tabId: BrowserTabId,
		by: BrowserDriver,
	) => Effect.Effect<void, BrowserTabGone | BrowserTabUserDriving>;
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
	/**
	 * Watches the tab until the scope closes. The tab's screencast runs while
	 * it has viewers, and a watched tab is never idle.
	 */
	readonly attach: (
		tabId: BrowserTabId,
		viewer: BrowserViewerKind,
	) => Effect.Effect<
		BrowserTabViewer,
		BrowserTabGone | BrowserTabCrashed,
		Scope.Scope
	>;
	/**
	 * Runs an agent action on the tab, one at a time per tab. The Driver is read
	 * once the action's turn comes, and the action is refused while you drive
	 * or a dialog holds the page. One that opens a dialog returns once it shows,
	 * and finishes once the dialog is answered.
	 */
	readonly act: <A, E>(
		tabId: BrowserTabId,
		run: (page: Page) => Effect.Effect<A, E>,
	) => Effect.Effect<
		A,
		| E
		| BrowserTabGone
		| BrowserTabCrashed
		| BrowserTabUserDriving
		| BrowserTabDialogPending
	>;
	/**
	 * The agent's navigation, as one action: starts a Page Visit and returns the
	 * tab once the page loads.
	 */
	readonly visit: (
		tabId: BrowserTabId,
		navigation: BrowserNavigation,
	) => Effect.Effect<
		BrowserTabEntry,
		| BrowserTabGone
		| BrowserTabCrashed
		| BrowserTabUserDriving
		| BrowserTabDialogPending
		| BrowserTabNavigationFailed
	>;
	/** Shows the tab's viewers where the agent's last action landed. */
	readonly pointAt: (
		tabId: BrowserTabId,
		point: { readonly x: number; readonly y: number },
	) => Effect.Effect<void, BrowserTabGone>;
	/** Starts your navigation; the stream and the tab list report how it goes. */
	readonly navigate: (
		tabId: BrowserTabId,
		navigation: BrowserNavigation,
	) => Effect.Effect<
		void,
		BrowserTabGone | BrowserTabCrashed | BrowserTabAgentDrives
	>;
	/** Only whoever drives sets it; the last one set holds until Fill is chosen again. */
	readonly setViewport: (
		tabId: BrowserTabId,
		viewport: BrowserViewport,
		by: BrowserDriver,
	) => Effect.Effect<
		void,
		| BrowserTabGone
		| BrowserTabCrashed
		| BrowserTabAgentDrives
		| BrowserTabUserDriving
	>;
	/**
	 * You may change it whoever drives, the agent only while it drives; the last
	 * one set wins. Follow takes the theme of the viewer that last reported one.
	 */
	readonly setAppearance: (
		tabId: BrowserTabId,
		appearance: BrowserTabAppearance,
		by: BrowserDriver,
	) => Effect.Effect<
		void,
		BrowserTabGone | BrowserTabCrashed | BrowserTabUserDriving
	>;
	/**
	 * The one way a page dialog is answered, by whoever drives. The first answer
	 * wins: a later one, or one naming a dialog no longer open, is refused as
	 * already answered, whoever sent it. An HTTP sign-in is accepted only with
	 * `signIn`, which only your stream carries. Resolves to the dialog it answered.
	 */
	readonly answerDialog: (
		tabId: BrowserTabId,
		answer: {
			readonly dialogId?: string;
			readonly accept: boolean;
			readonly promptText?: string;
			readonly signIn?: {
				readonly username: string;
				readonly password: string;
			};
		},
		by: BrowserDriver,
	) => Effect.Effect<
		PageDialog,
		| BrowserTabGone
		| BrowserTabCrashed
		| BrowserDialogAnswered
		| BrowserTabUserDriving
		| BrowserTabAgentDrives
		| BrowserSignInDismissOnly
	>;
	/** The tab's diagnostics since the last call, which this call clears. */
	readonly diagnostics: (
		tabId: BrowserTabId,
	) => Effect.Effect<BrowserTabDiagnostics, BrowserTabGone>;
	/** Every tab, grouped by session: the current list, then the list after each change. */
	readonly list: Stream.Stream<readonly BrowserTabEntry[]>;
}

export class BrowserTabs extends Context.Service<
	BrowserTabs,
	BrowserTabsShape
>()("BrowserTabs") {}
