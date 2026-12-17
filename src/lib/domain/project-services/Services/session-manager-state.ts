import { Context, type Deferred, Effect, Semaphore } from "effect";
import type { SessionManagerError } from "./session-manager-error.js";

/** Locks a project's session manager shares with every generation that serves it. */
export interface SessionManagerCoordination {
	/** Serializes this project's triage writes (archive, settle, delete sweeps). */
	readonly triageLock: Semaphore.Semaphore;
	/** One delete per session id at a time, whichever generation asked for it. */
	readonly inFlightDeletes: Map<
		string,
		Deferred.Deferred<void, SessionManagerError>
	>;
	/**
	 * Open the session's owner scope. A no-op once the session's scope closed
	 * (it was deleted). Fails when the scope cannot open for any reason but a
	 * missing row.
	 */
	readonly hold: (
		sessionId: string,
	) => Effect.Effect<void, SessionManagerError>;
}

export class SessionManagerCoordinationTag extends Context.Service<
	SessionManagerCoordinationTag,
	SessionManagerCoordination
>()("SessionManagerCoordination") {}

/** Without a daemon owner every write lands, as in a standalone test harness. */
export const makeSessionManagerCoordination = (
	hold: SessionManagerCoordination["hold"] = () => Effect.void,
) =>
	Effect.map(
		Semaphore.make(1),
		(triageLock): SessionManagerCoordination => ({
			triageLock,
			inFlightDeletes: new Map(),
			hold,
		}),
	);
