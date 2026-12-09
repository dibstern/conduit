// The daemon's answer to the page tool calls runners forward for their
// sessions. Every call reads Daemon Settings again, since a runner declares the
// tools once, at its start. A Run's stop or its session's deletion cancels the
// calls still in flight, and a cancelled call records nothing.

import { Deferred, Effect, Fiber, type Scope } from "effect";
import type { PageToolName, PageToolReply } from "../contracts/page.js";
import {
	PAGE_CALL_DEADLINE_MS,
	PAGE_LOAD_BUDGET_MS,
} from "../contracts/page-constants.js";
import type { PageBrowserError } from "../domain/daemon/Services/page-browser.js";
import type {
	PageCall,
	PageTool,
} from "../domain/daemon/Services/page-tool.js";
import type { ConduitToolCall } from "../provider/conduit-tools.js";

export interface PageToolCalls {
	/** Daemon Settings has page tools on: a runner starting now declares them. */
	readonly enabled: Effect.Effect<boolean>;
	/** Never fails: a problem is a reply the agent can act on. */
	readonly call: (
		sessionId: string,
		call: ConduitToolCall & {
			readonly toolName: PageToolName;
			readonly runId: string;
		},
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

/** What each tool does to a page, for its answers. */
const OUTCOME = {
	html_render: { done: "published", doing: "Publishing" },
	html_preview: { done: "previewed", doing: "Previewing" },
} as const satisfies Record<PageToolName, { done: string; doing: string }>;

const stoppedAnswer = (tool: PageToolName) =>
	`The Run was stopped, so the page was not ${OUTCOME[tool].done}.`;

const browserTrouble = (
	tool: PageToolName,
	error: PageBrowserError,
): string => {
	switch (error._tag) {
		case "PageBrowserBusy":
			return `Conduit's page browser is busy with other pages. Call ${tool} again shortly.`;
		case "PageBrowserInstalling":
			return `${error.reason} Call ${tool} again shortly.`;
		case "PageBrowserUnavailable":
			return error.reason;
		case "PageBrowserTimedOut":
			return `The page did not finish loading within ${PAGE_LOAD_BUDGET_MS / 1000} s, so it was not ${OUTCOME[tool].done}. Look for a script that never yields, such as an endless loop.`;
		case "PageBrowserCrashed":
			return `Conduit's page browser crashed while loading the page. Call ${tool} again.`;
	}
};

const BROWSER_TROUBLE = [
	"PageBrowserBusy",
	"PageBrowserInstalling",
	"PageBrowserUnavailable",
	"PageBrowserTimedOut",
	"PageBrowserCrashed",
] as const;

/**
 * A call in flight. Its publish claims it in the transaction that stores the
 * page, and a stop lands only on a call not yet claimed, so the answer always
 * matches what was stored.
 */
interface Entry {
	readonly sessionId: string;
	readonly runId: string;
	readonly tool: PageToolName;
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
	readonly preview: PageTool["Service"]["preview"];
	/** Daemon Settings has page tools on. */
	readonly enabled: Effect.Effect<boolean>;
	/** Owns publishes still running after their call has answered. */
	readonly scope: Scope.Scope;
}): PageToolCalls => {
	const inFlight = new Set<Entry>();
	// A call can reach the daemon after its Run's stop, sent before the runner
	// heard of it.
	const stoppedRuns = new Set<string>();

	const publish = (call: PageCall) =>
		deps.publish(call).pipe(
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
			Effect.catchTag(BROWSER_TROUBLE, (error) =>
				Effect.succeed(failed(browserTrouble("html_render", error))),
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

	const preview = (call: PageCall) =>
		deps.preview(call).pipe(
			Effect.map(
				({
					previewed: { previewId, appearance, check },
					screenshots,
				}): PageToolReply => ({
					ok: true,
					content: [
						{
							type: "text",
							text: JSON.stringify({ previewId, appearance, check }),
						},
						...screenshots.map((png) => ({
							type: "image" as const,
							mimeType: "image/png" as const,
							data: Buffer.from(png).toString("base64"),
						})),
					],
				}),
			),
			Effect.catchTag(BROWSER_TROUBLE, (error) =>
				Effect.succeed(failed(browserTrouble("html_preview", error))),
			),
			Effect.catchTag(
				[
					"PageCallStopped",
					"PageInputInvalid",
					"PageSessionUnavailable",
					"PageTooLarge",
				],
				(error) => Effect.succeed(failed(error.message)),
				(error) =>
					Effect.logWarning("A page could not be previewed", error).pipe(
						Effect.as(
							failed(
								"Conduit could not store the preview. Call html_preview again.",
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
						`Page tools are turned off in conduit's Daemon Settings, so the page was not ${OUTCOME[call.toolName].done}.`,
					);
				const tool = call.toolName;
				const entry: Entry = {
					sessionId,
					runId: call.runId,
					tool,
					stopped: yield* Deferred.make<string>(),
					settled: yield* Deferred.make<void>(),
					claimed: false,
				};
				return yield* Effect.acquireUseRelease(
					Effect.sync(() => inFlight.add(entry)),
					() =>
						Effect.gen(function* () {
							if (stoppedRuns.has(call.runId))
								return failed(stoppedAnswer(tool));
							const input: PageCall = {
								sessionId,
								runId: call.runId,
								args: call.arguments,
								claim: claim(entry),
							};
							// Forked, since storing is uninterruptible: a stop or the
							// deadline answers at once, and the claim keeps the call
							// from storing anything after that.
							const working = yield* Effect.forkIn(
								tool === "html_render" ? publish(input) : preview(input),
								deps.scope,
							);
							return yield* Effect.raceFirst(
								Fiber.join(working),
								Deferred.await(entry.stopped).pipe(
									Effect.timeoutOrElse({
										duration: PAGE_CALL_DEADLINE_MS,
										orElse: () =>
											stop(
												entry,
												`${OUTCOME[tool].doing} the page took too long, so it was not ${OUTCOME[tool].done}. Call ${tool} again.`,
											).pipe(Effect.andThen(Deferred.await(entry.stopped))),
									}),
									Effect.map(failed),
								),
							).pipe(
								// A call answered unclaimed frees its browser pages
								// now; one that finished is unaffected.
								Effect.ensuring(
									Effect.forkIn(Fiber.interrupt(working), deps.scope),
								),
							);
						}),
					// Whatever ended the call, its publish can no longer store a page.
					() =>
						stop(entry, stoppedAnswer(tool)).pipe(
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
						stop(entry, stoppedAnswer(entry.tool)).pipe(
							Effect.andThen(Deferred.await(entry.settled)),
						),
					{ discard: true, concurrency: "unbounded" },
				);
			}),
	};
};
