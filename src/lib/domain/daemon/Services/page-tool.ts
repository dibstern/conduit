// ─── Page Tool ──────────────────────────────────────────────────────────────
// What html_render and html_preview do, behind the provider tool wiring.
// Publish prepares the page, rejects layouts a growing frame cannot hold, loads
// it in the Page Browser in both appearances to check it and measure its height
// at every card width, then stores the page and records page.published in one
// transaction. Preview prepares the page, loads it in the Page Browser in each
// appearance asked for, then stores the screenshots and records page.previewed
// the same way.

import { Context, Data, type Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { PageCheckReport } from "../../../contracts/page.js";
import type { PageTooLarge } from "../../../page-tool/prepare-page.js";
import type { AttachmentMissing } from "../../../persistence/attachment-store.js";
import type { CommitAndSignalFailure } from "../../../persistence/effect/commit-and-signal.js";
import type { ReadQueryEffectError } from "../../../persistence/effect/read-query-effect.js";
import type { EventPayloadMap } from "../../../persistence/events.js";
import type { PageBrowserError } from "./page-browser.js";

export { PageTooLarge } from "../../../page-tool/prepare-page.js";

export class PageInputInvalid extends Data.TaggedError("PageInputInvalid")<{
	readonly issue: string;
}> {
	get message(): string {
		return `The page tool's input is invalid: ${this.issue}`;
	}
}

export class PageSessionUnavailable extends Data.TaggedError(
	"PageSessionUnavailable",
)<{ readonly sessionId: string }> {
	get message(): string {
		return `Session "${this.sessionId}" has no project to read its folders from`;
	}
}

/** Publish refuses a page the layout scan flags, naming every finding. */
export class PageLayoutRejected extends Data.TaggedError("PageLayoutRejected")<{
	readonly findings: PageCheckReport["layoutFindings"];
}> {
	get message(): string {
		const { entries, dropped } = this.findings;
		const named = entries.map(({ kind, excerpt }) => `${excerpt} (${kind})`);
		if (dropped > 0) named.push(`and ${dropped} more`);
		return `The page sizes itself from the viewport, and the card grows to fit the page, so it would grow again and again: ${named.join("; ")}. Let the content set the height, or use fixed pixel heights.`;
	}
}

/** The caller gave up on the publish before it could store the page. */
export class PageCallStopped extends Data.TaggedError("PageCallStopped") {
	get message(): string {
		return "The call was stopped before the page was stored";
	}
}

export type PagePublished = EventPayloadMap["page.published"];
export type PagePreviewed = EventPayloadMap["page.previewed"];

export interface PageCall {
	readonly sessionId: string;
	readonly runId: string;
	/** The tool's arguments, as the agent sent them. */
	readonly args: unknown;
	/**
	 * Asked first in the transaction: false stores nothing and fails
	 * with PageCallStopped.
	 */
	readonly claim?: Effect.Effect<boolean>;
}

type PageCallError =
	| PageCallStopped
	| PageInputInvalid
	| PageSessionUnavailable
	| PageTooLarge
	| ReadQueryEffectError
	| CommitAndSignalFailure
	| SqlError;

export class PageTool extends Context.Service<
	PageTool,
	{
		/**
		 * Publish a page for a session's Run. Publishing a page the session
		 * already has records nothing and returns the first record.
		 */
		readonly publish: (
			input: PageCall,
		) => Effect.Effect<
			PagePublished,
			PageCallError | PageLayoutRejected | PageBrowserError
		>;
		/**
		 * Preview a page for a session's Run: the report and screenshots, light
		 * then dark, top to bottom. Previewing what the session already previewed
		 * records nothing and returns the first record.
		 */
		readonly preview: (input: PageCall) => Effect.Effect<
			{
				readonly previewed: PagePreviewed;
				readonly screenshots: readonly Uint8Array[];
			},
			PageCallError | PageBrowserError | AttachmentMissing
		>;
	}
>()("PageTool") {}
