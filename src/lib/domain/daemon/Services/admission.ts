import { randomUUID } from "node:crypto";
import { Context, Data, Effect, Layer, Option } from "effect";

/** New work refused because the machine is about to stop. Nothing was started. */
export class Draining extends Data.TaggedError("Draining")<{
	readonly drainId: string;
}> {
	override get message() {
		return "Conduit is draining so its machine can stop. Nothing was started; retry later.";
	}
}

/** The id does not name the drain in force: cancelled, replaced, or from before a restart. */
export class DrainNotCurrent extends Data.TaggedError("DrainNotCurrent")<{
	readonly drainId: string;
}> {
	override get message() {
		return "This drain is no longer in force. Begin a new one.";
	}
}

export interface Drain {
	readonly id: string;
	/** Epoch milliseconds when the gate closed. */
	readonly since: number;
}

/**
 * The one gate every new start passes, daemon-wide. It lives in memory, so a
 * restart opens it and leaves every earlier drain id meaningless.
 */
export class Admission extends Context.Service<
	Admission,
	{
		/** Names this daemon process, so a reader can tell a restart from quiet. */
		readonly generation: string;
		readonly drain: () => Drain | null;
		/** Close the gate. Closing it again returns the drain already in force. */
		readonly begin: Effect.Effect<Drain>;
		readonly cancel: (drainId: string) => Effect.Effect<void, DrainNotCurrent>;
		/** Admitted starts, and work that outlives its start, that no stored row shows. */
		readonly starting: () => number;
		/** Run a start through the gate, counted until it finishes. */
		readonly start: <A, E, R>(
			work: Effect.Effect<A, E, R>,
		) => Effect.Effect<A, E | Draining, R>;
		/** Count work an earlier start already admitted, without asking the gate again. */
		readonly count: <A, E, R>(
			work: Effect.Effect<A, E, R>,
		) => Effect.Effect<A, E, R>;
	}
>()("Admission") {}

/**
 * The gate for a service that can also run without a daemon, where it is open.
 * Fork gated work with `startImmediately`, so its start is not seen as quiet.
 */
export const backgroundAdmission = Effect.map(
	Effect.serviceOption(Admission),
	Option.getOrElse(
		(): Pick<Admission["Service"], "count" | "start"> => ({
			count: (work) => work,
			start: (work) => work,
		}),
	),
);

export const AdmissionLive = Layer.sync(Admission, () => {
	let drain: Drain | null = null;
	let starting = 0;
	const ended = Effect.sync(() => {
		starting -= 1;
	});
	return {
		generation: randomUUID(),
		drain: () => drain,
		begin: Effect.clockWith((clock) =>
			Effect.sync(() => {
				drain ??= { id: randomUUID(), since: clock.currentTimeMillisUnsafe() };
				return drain;
			}),
		),
		cancel: (drainId) =>
			Effect.suspend(() => {
				if (drain?.id !== drainId)
					return Effect.fail(new DrainNotCurrent({ drainId }));
				drain = null;
				return Effect.void;
			}),
		starting: () => starting,
		start: (work) =>
			Effect.acquireUseRelease(
				// The check and the count share one synchronous step, so a start is
				// either refused or already counted when a drain takes its snapshot.
				Effect.suspend(() => {
					if (drain) return Effect.fail(new Draining({ drainId: drain.id }));
					starting += 1;
					return Effect.void;
				}),
				() => work,
				() => ended,
			),
		count: (work) =>
			Effect.acquireUseRelease(
				Effect.sync(() => {
					starting += 1;
				}),
				() => work,
				() => ended,
			),
	};
});
