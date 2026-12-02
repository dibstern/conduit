// ─── Page Browser ───────────────────────────────────────────────────────────
// The daemon's one shared Chromium. A job gets a fresh context with its own
// viewport and colour scheme, a document served from a made-up origin, and a
// budget. The browser starts on the first job, stops when idle, comes back
// after a crash, and reaches the network only through the public-only proxy.

import { Context, Data, type Effect } from "effect";
import type { Page } from "playwright-core";
import type { PageBrowserUnavailable } from "./page-browser-install.js";
import type { PublicProxyRefusal } from "./public-proxy.js";

export interface PageBrowserJob<A, E> {
	readonly viewport: { readonly width: number; readonly height: number };
	readonly colorScheme: "light" | "dark";
	/** Served at the URL handed to `run`; the main frame cannot navigate anywhere else. */
	readonly document: {
		readonly body: string;
		readonly headers: Readonly<Record<string, string>>;
	};
	/** Loads `url` in `page` and reads what it needs, within `PAGE_LOAD_BUDGET_MS`. */
	readonly run: (page: Page, url: string) => Effect.Effect<A, E>;
}

export interface PageBrowserResult<A> {
	readonly value: A;
	/** Requests the proxy refused for hosts this job asked for. */
	readonly refusals: ReadonlyArray<PublicProxyRefusal>;
}

/** The queue was full, or no slot came free within `PAGE_BROWSER_MAX_QUEUE_WAIT_MS`. */
export class PageBrowserBusy extends Data.TaggedError("PageBrowserBusy") {}

/** The browser is still downloading or unpacking after `PAGE_INSTALL_WAIT_MS`. */
export class PageBrowserInstalling extends Data.TaggedError(
	"PageBrowserInstalling",
)<{ readonly reason: string }> {}

/** The job ran past `PAGE_LOAD_BUDGET_MS`. */
export class PageBrowserTimedOut extends Data.TaggedError(
	"PageBrowserTimedOut",
) {}

/** The browser died during the job. The next job starts a new one. */
export class PageBrowserCrashed extends Data.TaggedError(
	"PageBrowserCrashed",
) {}

export type PageBrowserError =
	| PageBrowserBusy
	| PageBrowserInstalling
	| PageBrowserUnavailable
	| PageBrowserTimedOut
	| PageBrowserCrashed;

export interface PageBrowserShape {
	/** Interrupting the returned effect cancels the job and frees its slot. */
	readonly run: <A, E>(
		job: PageBrowserJob<A, E>,
	) => Effect.Effect<PageBrowserResult<A>, E | PageBrowserError>;
}

export class PageBrowser extends Context.Service<
	PageBrowser,
	PageBrowserShape
>()("PageBrowser") {}
