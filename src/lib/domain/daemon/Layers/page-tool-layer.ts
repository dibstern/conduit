import { Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
	HtmlPreviewArgsSchema,
	HtmlRenderArgsSchema,
	type PageId,
	PagePreviewedPayloadSchema,
	PagePublishedPayloadSchema,
	type PreviewId,
} from "../../../contracts/page.js";
import { SessionWorkspaceSchema } from "../../../contracts/session-workspace.js";
import {
	pageIdOf,
	preparePage,
	previewIdOf,
} from "../../../page-tool/prepare-page.js";
import { checkPage, previewPage } from "../../../page-tool/preview-page.js";
import { makeUnboundCommitAndSignal } from "../../../persistence/effect/commit-and-signal.js";
import {
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../persistence/effect/event-store-effect.js";
import { ReadQueryEffectTag } from "../../../persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../persistence/events.js";
import { sessionFolders } from "../../../session/session-workspace.js";
import { AttachmentStoreTag } from "../../persistence/Services/attachment-store.js";
import { PageBrowser } from "../Services/page-browser.js";
import {
	type PageCall,
	PageCallStopped,
	PageInputInvalid,
	PageLayoutRejected,
	type PagePreviewed,
	type PagePublished,
	PageSessionUnavailable,
	PageTool,
} from "../Services/page-tool.js";
import { ProjectContext } from "../Services/project-context.js";

const decodeArgs = Schema.decodeUnknownEffect(HtmlRenderArgsSchema);
const decodePreviewArgs = Schema.decodeUnknownEffect(HtmlPreviewArgsSchema);
const decodeWorkspace = Schema.decodeUnknownOption(
	Schema.fromJsonString(SessionWorkspaceSchema),
);
const decodePublished = Schema.decodeUnknownEffect(
	Schema.fromJsonString(PagePublishedPayloadSchema),
);
const decodePreviewed = Schema.decodeUnknownEffect(
	Schema.fromJsonString(PagePreviewedPayloadSchema),
);

export const PageToolLive = Layer.effect(
	PageTool,
	Effect.gen(function* () {
		const projects = yield* ProjectContext;
		const read = yield* ReadQueryEffectTag;
		const attachments = yield* AttachmentStoreTag;
		const sql = yield* SqlClient.SqlClient;
		const browser = yield* PageBrowser;
		const store = yield* makeUnboundEventStoreEffect;
		const commitAndSignal = yield* makeUnboundCommitAndSignal.pipe(
			Effect.provideService(UnboundEventStoreEffectTag, store),
		);

		/** The folders a session's pages may read images from, as its Files tree shows them. */
		const sessionOf = Effect.fn("PageTool.sessionOf")(function* (
			sessionId: string,
		) {
			const unavailable = () => new PageSessionUnavailable({ sessionId });
			const session = yield* read.getSession(sessionId);
			if (!session) return yield* unavailable();
			const project = yield* projects
				.forSession(sessionId)
				.pipe(Effect.mapError(unavailable));
			const workspace = session.workspace
				? Option.getOrNull(decodeWorkspace(session.workspace))
				: null;
			const { workspaceRoot, directories } = sessionFolders(
				[project.mainFolder, ...project.extraFolders],
				workspace,
			);
			return {
				provider: session.provider,
				folders: {
					workingDirectory: workspaceRoot,
					effectiveFolders: directories,
				},
			};
		});

		/** The session's first record of a page. */
		const recordedPage = (sessionId: string, pageId: PageId) =>
			Effect.gen(function* () {
				const [recorded] = yield* sql<{ data: string }>`
					SELECT data FROM events
					WHERE session_id = ${sessionId} AND type = 'page.published'
					AND json_extract(data, '$.pageId') = ${pageId}
					ORDER BY sequence LIMIT 1`;
				return recorded
					? yield* Effect.orDie(decodePublished(recorded.data))
					: undefined;
			});

		const publish = Effect.fn("PageTool.publish")(function* (input: PageCall) {
			const { sessionId, runId } = input;
			const args = yield* decodeArgs(input.args).pipe(
				Effect.mapError(
					(error) => new PageInputInvalid({ issue: error.message }),
				),
			);
			const { provider, folders } = yield* sessionOf(sessionId);
			const prepared = yield* preparePage(args.html, folders);
			if (prepared.layoutFindings.entries.length > 0)
				return yield* new PageLayoutRejected({
					findings: prepared.layoutFindings,
				});
			const pageId = pageIdOf(prepared.html, args.title);
			const earlier = yield* recordedPage(sessionId, pageId);
			if (earlier) return earlier;
			const { check, heights } = yield* checkPage(browser, prepared);
			const bytes = Buffer.from(prepared.html);
			// Test seam: holds the call in flight before it stores anything.
			const holdMs =
				process.env["NODE_ENV"] === "test"
					? Number(process.env["CONDUIT_TEST_PAGE_PUBLISH_BEFORE_COMMIT_MS"])
					: 0;
			if (Number.isFinite(holdMs) && holdMs > 0) {
				yield* Effect.logWarning(`page-publish-before-commit:${runId}`);
				yield* Effect.sleep(holdMs);
			}
			// One transaction, so two publishes of a page cannot both miss the
			// other's event, and the blob is never stored without its event.
			return yield* commitAndSignal.write((project) =>
				Effect.gen(function* () {
					if (input.claim && !(yield* input.claim))
						return yield* new PageCallStopped();
					const recorded = yield* recordedPage(sessionId, pageId);
					if (recorded) return recorded;
					// Blob first: the event's insert indexes its use only of a stored blob.
					const page = yield* attachments.putPage("text/html", bytes);
					const published: PagePublished = {
						runId,
						pageId,
						page,
						title: args.title,
						heights,
						check,
					};
					yield* project(
						yield* store.appendBatch([
							canonicalEvent("page.published", sessionId, published, {
								provider,
								createdAt: Date.now(),
								metadata: { source: "relay" },
							}),
						]),
					);
					return published;
				}),
			);
		});

		/** The session's first record of a preview, with its screenshots read back. */
		const recordedPreview = (sessionId: string, previewId: PreviewId) =>
			Effect.gen(function* () {
				const [recorded] = yield* sql<{ data: string }>`
					SELECT data FROM events
					WHERE session_id = ${sessionId} AND type = 'page.previewed'
					AND json_extract(data, '$.previewId') = ${previewId}
					ORDER BY sequence LIMIT 1`;
				if (!recorded) return undefined;
				const previewed = yield* Effect.orDie(decodePreviewed(recorded.data));
				const { light = [], dark = [] } = previewed.screenshots;
				const screenshots = yield* Effect.forEach([...light, ...dark], (ref) =>
					attachments
						.get(ref.attachmentHash)
						.pipe(Effect.map(({ bytes }) => bytes)),
				);
				return { previewed, screenshots };
			});

		const preview = Effect.fn("PageTool.preview")(function* (input: PageCall) {
			const { sessionId, runId } = input;
			const args = yield* decodePreviewArgs(input.args).pipe(
				Effect.mapError(
					(error) => new PageInputInvalid({ issue: error.message }),
				),
			);
			const { provider, folders } = yield* sessionOf(sessionId);
			const prepared = yield* preparePage(args.html, folders);
			const previewId = previewIdOf(prepared.html, args.width, args.appearance);
			const earlier = yield* recordedPreview(sessionId, previewId);
			if (earlier) return earlier;
			const { check, screenshots } = yield* previewPage(
				browser,
				prepared,
				args.width,
				args.appearance,
			);
			// Screenshots and their event in one transaction, as publish stores a page.
			return yield* commitAndSignal.write((project) =>
				Effect.gen(function* () {
					if (input.claim && !(yield* input.claim))
						return yield* new PageCallStopped();
					const recorded = yield* recordedPreview(sessionId, previewId);
					if (recorded) return recorded;
					const { light, dark } = screenshots;
					const stored = (pngs: readonly Buffer[]) =>
						Effect.forEach(pngs, (png) =>
							attachments.putPage("image/png", png),
						);
					const previewed: PagePreviewed = {
						runId,
						previewId,
						width: args.width,
						appearance: args.appearance,
						screenshots: {
							...(light && { light: yield* stored(light) }),
							...(dark && { dark: yield* stored(dark) }),
						},
						check,
					};
					yield* project(
						yield* store.appendBatch([
							canonicalEvent("page.previewed", sessionId, previewed, {
								provider,
								createdAt: Date.now(),
								metadata: { source: "relay" },
							}),
						]),
					);
					return {
						previewed,
						screenshots: [...(light ?? []), ...(dark ?? [])],
					};
				}),
			);
		});

		return { publish, preview };
	}),
);
