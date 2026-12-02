import {
	Clock,
	Context,
	Duration,
	Effect,
	Fiber,
	Scope,
	Semaphore,
} from "effect";
import type { RpcServer } from "effect/rpc";

// Effect 4 context references are inherited by request fibers and their children.
export const ReadRequest = Context.Reference<string | undefined>(
	"conduit/ReadRequest",
	{ defaultValue: () => undefined },
);

export const withReadRequest = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
	method = "read",
): Effect.Effect<A, E, R> => Effect.provideService(effect, ReadRequest, method);

export const withReadRequestContext = (
	protocol: RpcServer.Protocol["Service"],
): RpcServer.Protocol["Service"] => ({
	...protocol,
	run: (handle) =>
		protocol.run((clientId, message) => {
			const handling = handle(clientId, message);
			if (message._tag !== "Request") return handling;
			const method = message.tag;
			return /^(Get|List|Subscribe|Search|Find)/.test(method) ||
				method === "ResolveSession" ||
				method === "ResolveSessionMode" ||
				method === "ResolveClaudeSettings" ||
				method === "InspectSessionWorktrees" ||
				method === "PreviewContinuation" ||
				method === "QuotaForAccounts" ||
				method === "LoadMoreHistory" ||
				method === "DetectProxy"
				? withReadRequest(handling, method)
				: handling;
		}),
});

/**
 * Caches a slow lookup, such as a subprocess, so reads never wait on it after
 * the first. The lookup starts at once. A read that comes before it finishes
 * waits and shares it; later reads get the last value at once and refresh it
 * in the background, outside the request, once it is `ttl` old. Failures
 * aren't kept: the next read tries again. `refresh` waits for a new lookup,
 * for writes that just changed the value.
 */
export const cachedForReads = <A, E, R>(
	lookup: Effect.Effect<A, E, R>,
	ttl: Duration.Input,
) =>
	Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const lock = yield* Semaphore.make(1);
		let latest: { value: A; at: number } | undefined;
		const keep = Effect.gen(function* () {
			const value = yield* lookup;
			latest = { value, at: yield* Clock.currentTimeMillis };
			return value;
		});
		// Lookups run in the owner's scope, outside any request: a read that
		// goes away doesn't cancel one.
		const detached = <B, E2>(effect: Effect.Effect<B, E2, R>) =>
			effect.pipe(
				Effect.provideService(ReadRequest, undefined),
				Effect.forkIn(scope),
			);
		const fill = lock.withPermits(1)(
			Effect.suspend(() => (latest ? Effect.succeed(latest.value) : keep)),
		);
		yield* detached(fill.pipe(Effect.ignore({ log: "Warn" })));
		const get = Effect.gen(function* () {
			const last = latest;
			if (!last) return yield* Fiber.join(yield* detached(fill));
			if ((yield* Clock.currentTimeMillis) - last.at >= Duration.toMillis(ttl))
				yield* detached(
					lock
						.withPermitsIfAvailable(1)(keep)
						.pipe(Effect.ignore({ log: "Warn" })),
				);
			return last.value;
		});
		return { get, refresh: lock.withPermits(1)(keep) };
	});
