// The process behind an external OpenCode URL (conduit-test-819ve.23). The listener on a loopback
// port names it, so a restart at the same URL gets a new label and the old label's work ends.
// Elsewhere only the URL can label it.
import { Effect } from "effect";
import type { ObservedOpenCodeProcess } from "../../../contracts/managed-opencode.js";
import { OpenCodeConnectionError } from "../../../errors.js";
import { openCodePromptProcessId } from "../../../provider/opencode-process-identity.js";
import { isLoopbackAddress } from "../../../server/http-utils.js";
import {
	listenerOn,
	stillRuns,
} from "../../persistence/Services/port-watcher.js";
import type { OpenCodeEndpoint } from "./opencode-instances-layer.js";

export type Listener = ObservedOpenCodeProcess["listener"];

/** The port of a loopback URL, whose listener this user's process table can name. */
export const loopbackPort = (url: string) => {
	const parsed = URL.parse(url);
	const host = parsed?.hostname.replace(/^\[|\]$/g, "");
	if (!parsed || (host !== "localhost" && !isLoopbackAddress(host))) return;
	return Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
};

/** The port to read the listener on, when `observing` and the endpoint is an external loopback one. */
export const observedPort = (
	endpoint: OpenCodeEndpoint | undefined,
	observing: boolean,
) =>
	observing &&
	endpoint &&
	!endpoint.managed &&
	endpoint.processIdentity === undefined
		? loopbackPort(endpoint.url)
		: undefined;

/** The listener names the process. Without one, the URL and an epoch that rises each time the
 *  label leaves it, so a later unobserved process never reuses an earlier unobserved label. */
const observedLabel = (
	url: string,
	observed: ObservedOpenCodeProcess | undefined,
) =>
	observed?.listener
		? `listener:${observed.listener.pid}:${observed.listener.startedAt}`
		: observed?.epoch
			? `${url}#${observed.epoch}`
			: url;

/** The label events and controls for `endpoint`'s process carry. */
export const processLabel = (
	instanceId: string,
	endpoint: OpenCodeEndpoint,
	observing: boolean,
) =>
	openCodePromptProcessId(
		endpoint.instanceId ?? instanceId,
		observedPort(endpoint, observing) === undefined
			? (endpoint.processIdentity ?? endpoint.url)
			: observedLabel(endpoint.url, endpoint.observed),
	);

/**
 * The label of the process last observed listening behind `endpoint`, once the process table no
 * longer runs it (CONTRACT.md 9: lost). A label never observed, and a failed read, prove nothing.
 */
export const goneLabel = (
	instanceId: string,
	endpoint: OpenCodeEndpoint | undefined,
	observing: boolean,
): Effect.Effect<string | undefined, unknown> =>
	Effect.gen(function* () {
		const listener = endpoint?.observed?.listener;
		if (
			!endpoint ||
			!listener ||
			observedPort(endpoint, observing) === undefined
		)
			return undefined;
		return (yield* stillRuns(listener))
			? undefined
			: processLabel(instanceId, endpoint, observing);
	});

const nextObservation = (
	previous: ObservedOpenCodeProcess | undefined,
	listener: Listener,
): ObservedOpenCodeProcess => {
	const epoch = previous?.epoch ?? 0;
	return listener
		? { listener, epoch: previous?.listener ? epoch : epoch + 1 }
		: { epoch };
};

/**
 * Records the listener a connect found, before the stream's label changes, so a daemon restart
 * keeps it. A replaced stream, a removed endpoint, or nowhere to record leaves the label alone.
 */
export const relabelOnConnect = <R>(
	listener: Listener,
	stream: {
		readonly instanceId: string;
		readonly endpoint: OpenCodeEndpoint | undefined;
		readonly record:
			| ((
					instanceId: string,
					observed: ObservedOpenCodeProcess,
			  ) => Effect.Effect<void, unknown, R>)
			| undefined;
		readonly isCurrent: () => boolean;
		readonly setLabel: (label: string) => void;
	},
) =>
	Effect.gen(function* () {
		const { instanceId, endpoint, record } = stream;
		if (!stream.isCurrent() || !endpoint || !record) return;
		const observed = nextObservation(endpoint.observed, listener);
		if (
			observed.epoch !== endpoint.observed?.epoch ||
			observedLabel(endpoint.url, observed) !==
				observedLabel(endpoint.url, endpoint.observed)
		)
			yield* record(instanceId, observed);
		stream.setLabel(processLabel(instanceId, { ...endpoint, observed }, true));
	});

/** The listener on `port` now, as a label names it. */
export const readListener = (port: number): Effect.Effect<Listener, unknown> =>
	Effect.map(
		listenerOn(port),
		(found): Listener =>
			found
				? { pid: found.server.pid, startedAt: found.server.startedAt }
				: undefined,
	);

/**
 * Holds a connect's first frame until the listener read before subscribing still listens, then
 * relabels. A changed listener or a failed read fails the connect, which retries with backoff.
 */
export const confirmListener = async (
	read: () => Promise<Listener>,
	subscribe: () => Promise<{ stream: AsyncGenerator<unknown> }>,
	relabel: (listener: Listener) => Promise<void>,
) => {
	const before = await read();
	const { stream: frames } = await subscribe();
	async function* confirmed() {
		try {
			const first = await frames.next();
			if (first.done) return;
			const after = await read();
			if (after?.pid !== before?.pid || after?.startedAt !== before?.startedAt)
				throw new OpenCodeConnectionError({
					message: "The OpenCode listener changed while connecting",
				});
			await relabel(after);
			yield first.value;
			yield* frames;
		} finally {
			await frames.return(undefined);
		}
	}
	return { stream: confirmed() };
};
