import { Context, Effect, Layer, Queue, Semaphore, Stream } from "effect";
import { MANAGED_OPENCODE_ACCOUNT_ID } from "../../../contracts/provider-instance.js";
import type { Logger } from "../../../logger.js";
import { makeRetireReplacedProcessPrompts } from "../../../persistence/effect/retire-pending-prompts.js";
import type {
	SSEStreamCallbacks,
	SSEStreamPort,
} from "../../../provider/opencode/sse-stream.js";
import type { ConnectionHealth } from "../../../types.js";
import type { OpenCodeInstanceEvent } from "../../daemon/Services/opencode-instances-service.js";
import { OpenCodeProjectStreams } from "../../daemon/Services/opencode-project-streams.js";
import { ConfigTag, LoggerTag } from "./services.js";

export interface ProjectOpenCodeStream extends SSEStreamPort {
	/** Register before dispatch; earlier directories remain live for in-flight turns. */
	includeDirectory(directory: string): Effect.Effect<void>;
	/**
	 * Wires a port for every other OpenCode instance that delivers events for
	 * this project. Ports also receive managed stops before their first event.
	 */
	wireInstanceStreams<R>(
		wirer: (
			stream: SSEStreamPort,
			instanceId: string,
		) => Effect.Effect<void, never, R>,
	): Effect.Effect<void, never, R>;
}

export class SSEStreamTag extends Context.Service<
	SSEStreamTag,
	ProjectOpenCodeStream
>()("SSEStream") {}

const makeChannel = (log: Logger) => {
	const callbacks: {
		[K in keyof SSEStreamCallbacks]: SSEStreamCallbacks[K][];
	} = {
		event: [],
		connected: [],
		disconnected: [],
		reconnecting: [],
		error: [],
		heartbeat: [],
		status: [],
		processLost: [],
	};
	let health: ConnectionHealth = {
		connected: false,
		lastEventAt: null,
		reconnectCount: 0,
		stale: false,
	};
	/** Calls each `event` subscriber, so one that throws does not stop the rest. */
	const fire = <K extends keyof SSEStreamCallbacks>(
		event: K,
		call: (callback: SSEStreamCallbacks[K]) => void,
	) => {
		for (const callback of callbacks[event])
			try {
				call(callback);
			} catch (error) {
				log.warn("OpenCode SSE subscriber callback failed", error);
			}
	};
	return {
		on: <K extends keyof SSEStreamCallbacks>(
			event: K,
			callback: SSEStreamCallbacks[K],
		) => {
			callbacks[event].push(callback);
		},
		off: <K extends keyof SSEStreamCallbacks>(
			event: K,
			callback: SSEStreamCallbacks[K],
		) => {
			const list = callbacks[event];
			const at = list.indexOf(callback);
			if (at >= 0) list.splice(at, 1);
		},
		getHealth: () => health,
		isConnected: () => health.connected,
		markDisconnected: () => {
			health = { ...health, connected: false, stale: false };
		},
		dispatch: (message: OpenCodeInstanceEvent) => {
			health = message.health;
			switch (message._tag) {
				case "event":
					fire("event", (callback) =>
						callback(message.payload, {
							directory: message.directory,
							providerProcessId: message.providerProcessId,
						}),
					);
					break;
				case "heartbeat":
					fire("heartbeat", (callback) => callback());
					break;
				case "connected":
					fire("connected", (callback) => callback(message.providerProcessId));
					break;
				case "disconnected":
					fire("disconnected", (callback) => callback(undefined));
					break;
				case "processLost":
					fire("processLost", (callback) => callback(message.processId));
					break;
				case "connection":
					fire("status", (callback) =>
						callback(
							message.state,
							message.managedStopped,
							message.stoppedProcessId,
						),
					);
			}
		},
	};
};

/** What an instance's projects must hear even before its first event: its events, a managed stop
 *  that settles their sessions, and a process gone with no event to say so. */
const opensChannel = (message: OpenCodeInstanceEvent) =>
	message._tag === "event" ||
	message._tag === "processLost" ||
	(message._tag === "connection" && message.managedStopped === true);

