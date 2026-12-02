import { Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
	HtmlRenderArgsSchema,
	PagePublishedPayloadSchema,
} from "../../../contracts/page.js";
import { PAGE_DESKTOP_COLUMN_PX } from "../../../contracts/page-constants.js";
import { SessionWorkspaceSchema } from "../../../contracts/session-workspace.js";
import { pageIdOf, preparePage } from "../../../page-tool/prepare-page.js";
import { makeUnboundCommitAndSignal } from "../../../persistence/effect/commit-and-signal.js";
import {
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../persistence/effect/event-store-effect.js";
import { ReadQueryEffectTag } from "../../../persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../persistence/events.js";
import { sessionFolders } from "../../../session/session-workspace.js";
import { AttachmentStoreTag } from "../../persistence/Services/attachment-store.js";
import {
	PageCallStopped,
	PageInputInvalid,
	PageLayoutRejected,
	type PagePublished,
	PageSessionUnavailable,
	PageTool,
} from "../Services/page-tool.js";
import { ProjectContext } from "../Services/project-context.js";

const decodeArgs = Schema.decodeUnknownEffect(HtmlRenderArgsSchema);
const decodeWorkspace = Schema.decodeUnknownOption(
	Schema.fromJsonString(SessionWorkspaceSchema),
);
const decodePublished = Schema.decodeUnknownEffect(
	Schema.fromJsonString(PagePublishedPayloadSchema),
);

export const PageToolLive = Layer.effect(
	PageTool,
	Effect.gen(function* () {
		const projects = yield* ProjectContext;
		const read = yield* ReadQueryEffectTag;
		const attachments = yield* AttachmentStoreTag;
		const sql = yield* SqlClient.SqlClient;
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

		const publish = Effect.fn("PageTool.publish")(function* (input: {
			readonly sessionId: string;
			readonly runId: string;
			readonly args: unknown;
			readonly claim?: Effect.Effect<boolean>;
		}) {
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
					const [recorded] = yield* sql<{ data: string }>`
						SELECT data FROM events
						WHERE session_id = ${sessionId} AND type = 'page.published'
						AND json_extract(data, '$.pageId') = ${pageId}
						ORDER BY sequence LIMIT 1`;
					if (recorded)
						return yield* Effect.orDie(decodePublished(recorded.data));
					// Blob first: the event's insert indexes its use only of a stored blob.
					const page = yield* attachments.putPage("text/html", bytes);
					const published: PagePublished = {
						runId,
						pageId,
						page,
						title: args.title,
						heights: [],
						check: {
							width: PAGE_DESKTOP_COLUMN_PX,
							missingImages: prepared.missingImages,
							layoutFindings: { entries: [], dropped: 0 },
							loads: {},
						},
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

		return { publish };
	}),
);
