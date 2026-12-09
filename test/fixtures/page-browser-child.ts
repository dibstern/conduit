// A stand-in daemon for the Page Browser orphan E2E: hosts the Page Browser
// layer on <configDir> as the daemon does, runs one job so its browser is up,
// prints {"ready":true} and then holds the browser until it is killed.
//
//   node --import tsx page-browser-child.ts <configDir> <browser path>
import { Effect, Layer } from "effect";
import { DaemonConfigFileLive } from "../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { makePageBrowserInstallLive } from "../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import { makePageBrowserLive } from "../../src/lib/domain/daemon/Layers/page-browser-layer.js";
import { makeDaemonConfigFromOptions } from "../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowser } from "../../src/lib/domain/daemon/Services/page-browser.js";

const [configDir = "", pageBrowserPath = ""] = process.argv.slice(2);

await Effect.runPromise(
	Effect.gen(function* () {
		yield* (yield* PageBrowser).run({
			viewport: { width: 320, height: 200 },
			colorScheme: "light",
			document: { body: "<p>child</p>", headers: {} },
			run: (page, url) => Effect.tryPromise(() => page.goto(url)),
		});
		process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
		return yield* Effect.never;
	}).pipe(
		Effect.provide(
			makePageBrowserLive(configDir).pipe(
				Layer.provide(makePageBrowserInstallLive(configDir)),
				Layer.provide(
					DaemonSettingsLive(
						makeDaemonConfigFromOptions({ pageBrowserPath }),
					).pipe(Layer.provide(DaemonConfigFileLive(configDir))),
				),
			),
		),
	),
);
