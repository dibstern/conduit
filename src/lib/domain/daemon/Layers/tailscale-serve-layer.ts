import {
	Context,
	Data,
	Effect,
	Layer,
	Result,
	Schema,
	Semaphore,
} from "effect";
import { formatErrorDetail } from "../../../errors.js";
import {
	DaemonSettings,
	type Prepare,
	SettingsRejected,
} from "../Services/daemon-settings.js";
import {
	makeSubprocessRunner,
	SubprocessError,
} from "../Services/subprocess.js";

export class TailscaleServeError extends Data.TaggedError(
	"TailscaleServeError",
)<{
	readonly message: string;
}> {}

export class TailscaleCliTag extends Context.Service<
	TailscaleCliTag,
	{
		readonly exec: (
			args: string[],
		) => Effect.Effect<string, TailscaleServeError>;
	}
>()("TailscaleCli") {}

const isMissingBinary = (cause: unknown) =>
	cause instanceof Error && "code" in cause && cause.code === "ENOENT";

/**
 * One edit at a time: the CLI reads Serve's whole config and writes it back, and tailscaled refuses
 * the write when another landed in between. The daemon's own address and the Preview Gate's
 * handlers both change at startup.
 */
export const TailscaleCliLive = Layer.effect(
	TailscaleCliTag,
	Effect.map(Semaphore.make(1), (editing) => ({
		exec: (args) => {
			const command = Effect.tryPromise({
				try: async (signal) => {
					const run = makeSubprocessRunner();
					const override = process.env["CONDUIT_TAILSCALE_BIN"];
					const exec = (command: string) =>
						run(command, args, { timeoutMs: 10_000 }, signal).then(
							({ stdout, stderr, exitCode }) => {
								if (exitCode !== 0)
									throw new TailscaleServeError({
										message: `Command failed: ${command} ${args.join(" ")}\n${stderr}`,
									});
								return stdout;
							},
							// Surface the spawn error itself so a missing binary reads as ENOENT.
							(cause: unknown) => {
								throw cause instanceof SubprocessError &&
									cause.cause instanceof Error
									? cause.cause
									: cause;
							},
						);
					try {
						return await exec(override ?? "tailscale");
					} catch (cause) {
						if (
							override !== undefined ||
							process.platform !== "darwin" ||
							!isMissingBinary(cause)
						) {
							throw cause;
						}
						return exec("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
					}
				},
				catch: (cause) =>
					new TailscaleServeError({
						message: isMissingBinary(cause)
							? "Tailscale CLI not found. Install Tailscale and put it on PATH or set CONDUIT_TAILSCALE_BIN."
							: `Tailscale ${args.join(" ")} failed: ${formatErrorDetail(cause)}. Check that Tailscale is running and your user can manage Serve.`,
					}),
			});
			return args.includes("--json")
				? command
				: editing.withPermits(1)(command);
		},
	})),
);

export const TailscaleStatusSchema = Schema.Struct({
	BackendState: Schema.String,
	Self: Schema.optional(
		Schema.NullOr(Schema.Struct({ DNSName: Schema.optional(Schema.String) })),
	),
	CertDomains: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
export const ServeStatusSchema = Schema.Struct({
	TCP: Schema.optional(
		Schema.NullOr(
			Schema.Record(
				Schema.String,
				Schema.Struct({ HTTPS: Schema.optional(Schema.Boolean) }),
			),
		),
	),
	AllowFunnel: Schema.optional(
		Schema.NullOr(Schema.Record(Schema.String, Schema.Boolean)),
	),
	Web: Schema.optional(
		Schema.NullOr(
			Schema.Record(
				Schema.String,
				Schema.Struct({
					Handlers: Schema.optional(
						Schema.NullOr(
							Schema.Record(
								Schema.String,
								Schema.Struct({ Proxy: Schema.optional(Schema.String) }),
							),
						),
					),
				}),
			),
		),
	),
});

const getTailscaleStatus = Effect.gen(function* () {
	const cli = yield* TailscaleCliTag;
	return yield* Schema.decodeUnknownEffect(
		Schema.fromJsonString(TailscaleStatusSchema),
	)(yield* cli.exec(["status", "--json"])).pipe(
		Effect.mapError(
			() =>
				new TailscaleServeError({
					message: "Could not read Tailscale status JSON. Update Tailscale.",
				}),
		),
	);
});

export const isTailscaleServeAvailable = getTailscaleStatus.pipe(
	Effect.map(
		(status) =>
			status.BackendState === "Running" &&
			(status.CertDomains?.length ?? 0) > 0 &&
			Boolean(status.Self?.DNSName?.trim().replace(/\.$/, "")),
	),
	Effect.orElseSucceed(() => false),
);

const readServeStatus = Effect.gen(function* () {
	const cli = yield* TailscaleCliTag;
	return yield* Schema.decodeUnknownEffect(
		Schema.fromJsonString(ServeStatusSchema),
	)(yield* cli.exec(["serve", "status", "--json"])).pipe(
		Effect.mapError(
			() =>
				new TailscaleServeError({
					message:
						"Could not read Tailscale Serve status JSON. Update Tailscale.",
				}),
		),
	);
});

function hasPrivateProxy(
	config: typeof ServeStatusSchema.Type,
	dns: string,
	port: number,
) {
	const key = `${dns}:${port}`;
	return (
		config.TCP?.[port]?.HTTPS === true &&
		config.AllowFunnel?.[key] !== true &&
		config.Web?.[key]?.Handlers?.["/"]?.Proxy === `http://127.0.0.1:${port}`
	);
}

/** Pairing requires affirmative HTTPS and loopback routing on this exact port. */
export const privateServeOrigin = (port: number) =>
	Effect.gen(function* () {
		const status = yield* getTailscaleStatus;
		const dns = status.Self?.DNSName?.replace(/\.$/, "");
		if (
			!dns ||
			status.BackendState !== "Running" ||
			!status.CertDomains?.includes(dns)
		)
			return undefined;
		const config = yield* readServeStatus;
		if (!hasPrivateProxy(config, dns, port)) return undefined;
		const key = `${dns}:${port}`;
		return new URL(`https://${key}`).origin;
	});

/** The tailnet name and each port's '/' handler, or undefined while Serve cannot serve HTTPS. */
export const serveRoots = Effect.gen(function* () {
	const status = yield* getTailscaleStatus;
	const dnsName = status.Self?.DNSName?.trim().replace(/\.$/, "");
	if (
		status.BackendState !== "Running" ||
		!status.CertDomains?.length ||
		!dnsName
	)
		return undefined;
	const web = (yield* readServeStatus).Web;
	return {
		dnsName,
		rootOf: (port: number) => web?.[`${dnsName}:${port}`]?.Handlers?.["/"],
	};
});

const reconcile = (port: number, enabled: boolean, tlsEnabled: boolean) =>
	Effect.gen(function* () {
		const cli = yield* TailscaleCliTag;
		const status = yield* getTailscaleStatus;
		if (enabled && status.BackendState !== "Running") {
			return yield* new TailscaleServeError({
				message: `Tailscale is not Running (${status.BackendState}). Open Tailscale and sign in, or run tailscale up.`,
			});
		}
		if (enabled && !status.CertDomains?.length) {
			return yield* new TailscaleServeError({
				message:
					"Tailscale HTTPS certificates are disabled. Enable HTTPS certificates on the tailnet admin DNS page (https://login.tailscale.com/admin/dns).",
			});
		}
		const dnsName = status.Self?.DNSName?.trim().replace(/\.$/, "");
		if (!dnsName) {
			return yield* new TailscaleServeError({
				message:
					"Tailscale Self.DNSName is empty. Enable MagicDNS on the tailnet admin DNS page.",
			});
		}
		const serve = yield* readServeStatus;
		const root = serve.Web?.[`${dnsName}:${port}`]?.Handlers?.["/"];
		const httpProxy = `http://127.0.0.1:${port}`;
		const httpsProxy = `https+insecure://127.0.0.1:${port}`;
		const proxy = tlsEnabled ? httpsProxy : httpProxy;
		const ownRoot = root?.Proxy === httpProxy || root?.Proxy === httpsProxy;
		if (!enabled) {
			if (ownRoot) {
				yield* cli.exec(["serve", `--https=${port}`, "--set-path=/", "off"]);
			}
			return undefined;
		}
		if (root !== undefined && !ownRoot) {
			return yield* new TailscaleServeError({
				message: `Tailscale Serve conflict: '/' on ${dnsName}:${port} already serves ${root.Proxy ?? "a file or text handler"}. Move that '/' handler to another path or port.`,
			});
		}
		if (root?.Proxy !== proxy) {
			yield* cli.exec([
				"serve",
				"--bg",
				`--https=${port}`,
				"--set-path=/",
				proxy,
			]);
		}
		return { url: `https://${dnsName}:${port}` };
	});

/** Registered at composition, never supplied by a settings caller. */
export const tailscaleServePrepare = Effect.gen(function* () {
	const cli = yield* TailscaleCliTag;
	return {
		name: "tailscale-serve",
		fields: ["tailscaleServeEnabled"],
		run: (next) =>
			Effect.gen(function* () {
				if (next.externalServe)
					return yield* new SettingsRejected({
						fields: ["tailscaleServeEnabled"],
						message:
							"A system service manages Tailscale Serve. Restart conduit with --tailscale-serve to manage it here.",
					});
				const enabled = next.tailscaleServeEnabled === true;
				const result = yield* Effect.result(
					reconcile(next.port, enabled, next.tlsEnabled).pipe(
						Effect.provideService(TailscaleCliTag, cli),
					),
				);
				if (Result.isSuccess(result))
					return {
						...next,
						tailscaleServe: result.success,
						tailscaleServeCleanupPending: false,
					};
				if (enabled)
					return yield* new SettingsRejected({
						fields: ["tailscaleServeEnabled"],
						message: `${result.failure.message} Tailscale Serve stays off.`,
					});
				yield* Effect.logDebug(
					"Could not clean up Tailscale Serve",
					result.failure,
				);
				return {
					...next,
					tailscaleServe: undefined,
					tailscaleServeCleanupPending: true,
				};
			}),
		applied: (next) =>
			next.tailscaleServe && "url" in next.tailscaleServe
				? `Tailscale Serve is now on at ${next.tailscaleServe.url} and stays on in Tailscale until conduit turns it off`
				: "Tailscale Serve is now off",
	} satisfies Prepare;
});

/** Runs after HTTP binds; shutdown deliberately leaves tailscaled's mapping alone. */
export const TailscaleServeLive: Layer.Layer<
	never,
	never,
	DaemonSettings | TailscaleCliTag
> = Layer.effectDiscard(
	Effect.gen(function* () {
		const settings = yield* DaemonSettings;
		const config = yield* settings.get;
		const enabled = config.tailscaleServeEnabled === true;
		if (!enabled && !config.tailscaleServeCleanupPending) return;
		const result = yield* Effect.result(
			reconcile(config.port, enabled, config.tlsEnabled),
		);
		if (Result.isFailure(result)) {
			const error = `${result.failure.message} Restart conduit with ${enabled ? "--tailscale-serve" : "--no-tailscale-serve"} to retry.`;
			yield* enabled ? Effect.logWarning(error) : Effect.logDebug(error);
			yield* settings
				.update((current) => ({
					...current,
					tailscaleServeCleanupPending: !enabled,
					tailscaleServe: enabled ? { error } : undefined,
				}))
				.pipe(Effect.ignore);
			return;
		}
		yield* settings
			.update((current) => ({
				...current,
				tailscaleServe: result.success,
				tailscaleServeCleanupPending: false,
			}))
			.pipe(Effect.ignore);
	}),
);
