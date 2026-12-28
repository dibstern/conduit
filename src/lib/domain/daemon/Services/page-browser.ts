// ─── Page Browser ───────────────────────────────────────────────────────────
// The daemon's one shared Chromium. A job gets a fresh context with its own
// viewport and colour scheme, a document served from a made-up origin, and a
// budget. A tab lease gets a long-lived context behind its own proxy, whose
// policy the caller supplies. The browser starts on the first job or lease,
// stops once neither holds it for the idle time, comes back after a crash, and
// reaches the network only through a conduit proxy.

import { Context, Data, type Effect, type Scope } from "effect";
import type { BrowserContext, Page } from "playwright-core";
import type { PageBrowserUnavailable } from "./page-browser-install.js";
import type {
	ProxyPolicy,
	PublicProxy,
	PublicProxyRefusal,
	PublicProxyRefusalReason,
} from "./public-proxy.js";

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

/** A tab lease: a context that stays open until the lease's scope closes. */
export interface PageBrowserLease<Reason extends string> {
	/** Every page opened here reaches the network through the lease's own proxy, loopback included. */
	readonly context: BrowserContext;
	/** Succeeds if the browser crashes while the lease is held; the next lease starts a new one. */
	readonly crashed: Effect.Effect<void>;
	/** Connections the lease's proxy refused, from the moment of subscribing. */
	readonly refusals: PublicProxy<PublicProxyRefusalReason | Reason>["refusals"];
	/** Why the lease's proxy refused the newest connection to an endpoint, if it did. */
	readonly refusalOf: PublicProxy<
		PublicProxyRefusalReason | Reason
	>["refusalOf"];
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

/** The browser died during the job, or under a new lease. The next one starts a new browser. */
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
	/**
	 * Holds a tab lease until the scope closes. Leases take no job slots, and
	 * the browser never idles out while one is held.
	 */
	readonly lease: <Reason extends string = never>(
		policy: ProxyPolicy<Reason>,
	) => Effect.Effect<
		PageBrowserLease<Reason>,
		PageBrowserInstalling | PageBrowserUnavailable | PageBrowserCrashed,
		Scope.Scope
	>;
}

export class PageBrowser extends Context.Service<
	PageBrowser,
	PageBrowserShape
>()("PageBrowser") {}
