import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { Clock, Data, Effect, Schema } from "effect";
import type { ExternalServe } from "../../../contracts/environment.js";
import {
	ServeStatusSchema,
	TailscaleStatusSchema,
} from "./tailscale-serve-layer.js";

const MAX_BYTES = 1024 * 1024;
const MAX_AGE_MS = 60_000;
/** Allows for the status writer rounding its clock. */
const MAX_AHEAD_MS = 5_000;

/** `reason` is shown in Settings and logs, so it never quotes the file: a Proxy URL can hold a password. */
export class ExternalServeUnverified extends Data.TaggedError(
	"ExternalServeUnverified",
)<{ readonly reason: string }> {}

type ServeConfig = typeof ServeStatusSchema.Type;
const StatusFile = Schema.fromJsonString(
	Schema.Struct({
		/** ISO 8601, when the writer ran both commands. */
		observedAt: Schema.String,
		/** `tailscale status --json` */
		status: TailscaleStatusSchema,
		/** `tailscale serve status --json`. A running `tailscale serve` without --bg is under Foreground. */
		serve: Schema.Struct({
			...ServeStatusSchema.fields,
			Foreground: Schema.optional(
				Schema.NullOr(Schema.Record(Schema.String, ServeStatusSchema)),
			),
		}),
	}),
);

const unverified = (reason: string) => new ExternalServeUnverified({ reason });

/** Another account must not be able to write what Conduit is about to trust. */
const trustedOwner = (stat: { uid: number; mode: number }) =>
	(stat.uid === 0 || stat.uid === process.getuid?.()) &&
	(stat.mode & 0o022) === 0;

async function readTrusted(path: string) {
	// Without O_NONBLOCK, opening a FIFO waits for a writer that may never come.
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NONBLOCK,
	).catch(() => {
		throw unverified("Conduit can't open the Serve status file.");
	});
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > MAX_BYTES)
			throw unverified(
				"The Serve status file isn't a regular file under 1 MB.",
			);
		if (!trustedOwner(stat))
			throw unverified(
				"The Serve status file must be owned by root or Conduit's account, and only its owner may write to it.",
			);
		return await file.readFile("utf8");
	} finally {
		await file.close();
	}
}

const onPort = (entries: object | null | undefined, port: string) =>
	Object.keys(entries ?? {}).filter((key) => key.endsWith(`:${port}`));

const claims = ({ TCP, Web }: ServeConfig, port: string) =>
	TCP?.[port] !== undefined || onPort(Web, port).length > 0;

const funnels = ({ AllowFunnel }: ServeConfig, port: string) =>
	onPort(AllowFunnel, port).some((key) => AllowFunnel?.[key] === true);

function nodeProblem(
	{ BackendState, Self, CertDomains }: typeof TailscaleStatusSchema.Type,
	hostname: string,
) {
	if (BackendState !== "Running") return "Tailscale isn't running.";
	if (Self?.DNSName?.replace(/\.$/, "") !== hostname)
		return "The configured origin isn't this machine's Tailscale name.";
	if (!CertDomains?.includes(hostname))
		return "Tailscale has no HTTPS certificate for this machine's name.";
	return undefined;
}

function mappingProblem(
	serve: (typeof StatusFile.Type)["serve"],
	host: string,
	httpsPort: string,
	port: number,
) {
	const configs = [serve, ...Object.values(serve.Foreground ?? {})];
	if (configs.some((config) => funnels(config, httpsPort)))
		return "Funnel exposes this port to the public internet.";
	const [mapping, ...others] = configs.filter((config) =>
		claims(config, httpsPort),
	);
	if (!mapping)
		return "Tailscale Serve has no mapping for the configured origin.";
	if (others.length > 0)
		return "More than one Tailscale Serve mapping uses the configured port.";
	return targetProblem(mapping, host, httpsPort, port);
}

function targetProblem(
	mapping: ServeConfig,
	host: string,
	httpsPort: string,
	port: number,
) {
	if (mapping.TCP?.[httpsPort]?.HTTPS !== true)
		return "The Tailscale Serve mapping isn't HTTPS.";
	if (!isDeepStrictEqual(onPort(mapping.Web, httpsPort), [host]))
		return "The Tailscale Serve mapping is for a different name.";
	return handlerProblem(mapping.Web?.[host]?.Handlers ?? {}, port);
}

function handlerProblem(
	handlers: Readonly<Record<string, { readonly Proxy?: string | undefined }>>,
	port: number,
) {
	// A second path would share this origin, and with it the browser's saved logins.
	if (!isDeepStrictEqual(Object.keys(handlers), ["/"]))
		return "The Tailscale Serve mapping must serve only '/'.";
	if (handlers["/"]?.Proxy !== `http://127.0.0.1:${port}`)
		return `The Tailscale Serve mapping doesn't point to http://127.0.0.1:${port}.`;
	return undefined;
}

/** Fails unless the status file shows, right now, that this origin reaches only this Conduit. */
export const verifyExternalServe = (
	{ origin, statusFile }: ExternalServe,
	port: number,
) =>
	Effect.gen(function* () {
		const text = yield* Effect.tryPromise({
			try: () => readTrusted(statusFile),
			catch: (cause) =>
				cause instanceof ExternalServeUnverified
					? cause
					: unverified("Conduit can't read the Serve status file."),
		});
		const file = yield* Schema.decodeUnknownEffect(StatusFile)(text).pipe(
			Effect.mapError(() =>
				unverified("The Serve status file isn't in the expected format."),
			),
		);
		const age = (yield* Clock.currentTimeMillis) - Date.parse(file.observedAt);
		// An unreadable date is NaN, which fails both comparisons.
		if (!(age <= MAX_AGE_MS && age >= -MAX_AHEAD_MS))
			return yield* unverified("The Serve status file is out of date.");
		const url = new URL(origin);
		const httpsPort = url.port || "443";
		const problem =
			nodeProblem(file.status, url.hostname) ??
			mappingProblem(
				file.serve,
				`${url.hostname}:${httpsPort}`,
				httpsPort,
				port,
			);
		if (problem) return yield* unverified(problem);
	});
