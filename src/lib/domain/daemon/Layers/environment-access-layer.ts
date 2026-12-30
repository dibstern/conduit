import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { type Cause, Context, Effect, Layer, Stream } from "effect";
import type { ExternalServe } from "../../../contracts/environment.js";
import { EnvironmentAccess } from "../../../server/environment-access.js";
import { isLoopbackAddress } from "../../../server/http-utils.js";
import {
	DaemonSettings,
	type DaemonSettingsShape,
} from "../Services/daemon-settings.js";
import { verifyExternalServe } from "./external-serve.js";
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

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const isForwarded = (name: string) =>
	name === "forwarded" || /^(x-forwarded|tailscale)-/.test(name);

/** Serve also connects from loopback, but it adds forwarding headers a caller can't remove. */
const isLocal = (headers: Headers, peer: string | undefined) =>
	isLoopbackAddress(peer) &&
	LOCAL_HOST.test(String(headers["host"])) &&
	!Object.keys(headers).some(isForwarded);

export class EnvironmentAccessTag extends Context.Service<
	EnvironmentAccessTag,
	{
		readonly environmentId: Effect.Effect<string, Cause.UnknownError>;
		readonly bound: (port: number) => Effect.Effect<void>;
		/**
		 * Whether this request may reach Conduit at all. Always true unless another service owns
		 * Serve; then a remote request needs a PIN and a mapping that verifies now. A remote
		 * `socket` is closed once that stops being so.
		 */
		readonly reachable: (
			headers: Headers,
			peer: string | undefined,
			socket?: Duplex,
		) => Effect.Effect<boolean>;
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
	if (!boundPrivately(config, port) || !config.pinHash) return;
	const { pinHash: pin, enrollFrom } = config;
	if (config.externalServe)
		return { host: config.externalServe.origin, pin, enrollFrom };
	if (
		!config.tailscaleServeEnabled ||
		!config.tailscaleServe ||
		!("url" in config.tailscaleServe)
	)
		return;
	return { host: new URL(config.tailscaleServe.url).origin, pin, enrollFrom };
}

// The settings may have changed while the CLI was running.
function sameBinding(
	before: NonNullable<ReturnType<typeof active>>,
	after: ReturnType<typeof active>,
) {
	return before.host === after?.host && before.pin === after.pin;
}

/** What Settings shows, and what decides every remote request, while another service owns Serve. */
const externalStatus = (
	config: DaemonSettings & { readonly externalServe: ExternalServe },
	port: number,
): Effect.Effect<{ url: string } | { error: string }> => {
	if (!boundPrivately(config, port))
		return Effect.succeed({
			error: "Conduit must listen on 127.0.0.1. Restart it without --host.",
		});
	if (!config.pinHash)
		return Effect.succeed({ error: "Set a PIN to turn on remote access." });
	const url = config.externalServe.origin;
	return verifyExternalServe(config.externalServe, port).pipe(
		Effect.as({ url }),
		Effect.catch(({ reason }) => Effect.succeed({ error: reason })),
	);
};
const isExternal = (
	config: DaemonSettings,
): config is DaemonSettings & { readonly externalServe: ExternalServe } =>
	config.externalServe !== undefined;

/** Closes remote access, and keeps it closed, while another service's Serve doesn't verify. */
function externalGate(
	settings: DaemonSettingsShape,
	store: EnvironmentAccess,
	readPort: () => number,
) {
	const remoteSockets = new Set<Duplex>();
	return {
		check: checkExternal(settings, readPort, () => {
			store.disconnect();
			for (const socket of remoteSockets) socket.destroy();
		}),
		reachable: externallyReachable(settings, readPort, (socket) => {
			// One connection carries many requests, and may have closed during the check.
			if (socket.destroyed || remoteSockets.has(socket)) return;
			remoteSockets.add(socket);
			socket.once("close", () => remoteSockets.delete(socket));
		}),
	};
}

/** The status file changes without a DaemonSettings event, and a socket outlives its check. */
function checkExternal(
	settings: DaemonSettingsShape,
	readPort: () => number,
	close: () => void,
) {
	let reported: unknown;
	return Effect.gen(function* () {
		const config = yield* settings.get;
		if (!isExternal(config) || config.shuttingDown) return;
		const status = yield* externalStatus(config, readPort());
		if ("error" in status) close();
		if (!isDeepStrictEqual(status, reported)) {
			reported = status;
			yield* "error" in status
				? Effect.logWarning(`Remote access is off. ${status.error}`)
				: Effect.logInfo(`Remote access is on at ${status.url}`);
		}
		if (!isDeepStrictEqual(status, config.tailscaleServe))
			yield* settings
				.update((current) => ({ ...current, tailscaleServe: status }))
				.pipe(Effect.ignore);
	});
}

function externallyReachable(
	settings: DaemonSettingsShape,
	readPort: () => number,
	track: (socket: Duplex) => void,
) {
	return (headers: Headers, peer: string | undefined, socket?: Duplex) =>
		Effect.gen(function* () {
			const config = yield* settings.get;
			if (!isExternal(config) || isLocal(headers, peer)) return true;
			const status = yield* externalStatus(config, readPort());
			if ("error" in status || servedHost(headers, peer) !== status.url)
				return false;
			if (socket) track(socket);
			return true;
		});
}

function verifiedOrigin(
	settings: DaemonSettingsShape,
	cli: typeof TailscaleCliTag.Service,
	port: number,
) {
	return Effect.gen(function* () {
		const config = yield* settings.get;
		if (!isExternal(config))
			return yield* privateServeOrigin(port).pipe(
				Effect.provideService(TailscaleCliTag, cli),
			);
		const status = yield* externalStatus(config, port);
		return "url" in status ? status.url : undefined;
	});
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
					const verified = yield* verifiedOrigin(settings, cli, port);
					const after = active(yield* settings.get, port);
					if (verified !== host || !sameBinding(before, after)) {
						store.disconnect();
						return;
					}
					return yield* Effect.try(() => {
						store.bind(before.host, before.pin, before.enrollFrom);
						return run(store);
					});
				}).pipe(
					Effect.catch(() => {
						store.disconnect();
						return Effect.succeed(undefined);
					}),
				);
			const external = externalGate(settings, store, () => port);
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
				external.check,
			).pipe(Effect.forkScoped());
			yield* Effect.addFinalizer(() => Effect.sync(() => store.disconnect()));
			return {
				environmentId: Effect.try(() => store.environmentId),
				bound: (p: number) =>
					Effect.suspend(() => {
						port = p;
						return external.check;
					}),
				admit,
				reachable: external.reachable,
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
function monitor(
	store: EnvironmentAccess,
	verify: Effect.Effect<void>,
	checkExternal: Effect.Effect<void>,
) {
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
	const external = Effect.forever(
		Effect.andThen(Effect.sleep("2 seconds"), checkExternal),
	);
	return Effect.all([expiry, mapping, external], {
		concurrency: "unbounded",
		discard: true,
	});
}
