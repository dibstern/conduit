// ─── Page Browser install ───────────────────────────────────────────────────
// Owns the pinned chrome-headless-shell under <configDir>/page-browser/: one
// installer per config directory, bounded automatic retries, install status,
// and leases that keep a version on disk while a browser runs from it. A
// Daemon Settings browser path replaces the download.

import { Context, Data, type Effect, type Scope, type Stream } from "effect";
import type { PageBrowserStatus } from "../../../contracts/ws-rpc.js";

/** Chrome for Testing downloads pinned per platform, as generated into chrome-headless-shell-pin.ts. */
export interface PageBrowserPin {
	readonly version: string;
	readonly archives: Readonly<
		Record<string, { readonly bytes: number; readonly sha256: string }>
	>;
}

export type { PageBrowserStatus };

export class PageBrowserUnavailable extends Data.TaggedError(
	"PageBrowserUnavailable",
)<{ readonly reason: string }> {}

export interface PageBrowserInstallShape {
	/**
	 * The current state. Page tools turned off show as `off`, and a Daemon
	 * Settings browser path as `custom`.
	 */
	readonly status: Effect.Effect<PageBrowserStatus>;
	/** The current state, then each change. */
	readonly changes: Stream.Stream<PageBrowserStatus>;
	/** The pinned download for this host; `bytes` is null when none is published. */
	readonly bundled: { readonly version: string; readonly bytes: number | null };
	/**
	 * Apply the page tools setting and browser path, at start and after each
	 * change: while either rules the download out, stop installing; otherwise
	 * start unless installed, installing or failed for good. Publishes the state
	 * either way, so the change shows.
	 */
	readonly followSettings: Effect.Effect<void>;
	/**
	 * Install again now after a failure, with a fresh run of automatic retries
	 * and no wait for the next one, and forget why the browser could not start.
	 * Does nothing to an install that has not failed.
	 */
	readonly retry: Effect.Effect<void>;
	/**
	 * The executable to launch. Waits up to `PAGE_INSTALL_WAIT_MS` for an install
	 * under way. The version stays on disk until the scope closes.
	 */
	readonly acquire: Effect.Effect<string, PageBrowserUnavailable, Scope.Scope>;
	/**
	 * How the last launch of `executable` went: why it could not start, or
	 * undefined once it did. While that executable is the one in use, status
	 * shows the reason as `failed` with no attempts, until a launch succeeds or
	 * `retry` forgets it.
	 */
	readonly recordLaunch: (
		executable: string,
		failure: string | undefined,
	) => Effect.Effect<void>;
}

export class PageBrowserInstall extends Context.Service<
	PageBrowserInstall,
	PageBrowserInstallShape
>()("PageBrowserInstall") {}
