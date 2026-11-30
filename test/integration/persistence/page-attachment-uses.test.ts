/*
 * Failure modes, recorded before the test (conduit-test-1h0n3.1):
 * - A page ref's key is not attachmentHash, so the 0080 triggers never index it
 *   and the sweep deletes a published page's HTML.
 * - Screenshot refs nest inside per-theme arrays the triggers do not walk.
 * - The event store's CanonicalEventSchema rejects the page payloads, or decodes
 *   them back with a ref or id changed.
 * - A ref naming a hash with no stored blob creates a use anyway.
 * - Deleting the event leaves the use behind, so the blob is never freed.
 * - The payload schema accepts a malformed ref (unknown MIME, non-hex hash).
 */
import { createHash } from "node:crypto";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import {
	type PageCheckReport,
	PagePreviewedPayloadSchema,
	PagePublishedPayloadSchema,
} from "../../../src/lib/contracts/page.js";
import { sweepAttachments } from "../../../src/lib/persistence/attachment-store.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { createEventId } from "../../../src/lib/persistence/events.js";

const check: PageCheckReport = {
	width: 714,
	missingImages: { entries: [], dropped: 0 },
	layoutFindings: { entries: [], dropped: 0 },
	loads: {},
};

const storeBlob = (mime: string, text: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const bytes = Buffer.from(text);
		const hash = createHash("sha256")
			.update(mime)
			.update("\0")
			.update(bytes)
			.digest("hex");
		yield* sql`INSERT INTO attachment_blobs (hash, mime, size, bytes, created_at)
			VALUES (${hash}, ${mime}, ${bytes.length}, ${bytes}, 1)`;
		return hash;
	});

it.effect(
	"page events keep their page and screenshot blobs through attachment uses",
	() =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`INSERT INTO sessions (id, provider, project_id, created_at, updated_at)
				VALUES ('session', 'claude', 'test-project', 1, 1)`;
			const html = yield* storeBlob("text/html", "<h1>Report</h1>");
			const light = yield* storeBlob("image/png", "light tile");
			const dark = yield* storeBlob("image/png", "dark tile");
			const unstored = "f".repeat(64);

			const published = Schema.decodeUnknownSync(PagePublishedPayloadSchema)({
				runId: "run",
				pageId: "a".repeat(64),
				page: { attachmentHash: html, mime: "text/html" },
				title: "Report",
				heights: [{ width: 292, light: 900, dark: 910 }],
				check,
			});
			const previewed = Schema.decodeUnknownSync(PagePreviewedPayloadSchema)({
				runId: "run",
				previewId: "b".repeat(64),
				width: 714,
				appearance: "both",
				screenshots: {
					light: [{ attachmentHash: light, mime: "image/png" }],
					dark: [
						{ attachmentHash: dark, mime: "image/png" },
						{ attachmentHash: unstored, mime: "image/png" },
					],
				},
				check,
			});
			const events = yield* EventStoreEffectTag;
			const base = {
				sessionId: "session",
				metadata: {},
				provider: "claude",
				createdAt: 2,
			} as const;
			const storedPublished = yield* events.append({
				...base,
				eventId: createEventId(),
				type: "page.published",
				data: published,
			});
			const storedPreviewed = yield* events.append({
				...base,
				eventId: createEventId(),
				type: "page.previewed",
				data: previewed,
			});
			expect(storedPublished.data).toEqual(published);
			expect(storedPreviewed.data).toEqual(previewed);

			const uses = yield* sql<{
				eventId: string;
				hash: string;
			}>`SELECT source_row_key AS eventId, hash FROM attachment_uses
				WHERE source_table = 'events' AND source_column = 'data'
				ORDER BY hash`;
			expect(uses).toEqual(
				[
					{ eventId: storedPublished.eventId, hash: html },
					{ eventId: storedPreviewed.eventId, hash: light },
					{ eventId: storedPreviewed.eventId, hash: dark },
				].sort((a, b) => a.hash.localeCompare(b.hash)),
			);

			const blobs = sql<{
				hash: string;
			}>`SELECT hash FROM attachment_blobs ORDER BY hash`;
			yield* sweepAttachments;
			expect(yield* blobs).toHaveLength(3);
			yield* sql`DELETE FROM events`;
			expect(yield* sql`SELECT 1 FROM attachment_uses`).toEqual([]);
			yield* sweepAttachments;
			expect(yield* blobs).toEqual([]);
		}).pipe(
			Effect.provide(makePersistenceEffectLayer(":memory:", "test-project")),
		),
);

it("page payloads reject a ref outside the page MIME types or with a bad hash", () => {
	const decode = Schema.decodeUnknownExit(PagePublishedPayloadSchema);
	const payload = (page: unknown) => ({
		runId: "run",
		pageId: "a".repeat(64),
		page,
		title: "Report",
		heights: [],
		check,
	});
	expect(
		decode(payload({ attachmentHash: "c".repeat(64), mime: "text/html" }))._tag,
	).toBe("Success");
	expect(
		decode(payload({ attachmentHash: "c".repeat(64), mime: "image/jpeg" }))
			._tag,
	).toBe("Failure");
	expect(
		decode(payload({ attachmentHash: "C".repeat(64), mime: "text/html" }))._tag,
	).toBe("Failure");
});
