// One conduit process installing the page browser, for the install E2E:
// prints each install status as a JSON line and exits once the install is
// ready or has failed.
//
//   node --import tsx page-browser-install-child.ts <configDir> <mirror URL> <pin JSON>
import { Effect, Layer, Schema, Stream } from "effect";
import { DaemonConfigFileLive } from "../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { makePageBrowserInstallLive } from "../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import { makeDaemonConfigFromOptions } from "../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowserInstall } from "../../src/lib/domain/daemon/Services/page-browser-install.js";

const [configDir = "", downloadBase = "", pinJson = "{}"] =
	process.argv.slice(2);
const pin = Schema.decodeUnknownSync(
	Schema.Struct({
		version: Schema.String,
		archives: Schema.Record(
			Schema.String,
			Schema.Struct({ bytes: Schema.Number, sha256: Schema.String }),
		),
	}),
)(JSON.parse(pinJson));

await Effect.runPromise(
	Effect.gen(function* () {
		const install = yield* PageBrowserInstall;
		yield* install.changes.pipe(
			Stream.tap((status) =>
				Effect.sync(() => process.stdout.write(`${JSON.stringify(status)}\n`)),
			),
			Stream.takeUntil(
				(status) => status.state === "ready" || status.state === "failed",
			),
			Stream.runDrain,
		);
	}).pipe(
		Effect.provide(
			makePageBrowserInstallLive(configDir, {
				pin,
				downloadBase,
				platform: "linux",
				arch: "x64",
			}).pipe(
				Layer.provide(
					DaemonSettingsLive(makeDaemonConfigFromOptions({})).pipe(
						Layer.provide(DaemonConfigFileLive(configDir)),
					),
				),
			),
		),
	),
);
