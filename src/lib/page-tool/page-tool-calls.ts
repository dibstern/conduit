// The daemon's answer to the page tool calls runners forward for their
// sessions. Every call reads Daemon Settings again, since a runner declares the
// tools once, at its start. A Run's stop or its session's deletion cancels the
// calls still in flight, and a cancelled call records nothing.

import { Deferred, Effect } from "effect";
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

export const makePageToolCalls = (deps: {
	readonly publish: PageTool["Service"]["publish"];
	/** Daemon Settings has page tools on. */
	readonly enabled: Effect.Effect<boolean>;
}): PageToolCalls => {
	const inFlight = new Set<{
		readonly sessionId: string;
		readonly runId: string;
		readonly cancelled: Deferred.Deferred<void>;
		readonly settled: Deferred.Deferred<void>;
	}>();

	const publish = (
		sessionId: string,
		{ runId, arguments: args }: ConduitToolCall,
	) =>
		deps.publish({ sessionId, runId, args }).pipe(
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
			Effect.timeoutOrElse({
				duration: PAGE_CALL_DEADLINE_MS,
				orElse: () =>
					Effect.succeed(
						failed(
							"Publishing the page took too long, so it was not published. Call html_render again.",
						),
					),
			}),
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
				const entry = {
					sessionId,
					runId: call.runId,
					cancelled: yield* Deferred.make<void>(),
					settled: yield* Deferred.make<void>(),
				};
				return yield* Effect.acquireUseRelease(
					Effect.sync(() => inFlight.add(entry)),
					() =>
						Effect.raceFirst(
							publish(sessionId, call),
							Deferred.await(entry.cancelled).pipe(
								Effect.as(
									failed("The Run was stopped, so the page was not published."),
								),
							),
						),
					() =>
						Effect.sync(() => inFlight.delete(entry)).pipe(
							Effect.andThen(Deferred.succeed(entry.settled, undefined)),
						),
				);
			}),
		cancel: (sessionId, runIds) =>
			Effect.forEach(
				[...inFlight].filter(
					(entry) =>
						entry.sessionId === sessionId &&
						(runIds === undefined || runIds.includes(entry.runId)),
				),
				(entry) =>
					Deferred.succeed(entry.cancelled, undefined).pipe(
						Effect.andThen(Deferred.await(entry.settled)),
					),
				{ discard: true, concurrency: "unbounded" },
			),
	};
};