export const SSEStreamLive: Layer.Layer<
	SSEStreamTag,
	never,
	OpenCodeProjectStreams | ConfigTag | LoggerTag
> = Layer.effect(
	SSEStreamTag,
	Effect.gen(function* () {
		const streams = yield* OpenCodeProjectStreams;
		const config = yield* ConfigTag;
		const retireReplacedPrompts = yield* makeRetireReplacedProcessPrompts;
		const observedProcesses = new Map<string, string>();
		const log = yield* LoggerTag;
		const gate = yield* Semaphore.make(1);
		// The main channel belongs to managed OpenCode; other accounts keep their ids.
		const selectedId = MANAGED_OPENCODE_ACCOUNT_ID;
		const main = makeChannel(log);
		const others = new Map<string, ReturnType<typeof makeChannel>>();
		let wirer:
			| ((stream: SSEStreamPort, instanceId: string) => Effect.Effect<void>)
			| undefined;
		const route = (message: OpenCodeInstanceEvent) =>
			Effect.gen(function* () {
				if (
					message._tag === "connected" &&
					message.namesProcess &&
					message.providerProcessId &&
					observedProcesses.get(message.instanceId) !==
						message.providerProcessId
				) {
					const retired = yield* retireReplacedPrompts(
						message.providerProcessId,
						{
							providerInstanceIds: [message.instanceId],
						},
					).pipe(
						Effect.tapError((error) =>
							Effect.sync(() =>
								log?.error("Failed to retire replaced OpenCode prompts", error),
							),
						),
						Effect.option,
					);
					if (retired._tag === "Some")
						observedProcesses.set(
							message.instanceId,
							message.providerProcessId,
						);
				}
				if (message.instanceId === selectedId) return main.dispatch(message);
				let channel = others.get(message.instanceId);
				if (!channel) {
					if (!wirer || !opensChannel(message)) return;
					const created = makeChannel(log);
					others.set(message.instanceId, created);
					yield* wirer(
						{
							on: created.on,
							off: created.off,
							getHealth: created.getHealth,
							isConnected: created.isConnected,
							// The OpenCode Instances module owns the stream lifecycle.
							connectEffect: () => Effect.void,
							disconnectEffect: () => Effect.void,
							drainEffect: () => Effect.void,
						},
						message.instanceId,
					);
					channel = created;
					if (message.health.connected)
						channel.dispatch({
							_tag: "connected",
							instanceId: message.instanceId,
							health: message.health,
						});
				}
				channel.dispatch(message);
			});
		// The daemon's project stream owns the subscription; this layer only dispatches.
		const inbox = yield* Queue.unbounded<OpenCodeInstanceEvent>();
		yield* Stream.fromQueue(inbox).pipe(
			Stream.runForEach(route),
			Effect.forkScoped,
		);
		let detach: Effect.Effect<void> | undefined;
		const disconnectEffect = () =>
			gate.withPermits(1)(
				Effect.gen(function* () {
					if (detach) yield* detach;
					detach = undefined;
					main.markDisconnected();
					// The next start wires each account's channel to its own consumers.
					others.clear();
					wirer = undefined;
				}),
			);
		yield* Effect.addFinalizer(disconnectEffect);
		return {
			on: main.on,
			off: main.off,
			getHealth: main.getHealth,
			isConnected: main.isConnected,
			includeDirectory: (directory) =>
				streams.includeDirectory(config.slug, directory),
			connectEffect: () =>
				gate.withPermits(1)(
					Effect.gen(function* () {
						if (detach) return;
						detach = yield* streams.attach(config.slug, (message) => {
							Queue.offerUnsafe(inbox, message);
						});
					}),
				),
			disconnectEffect,
			drainEffect: disconnectEffect,
			wireInstanceStreams: <R>(
				register: (
					stream: SSEStreamPort,
					instanceId: string,
				) => Effect.Effect<void, never, R>,
			) =>
				Effect.map(Effect.context<R>(), (context) => {
					wirer = (stream, instanceId) =>
						register(stream, instanceId).pipe(Effect.provide(context));
				}),
		} satisfies ProjectOpenCodeStream;
	}),
);
