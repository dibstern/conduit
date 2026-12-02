import { join } from "node:path";
import { Effect, Layer, Option, Stream } from "effect";
import { makePageBrowserInstallLive } from "../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import {
	DaemonConfigRefLive,
	makeDaemonConfigFromOptions,
} from "../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowserInstall } from "../../src/lib/domain/daemon/Services/page-browser-install.js";

/** Long enough for the first run to download the pinned browser (about 100 MB). */
export const PAGE_BROWSER_INSTALL_TIMEOUT_MS = 900_000;

/**
 * Installs the pinned page browser through conduit's installer into a cache
 * every test shares, and returns its executable for a daemon's pageBrowserPath.
 */
export async function installPageBrowser(): Promise<string> {
	const status = await Effect.runPromise(
		Effect.gen(function* () {
			const install = yield* PageBrowserInstall;
			yield* install.followSettings;
			return yield* install.changes.pipe(
				Stream.filter(
					(status) => status.state === "ready" || status.state === "failed",
				),
				Stream.runHead,
			);
		}).pipe(
			Effect.provide(
				makePageBrowserInstallLive(
					join(process.cwd(), "node_modules", ".cache", "conduit-page-browser"),
				).pipe(
					Layer.provide(DaemonConfigRefLive(makeDaemonConfigFromOptions({}))),
				),
			),
		),
	);
	if (Option.isNone(status) || status.value.state !== "ready")
		throw new Error(
			`the pinned page browser did not install: ${JSON.stringify(status)}`,
		);
	return status.value.executable;
}
