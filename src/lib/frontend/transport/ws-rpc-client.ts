import { Effect, Option, Result } from "effect";
import type { Rpc, RpcGroup } from "effect/rpc";
import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError";
import type { InputDraftKey } from "../../contracts/ws-rpc.js";
import * as Failure from "../../effect/failure-classification.js";
import {
	localId,
	ownerOf,
	scopeFields,
	wireDraft,
} from "../stores/environment-session.svelte.js";
import type { Machine } from "./environments.svelte.js";
import { runTransportEffect } from "./runtime.js";
import { WsRpcClients } from "./shared-client.js";
import type { WsRpcGroup } from "./ws-rpc.js";

export type { GoalDetails } from "../../contracts/ws-rpc.js";
// Keep the public URL helper available to existing callers.
export { makeWsRpcUrl, type WsRpcLocation } from "./shared-client.js";

type Rpcs = RpcGroup.Rpcs<typeof WsRpcGroup>;
type UnaryTag = {
	[T in Rpcs["_tag"]]: [Rpc.IsStream<Rpcs, T>] extends [never] ? T : never;
}[Rpcs["_tag"]];
type Payloads = {
	[T in UnaryTag]: Rpc.PayloadConstructor<Extract<Rpcs, { readonly _tag: T }>>;
};
type Payload<T extends UnaryTag> = Payloads[T];
type Success<T extends UnaryTag> = Rpc.Success<
	Extract<Rpcs, { readonly _tag: T }>
>;
type Declared<T extends UnaryTag> = Rpc.Error<
	Extract<Rpcs, { readonly _tag: T }>
>;

class RpcCallFailed extends RpcClientError {
	override get message(): string {
		return "RPC call failed";
	}

	override get cause(): unknown {
		return this.reason.cause;
	}
}

// Only these contract fields identify a session, project or draft. Never
// walk arbitrary user content (prompts, file names or tool arguments).
function draftKey(value: unknown): value is InputDraftKey {
	if (!value || typeof value !== "object") return false;
	return (
		("session" in value && typeof value.session === "string") ||
		("draft" in value && typeof value.draft === "string")
	);
}
function addressed(payload: Payload<UnaryTag>) {
	const next: Record<string, unknown> = {};
	const owners = new Set<ReturnType<typeof ownerOf>>();
	function take(id: string) {
		owners.add(ownerOf(id));
		return localId(id);
	}
	for (const [field, value] of Object.entries(payload)) {
		if (
			typeof value === "string" &&
			[
				"sessionId",
				"projectSlug",
				"draftId",
				"requestId",
				"toolId",
				"tabId",
			].includes(field)
		)
			next[field] = take(value);
		else if (
			["key", "draftKey", "restoreTo"].includes(field) &&
			draftKey(value)
		) {
			next[field] = wireDraft(value, take);
		}
	}
	if (owners.size > 1)
		throw new DOMException("Conflicting machines", "AbortError");
	const [machine] = owners;
	if (!machine) return;
	return { machine, payload: { ...payload, ...next } };
}

function scopeReply<T>(
	profile: Parameters<typeof scopeFields>[0],
	result: T,
): T {
	if (result && typeof result === "object" && !Array.isArray(result))
		return scopeFields(profile, result, "sessionId", "projectSlug", "tabId");
	return result;
}
/** Call through the address on the operation. Unqualified requests are local. */
export function rpcEffect<T extends UnaryTag>(
	tag: T,
	payload: Payload<T>,
	target?: Machine,
): Effect.Effect<Success<T>, Declared<T> | RpcClientError, WsRpcClients>;
export function rpcEffect(
	tag: UnaryTag,
	payload: Payload<UnaryTag>,
	target?: Machine,
) {
	const epoch = target?.signal;
	return Effect.gen(function* () {
		const clients = yield* WsRpcClients;
		const remote = target ? { machine: target, payload } : addressed(payload);
		if (!remote) {
			const { control } = yield* clients.forProject("");
			return yield* control(tag, payload);
		}
		const { machine } = remote;
		const signal = epoch ?? machine.signal;
		signal.throwIfAborted();
		const sockets = yield* Effect.promise(() => machine.forProject(""));
		signal.throwIfAborted();
		const result = yield* sockets.control(tag, remote.payload);
		signal.throwIfAborted();
		return scopeReply(machine.profile, result);
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.flatMap(Failure.isInterruptedByCaller, (byCaller) => {
				if (byCaller) return Effect.failCause(cause);
				const failure = Failure.soleFailure(cause);
				if (Option.isSome(failure)) return Effect.fail(failure.value);
				return Effect.fail(
					new RpcCallFailed({
						reason: new RpcClientDefect({
							message: "RPC call failed",
							cause: Failure.squashCause(cause),
						}),
					}),
				);
			}),
		),
	);
}

export async function rpc<T extends UnaryTag>(
	tag: T,
	payload: Payload<T>,
	target?: Machine,
): Promise<Success<T>> {
	const result = await runTransportEffect(
		Effect.result(rpcEffect(tag, payload, target)),
	);
	if (Result.isFailure(result)) throw result.failure;
	return result.success;
}
