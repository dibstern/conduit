// Converts the imperative TLS cert loading block (daemon-main.ts) to an
// Effect Layer. Loads certs via `ensureCerts`, updates DaemonSettings
// on success/failure, and exposes loaded certs through TlsCertTag.
//
// DI: EnsureCertsTag allows tests to mock the `ensureCerts` call without
// vi.mock — inject controlled results via Layer.succeed(EnsureCertsTag, ...).

import { Context, Data, Effect, Layer } from "effect";
import type { TlsCerts } from "../../../cli/tls.js";
import { ensureCerts } from "../../../cli/tls.js";
import { DaemonSettings } from "../Services/daemon-settings.js";

export interface TlsCertService {
	readonly certs: TlsCerts | null;
	readonly caRootPath: string | null;
	readonly caCertDer: Buffer | null;
	readonly caCertPem: Buffer | null;
}

export class TlsCertTag extends Context.Service<TlsCertTag, TlsCertService>()(
	"TlsCert",
) {}

export class TlsCertLoadError extends Data.TaggedError("TlsCertLoadError")<{
	cause: unknown;
}> {}

// EnsureCerts DI tag (AP-R2-6)

export interface EnsureCertsService {
	ensureCerts: (opts: {
		configDir: string;
	}) => Effect.Effect<TlsCerts | null, TlsCertLoadError>;
}

export class EnsureCertsTag extends Context.Service<
	EnsureCertsTag,
	EnsureCertsService
>()("EnsureCerts") {}

export const EnsureCertsLive = Layer.succeed(EnsureCertsTag, {
	ensureCerts: (opts) =>
		Effect.tryPromise({
			try: () => ensureCerts(opts),
			catch: (cause) => new TlsCertLoadError({ cause }),
		}),
});

// Null result (reused in multiple branches)

const nullResult: TlsCertService = {
	certs: null,
	caRootPath: null,
	caCertDer: null,
	caCertPem: null,
};

export const TlsCertLive = (configDir: string) =>
	Layer.effect(
		TlsCertTag,
		Effect.gen(function* () {
			const settings = yield* DaemonSettings;
			const config = yield* settings.get;

			// TLS not requested — short-circuit
			if (!config.tlsEnabled) {
				return nullResult;
			}

			const certService = yield* EnsureCertsTag;
			const certs = yield* certService.ensureCerts({ configDir }).pipe(
				// AP-15: ensureCerts can return null (mkcert not found)
				Effect.tap((loaded) =>
					loaded
						? Effect.void
						: Effect.logWarning(
								"TLS unavailable — mkcert not found, falling back to HTTP",
							),
				),
				Effect.catchTag("TlsCertLoadError", () =>
					Effect.logWarning("TLS unavailable — falling back to HTTP").pipe(
						Effect.as(null),
					),
				),
			);

			if (!certs) {
				yield* settings.update((c) => ({
					...c,
					tlsEnabled: false,
				}));
				return nullResult;
			}

			// AP-12: Only change host when not explicitly set
			if (!config.hostExplicit) {
				yield* settings.update((c) => ({ ...c, host: "0.0.0.0" }));
			}

			return {
				certs,
				caRootPath: certs.caRoot ?? null,
				caCertDer: certs.caCertDer ?? null,
				caCertPem: certs.caCertPem ?? null, // AP-R2-5
			};
		}),
	);
