/*
 * Failure modes, recorded before the test (conduit-test-6zn97.1). A store
 * written before refs holds html_render's page id and html_preview's preview id
 * under their own keys, on tool.completed events and on projected parts.
 * - Such an event no longer decodes, so replaying the store stops at it.
 * - It decodes but its id is dropped, so the replayed html_render row loses its
 *   page card and the html_preview row its preview.
 * - A part projected before refs keeps the id under its own key, and the
 *   history read, which passes the browser only the keys it knows, drops it.
 * - The id lands on the wrong tag: a page read as a preview, or the reverse.
 * - A fork of a session projected before refs inherits no page or preview.
 */
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import {
	type PageCheckReport,
	PageId,
	PageRefSchema,
	PreviewId,
} from "../../../src/lib/contracts/page.js";
import { historyToChatMessages } from "../../../src/lib/frontend/utils/history-logic.js";
import {
	toolPageId,
	toolPreviewId,
} from "../../../src/lib/frontend/utils/turns.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { readForkSource } from "../../../src/lib/persistence/fork-history.js";
import { messageRowsToHistory } from "../../../src/lib/persistence/session-history-adapter.js";

const SESSION_ID = "ses_legacy_pages";
const MESSAGE_ID = "msg_legacy_pages";
const PAGE_ID = PageId.make("a".repeat(64));
const PREVIEW_ID = PreviewId.make("b".repeat(64));
const check: PageCheckReport = {
	width: 714,
	missingImages: { entries: [], dropped: 0 },
	layoutFindings: { entries: [], dropped: 0 },
	loads: {},
};
const ref = (char: string, mime: "text/html" | "image/png") =>
	Schema.decodeUnknownSync(PageRefSchema)({
		attachmentHash: char.repeat(64),
		mime,
	});

// The events as the translators wrote them before refs: each id under its own key.
const legacyRender = {
	messageId: MESSAGE_ID,
	partId: "part_render",
	result: JSON.stringify({ pageId: PAGE_ID }),
	duration: 1,
	pageId: PAGE_ID,
};
const legacyPreview = {
	messageId: MESSAGE_ID,
	partId: "part_preview",
	result: JSON.stringify({ previewId: PREVIEW_ID }),
	duration: 1,
	previewId: PREVIEW_ID,
};
const started = (partId: string, toolName: string) =>
	canonicalEvent("tool.started", SESSION_ID, {
		messageId: MESSAGE_ID,
		partId,
		callId: `call_${partId}`,
		toolName,
		input: { tool: "Unknown", name: toolName, raw: { title: "Report" } },
	});
const legacyEvents = [
	canonicalEvent("session.created", SESSION_ID, {
		sessionId: SESSION_ID,
		title: "Pages",
		provider: "claude",
	}),
	canonicalEvent("message.created", SESSION_ID, {
		sessionId: SESSION_ID,
		messageId: MESSAGE_ID,
		role: "assistant",
	}),
	started("part_render", "html_render"),
	{
		...canonicalEvent("tool.completed", SESSION_ID, legacyRender),
		data: legacyRender,
	},
	started("part_preview", "html_preview"),
	{
		...canonicalEvent("tool.completed", SESSION_ID, legacyPreview),
		data: legacyPreview,
	},
	canonicalEvent("page.published", SESSION_ID, {
		runId: "run",
		pageId: PAGE_ID,
		page: ref("c", "text/html"),
		title: "Report",
		heights: [{ width: 292, light: 900, dark: 910 }],
		check,
	}),
	canonicalEvent("page.previewed", SESSION_ID, {
		runId: "run",
		previewId: PREVIEW_ID,
		width: 714,
		appearance: "light",
		screenshots: { light: [ref("d", "image/png")] },
		check,
	}),
];

/** What the browser shows: each tool row's page card or preview, and the rows they read. */
const shown = (sessionId: string) =>
	Effect.gen(function* () {
		const read = yield* ReadQueryEffectTag;
		const { messages } = yield* read.readSessionTranscriptPage(sessionId, {
			limit: 10,
		});
		const history = messageRowsToHistory(messages, { pageSize: 10 });
		const through = { through: Number.MAX_SAFE_INTEGER };
		return {
			tools: historyToChatMessages(history.messages).flatMap((message) =>
				message.type === "tool"
					? [[message.name, toolPageId(message), toolPreviewId(message)]]
					: [],
			),
			pages: (yield* read.readPages(sessionId, through)).map(
				(page) => page.pageId,
			),
			previews: (yield* read.readPreviews(sessionId, through)).map(
				(preview) => preview.previewId,
			),
		};
	});

const expected = {
	tools: [
		["html_render", PAGE_ID, undefined],
		["html_preview", undefined, PREVIEW_ID],
	],
	pages: [PAGE_ID],
	previews: [PREVIEW_ID],
};

it.effect(
	"a store written before refs shows the same html page and preview rows",
	() =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const store = yield* EventStoreEffectTag;
			yield* store.appendBatch(legacyEvents);
			expect(
				yield* sql<{ data: string }>`SELECT data FROM events
					WHERE type = 'tool.completed' ORDER BY sequence`,
			).toEqual([
				{ data: JSON.stringify(legacyRender) },
				{ data: JSON.stringify(legacyPreview) },
			]);

			// Replayed from the legacy events.
			yield* (yield* ProjectionRunnerEffectTag).recover();
			expect(yield* shown(SESSION_ID)).toEqual(expected);
			const read = (yield* store.readBySession(SESSION_ID)).filter(
				(event) => event.type === "tool.completed",
			);
			expect(read.map((event) => event.data)).toEqual([
				expect.objectContaining({ refs: { _tag: "page", pageId: PAGE_ID } }),
				expect.objectContaining({
					refs: { _tag: "preview", previewId: PREVIEW_ID },
				}),
			]);
			expect(
				read.map(
					(event) => "pageId" in event.data || "previewId" in event.data,
				),
			).toEqual([false, false]);

			// Projected before refs: the parts hold the ids as the old projector wrote them.
			yield* sql`UPDATE message_parts
				SET metadata = json_set(json_remove(metadata, '$.refs'), '$.pageId', ${PAGE_ID})
				WHERE id = 'part_render'`;
			yield* sql`UPDATE message_parts
				SET metadata = json_set(json_remove(metadata, '$.refs'), '$.previewId', ${PREVIEW_ID})
				WHERE id = 'part_preview'`;
			expect(
				yield* sql`SELECT metadata FROM message_parts WHERE metadata LIKE '%refs%'`,
			).toEqual([]);
			expect(yield* shown(SESSION_ID)).toEqual(expected);

			// A fork of those parts inherits the page and the preview.
			const forkId = "ses_legacy_pages_fork";
			const source = yield* readForkSource(SESSION_ID, { sideThread: false });
			yield* (yield* makeCommitAndSignal)([
				canonicalEvent("session.created", forkId, {
					sessionId: forkId,
					title: "Pages fork",
					provider: "claude",
					forkedFrom: SESSION_ID,
					inheritsHistory: true,
					forkPointMessageId: source.boundary.messageId,
					forkPointTimestamp: source.boundary.createdAt,
				}),
			]);
			expect(yield* shown(forkId)).toEqual(expected);
		}).pipe(
			Effect.provide(makePersistenceEffectLayer(":memory:", "test-project")),
		),
);
