// ─── Page Browser install ───────────────────────────────────────────────────
// Owns the pinned chrome-headless-shell under <configDir>/page-browser/: one
// installer per config directory, bounded automatic retries, install status,
// and leases that keep a version on disk while a browser runs from it. A
// Daemon Settings browser path replaces the download.

import { Context, Data, type Effect, type Scope, type Stream } from "effect";

/** Chrome for Testing downloads pinned per platform, as generated into chrome-headless-shell-pin.ts. */
export interface PageBrowserPin {
	readonly version: string;
	readonly archives: Readonly<
		Record<string, { readonly bytes: number; readonly sha256: string }>
	>;
}

export type PageBrowserStatus =
	| { readonly state: "not-installed" }
	/** Another conduit process on this config directory is installing. */
	| { readonly state: "waiting" }
	| {
			readonly state: "downloading";
			readonly receivedBytes: number;
			readonly totalBytes: number;
	  }
	| { readonly state: "unpacking" }
	| {
			readonly state: "ready";
			readonly version: string;
			readonly executable: string;
	  }
	/** `nextAttemptAt` is null once automatic retries are spent, or when retrying cannot help. */
	| {
			readonly state: "failed";
			readonly reason: string;
			readonly nextAttemptAt: number | null;
	  }
	| { readonly state: "custom"; readonly executable: string };

export class PageBrowserUnavailable extends Data.TaggedError(
	"PageBrowserUnavailable",
)<{ readonly reason: string }> {}

export interface PageBrowserInstallShape {
	/** The current state. A Daemon Settings browser path shows as `custom`. */
	readonly status: Effect.Effect<PageBrowserStatus>;
	/** The current state, then each change. */
	readonly changes: Stream.Stream<PageBrowserStatus>;
	/** Start installing in the background unless installed, installing, failed for good, or replaced by a browser path. */
	readonly ensureInstalled: Effect.Effect<void>;
	/**
	 * Install again now after a failure, skipping any wait before the next
	 * automatic retry. Call it after changing the browser path, too.
	 */
	readonly retry: Effect.Effect<void>;
	/**
	 * The executable to launch. Waits up to `PAGE_INSTALL_WAIT_MS` for an install
	 * under way. The version stays on disk until the scope closes.
	 */
	readonly acquire: Effect.Effect<string, PageBrowserUnavailable, Scope.Scope>;
}

export class PageBrowserInstall extends Context.Service<
	PageBrowserInstall,
	PageBrowserInstallShape
>()("PageBrowserInstall") {}
