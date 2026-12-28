import { Context, Effect, Layer, Stream } from "effect";
import { EnvironmentAccess } from "../../../server/environment-access.js";
import { isLoopbackAddress } from "../../../server/http-utils.js";
import {
	DaemonSettings,
	type DaemonSettingsShape,
} from "../Services/daemon-settings.js";
import {
	privateServeOrigin,
	TailscaleCliTag,
} from "./tailscale-serve-layer.js";

type Headers = Readonly<Record<string, string | string[] | undefined>>;
export const servedHost = (headers: Headers, peer: string | undefined) => {
	const host = headers["host"];
	if (
		!isLoopbackAddress(peer) ||
		typeof host !== "string" ||
		headers["x-forwarded-proto"] !== "https"
	)
		return undefined;
	const forwarded = headers["x-forwarded-host"];
	if (forwarded !== undefined && forwarded !== host) return undefined;
	return `https://${host}`;
};

export class EnvironmentAccessTag extends Context.Service<
	EnvironmentAccessTag,
	{
		readonly bound: (port: number) => void;
		readonly admit: <A>(
			host: string | undefined,
			run: (store: EnvironmentAccess) => A,
		) => Effect.Effect<A | undefined>;
	}
>()("EnvironmentAccess") {}

function boundPrivately(config: DaemonSettings, port: number) {
	if (
		!port ||
		port !== config.port ||
		config.host !== "127.0.0.1" ||
		config.tlsEnabled ||
		config.shuttingDown
	)
		return false;
	return true;
}
function active(config: DaemonSettings, port: number) {
	if (!boundPrivately(config, port)) return;
	if (
		!config.tailscaleServeEnabled ||
		!config.pinHash ||
		!config.tailscaleServe ||
		!("url" in config.tailscaleServe)
	)
		return;
	return {
		host: new URL(config.tailscaleServe.url).origin,
		pin: config.pinHash,
	};
}

// The settings may have changed while the CLI was running.
function sameBinding(
	before: NonNullable<ReturnType<typeof active>>,
	after: ReturnType<typeof active>,
) {
	return before.host === after?.host && before.pin === after.pin;
}

export const EnvironmentAccessLive = (dir: string) =>
	Layer.effect(
		EnvironmentAccessTag,
		Effect.gen(function* () {
			const settings = yield* DaemonSettings;
			const cli = yield* TailscaleCliTag;
			const store = new EnvironmentAccess(dir);
			let port = 0;
			const admit = <A>(
				host: string | undefined,
				run: (store: EnvironmentAccess) => A,
			) =>
				Effect.gen(function* () {
					const before = active(yield* settings.get, port);
					if (!before || before.host !== host) return;
					const verified = yield* privateServeOrigin(port).pipe(
						Effect.provideService(TailscaleCliTag, cli),
					);
					const after = active(yield* settings.get, port);
					if (verified !== host || !sameBinding(before, after)) {
						store.disconnect();
						return;
					}
					return yield* Effect.try(() => {
						store.bind(before.host, before.pin);
						return run(store);
					});
				}).pipe(
					Effect.catch(() => {
						store.disconnect();
						return Effect.succeed(undefined);
					}),
				);
			yield* followAccessSettings(
				settings,
				store,
				() => port,
				() => {
					port = 0;
				},
			);
			yield* monitor(
				store,
				Effect.gen(function* () {
					const host = active(yield* settings.get, port)?.host;
					if (!(yield* admit(host, () => true))) store.disconnect();
				}),
			).pipe(Effect.forkScoped());
			yield* Effect.addFinalizer(() => Effect.sync(() => store.disconnect()));
			return {
				bound: (p: number) => {
					port = p;
				},
				admit,
			};
		}),
	);

function followAccessSettings(
	settings: DaemonSettingsShape,
	store: EnvironmentAccess,
	readPort: () => number,
	disable: () => void,
) {
	return Effect.gen(function* () {
		let last = yield* settings.get;
		yield* settings.changes.pipe(
			Stream.runForEach((config) =>
				Effect.gen(function* () {
					const changed =
						last.pinHash !== config.pinHash ||
						last.tailscaleServeEnabled !== config.tailscaleServeEnabled;
					last = config;
					if (changed)
						yield* Effect.try(() => store.invalidate()).pipe(
							Effect.catch(() =>
								Effect.sync(() => {
									disable();
								}),
							),
						);
					else if (!active(config, readPort())) store.disconnect();
				}),
			),
			Effect.forkScoped({ startImmediately: true }),
		);
	});
}

// A Serve change made outside Conduit produces no DaemonSettings event.
function monitor(store: EnvironmentAccess, verify: Effect.Effect<void>) {
	// A slow status subprocess must never stall expiry of live grants.
	const expiry = Effect.forever(
		Effect.andThen(Effect.sleep("1 second"), () =>
			Effect.sync(() => store.expire()),
		),
	);
	const mapping = Effect.forever(
		Effect.gen(function* () {
			yield* Effect.sleep("15 seconds");
			if (store.connected) yield* verify;
		}),
	);
	return Effect.all([expiry, mapping], {
		concurrency: "unbounded",
		discard: true,
	});
}
