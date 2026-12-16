import {
	Context,
	Data,
	type Effect,
	type Option,
	type Scope,
	type Stream,
} from "effect";
import type { OpenCodeConnectionStatus } from "../../../contracts/ws-rpc.js";
import { OpenCodeConnectionError } from "../../../errors.js";
import type { OpenCodeAPI } from "../../../instance/opencode-api.js";
import type { ConnectionHealth } from "../../../types.js";

export type OpenCodeInstanceEvent = {
	readonly instanceId: string;
	readonly health: ConnectionHealth;
} & (
	| {
			readonly _tag: "event";
			readonly payload: unknown;
			readonly directory?: string;
			readonly providerProcessId?: string;
	  }
	| { readonly _tag: "heartbeat" }
	/** Successful transport connection, including reconnects with unchanged state. */
	| {
			readonly _tag: "connected";
			readonly providerProcessId?: string;
			/** `providerProcessId` names one process: managed, or an external loopback listener. */
			readonly namesProcess?: boolean;
	  }
	/** Transport loss, including quiet managed instances with no lifecycle change. */
	| { readonly _tag: "disconnected" }
	/** The observed external process no longer runs, and no event will say so (CONTRACT.md 9). */
	| { readonly _tag: "processLost"; readonly processId: string }
	| {
			/** Lifecycle transition; repeats are never emitted. */
			readonly _tag: "connection";
			readonly state: OpenCodeConnectionStatus;
			/** The managed process has stopped, rather than only its transport. */
			readonly managedStopped?: boolean;
			/** With managedStopped: the stopped process's promptProcessId (CONTRACT.md 9). */
			readonly stoppedProcessId?: string;
	  }
);

/** Valid only inside the scope that acquired it. */
export type OpenCodeClient = OpenCodeAPI;

/** Durable controls may select only the process that accepted their prompt/run. */
export const OpenCodeControlTarget = Context.Reference<string | undefined>(
	"OpenCodeControlTarget",
	{ defaultValue: () => undefined },
);

export class OpenCodeUnavailable extends Data.TaggedError(
	"OpenCodeUnavailable",
)<{
	readonly instanceId: string;
	readonly reason:
		| "not-configured"
		| "not-running"
		| "spawn-failed"
		| "unreachable";
	readonly message: string;
	readonly code?: "provider_process_gone";
}> {}

/** The background SDK boundary wraps this expected rejection in a fiber failure. */
export const isOpenCodeNotRunningError = (error: unknown): boolean => {
	const cause = error instanceof OpenCodeConnectionError ? error.cause : error;
	const failure = cause;
	return (
		failure instanceof OpenCodeUnavailable && failure.reason === "not-running"
	);
};

export interface OpenCodeInstances {
	/**
	 * Passive, scoped subscription: no process, no connection. Receives events
	 * for `directories` from every instance stream that `use` has opened. It
	 * never keeps a stream open; the instance's demand does.
	 * A directory callback keeps that same subscription current as workspaces change.
	 * Acquiring the stream's pull registers the subscriber before returning.
	 */
	readonly events: (
		directories: readonly string[] | (() => readonly string[]),
		instanceId?: string,
	) => Stream.Stream<OpenCodeInstanceEvent>;
	/**
	 * Client for a reachable instance, starting it first when it is not
	 * running: managed instances spawn, external ones are health-checked.
	 * Concurrent callers share one start; a stop in progress finishes first.
	 * The open scope counts as demand, as do busy sessions and pending
	 * prompts OpenCode reports. Without demand the instance stops after an
	 * idle grace period (external ones only lose their stream).
	 * Every request names `directory`: the session's folder, or the project's
	 * where no session applies. Null is the instance's own folder, for
	 * daemon-level calls that belong to no project.
	 */
	readonly use: (
		instanceId: string,
		directory: string | null,
	) => Effect.Effect<OpenCodeClient, OpenCodeUnavailable, Scope.Scope>;
	/** Inventory hold. A server started only by borrowers gets a short idle grace. */
	readonly borrow: (
		instanceId: string,
		directory: string | null,
	) => Effect.Effect<OpenCodeClient, OpenCodeUnavailable, Scope.Scope>;
	/**
	 * Client when the instance is running; None otherwise. Makes no request.
	 */
	readonly ifRunning: (
		instanceId: string,
		directory: string | null,
	) => Effect.Effect<Option.Option<OpenCodeClient>, never, Scope.Scope>;
	/** Positive managed-process termination proof; false also covers unknown/unavailable. */
	readonly isManagedStopped: (instanceId: string) => Effect.Effect<boolean>;
	/** The runner id of a process recorded before and found dead (CONTRACT.md 9: lost): a managed
	 *  one's record, or the listener last observed behind an external loopback URL. */
	readonly lostProcessId: (
		instanceId: string,
	) => Effect.Effect<string | undefined>;
	/**
	 * Holds the instance like `use`, starting it when it is not running, but returns its
	 * prompt process id once that process exists, not once it answers. None when it cannot start.
	 */
	readonly holdProcess: (
		instanceId: string,
		directory: string | null,
	) => Effect.Effect<Option.Option<string>, never, Scope.Scope>;
	/** Hold a running instance and its stream for this scope; never start it. */
	readonly useIfRunning: (
		instanceId: string,
		directory: string | null,
	) => Effect.Effect<Option.Option<OpenCodeClient>, never, Scope.Scope>;
	/** Admin stop, regardless of demand: stops the process and closes its stream. */
	readonly stop: (instanceId: string) => Effect.Effect<void>;
}

export class OpenCodeInstancesTag extends Context.Service<
	OpenCodeInstancesTag,
	OpenCodeInstances
>()("OpenCodeInstances") {}
