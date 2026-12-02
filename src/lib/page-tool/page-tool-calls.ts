// The daemon's answer to the page tool calls runners forward for their
// sessions. Every call reads Daemon Settings again, since a runner declares the
// tools once, at its start. A Run's stop or its session's deletion cancels the
// calls still in flight, and a cancelled call records nothing.

import { Deferred, Effect, Fiber, type Scope } from "effect";
import type { PageToolReply } from "../contracts/page.js";
import { PAGE_CALL_DEADLINE_MS } from "../contracts/page-constants.js";
import type { PageTool } from "../domain/daemon/Services/page-tool.js";
import type { ConduitToolCall } from "../provider/runner/runner-protocol.js";

export interface PageToolCalls {
	/** Daemon Settings has page tools on: a runner starting now declares them. */
	readonly enabled: Effect.Effect<boolean>;
	/** Never fails: a problem is a reply the agent can act on. */
	readonly call: (
		sessionId: string,
		call: ConduitToolCall,
	) => Effect.Effect<PageToolReply>;
	/**
	 * Cancels a session's calls in flight, those of the named Runs or every one,
	 * and returns once they have settled: their answers go out before a stop.
	 */
	readonly cancel: (
		sessionId: string,
		runIds?: readonly string[],
	) => Effect.Effect<void>;
}

const failed = (error: string): PageToolReply => ({ ok: false, error });

const STOPPED = "The Run was stopped, so the page was not published.";

/**
 * A call in flight. Its publish claims it in the transaction that stores the
 * page, and a stop lands only on a call not yet claimed, so the answer always
 * matches what was stored.
 */
interface Entry {
	readonly sessionId: string;
	readonly runId: string;
	/** Completed with the answer for a call stopped before its claim. */
	readonly stopped: Deferred.Deferred<string>;
	readonly settled: Deferred.Deferred<void>;
	claimed: boolean;
}

const claim = (entry: Entry) =>
	Effect.sync(() => {
		entry.claimed = !Deferred.isDoneUnsafe(entry.stopped);
		return entry.claimed;
	});

const stop = (entry: Entry, answer: string) =>
	Effect.suspend(() =>
		entry.claimed ? Effect.void : Deferred.succeed(entry.stopped, answer),
	);

export const makePageToolCalls = (deps: {
	readonly publish: PageTool["Service"]["publish"];
	/** Daemon Settings has page tools on. */
	readonly enabled: Effect.Effect<boolean>;
	/** Owns publishes still running after their call has answered. */
	readonly scope: Scope.Scope;
}): PageToolCalls => {
	const inFlight = new Set<Entry>();
	// A call can reach the daemon after its Run's stop, sent before the runner
	// heard of it.
	const stoppedRuns = new Set<string>();

	const publish = (
		sessionId: string,
		{ runId, arguments: args }: ConduitToolCall,
		claim: Effect.Effect<boolean>,
	) =>
		deps.publish({ sessionId, runId, args, claim }).pipe(
			Effect.map(
				({ pageId, check }): PageToolReply => ({
					ok: true,
					content: [
						{
							type: "text",
							text: JSON.stringify({
								pageId,
								shown:
									"The page is shown to the user above your reply. Do not restate or summarise it.",
								check,
							}),
						},
					],
				}),
			),
			Effect.catchTag(
				[
					"PageCallStopped",
					"PageInputInvalid",
					"PageSessionUnavailable",
					"PageLayoutRejected",
					"PageTooLarge",
				],
				(error) => Effect.succeed(failed(error.message)),
				(error) =>
					Effect.logWarning("A page could not be published", error).pipe(
						Effect.as(
							failed(
								"Conduit could not store the page. Call html_render again.",
							),
						),
					),
			),
		);

	return {
		enabled: deps.enabled,
		call: (sessionId, call) =>
			Effect.gen(function* () {
				if (!(yield* deps.enabled))
					return failed(
						"Page tools are turned off in conduit's Daemon Settings, so the page was not published.",
					);
				if (call.toolName !== "html_render")
					return failed(`${call.toolName} is not available yet.`);
				const entry: Entry = {
					sessionId,
					runId: call.runId,
					stopped: yield* Deferred.make<string>(),
					settled: yield* Deferred.make<void>(),
					claimed: false,
				};
				return yield* Effect.acquireUseRelease(
					Effect.sync(() => inFlight.add(entry)),
					() =>
						Effect.gen(function* () {
							if (stoppedRuns.has(call.runId)) return failed(STOPPED);
							// Forked, since storing is uninterruptible: a stop or the
							// deadline answers at once, and the claim keeps the publish
							// from storing anything after that.
							const publishing = yield* Effect.forkIn(
								publish(sessionId, call, claim(entry)),
								deps.scope,
							);
							return yield* Effect.raceFirst(
								Fiber.join(publishing),
								Deferred.await(entry.stopped).pipe(
									Effect.timeoutOrElse({
										duration: PAGE_CALL_DEADLINE_MS,
										orElse: () =>
											stop(
												entry,
												"Publishing the page took too long, so it was not published. Call html_render again.",
											).pipe(Effect.andThen(Deferred.await(entry.stopped))),
									}),
									Effect.map(failed),
								),
							);
						}),
					// Whatever ended the call, its publish can no longer store a page.
					() =>
						stop(entry, STOPPED).pipe(
							Effect.andThen(Effect.sync(() => inFlight.delete(entry))),
							Effect.andThen(Deferred.succeed(entry.settled, undefined)),
						),
				);
			}),
		// Fences the Runs and takes the calls in flight in one step, so a call
		// registering in between cannot miss both.
		cancel: (sessionId, runIds) =>
			Effect.suspend(() => {
				for (const runId of runIds ?? []) stoppedRuns.add(runId);
				return Effect.forEach(
					[...inFlight].filter(
						(entry) =>
							entry.sessionId === sessionId &&
							(runIds === undefined || runIds.includes(entry.runId)),
					),
					(entry) =>
						stop(entry, STOPPED).pipe(
							Effect.andThen(Deferred.await(entry.settled)),
						),
					{ discard: true, concurrency: "unbounded" },
				);
			}),
	};
};
