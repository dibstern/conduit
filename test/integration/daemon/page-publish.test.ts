/*
 * Failure modes, recorded before the test (conduit-test-1h0n3.8):
 * - An image reached by `..` or through a symlink is inlined, leaking a file
 *   outside the session's folders into a stored page.
 * - A file over the image cap, or text named .png, is inlined because its
 *   extension says image.
 * - Images past the 25 MiB budget are inlined, a page that fits its 36 MiB cap
 *   is refused because CSS images are counted twice, or one image repeated in
 *   CSS or a srcset builds a page past the cap.
 * - A refused, missing or remote reference is rewritten or dropped instead of
 *   left as the agent wrote it, or goes unreported.
 * - A file: URL, an absolute path, a srcset candidate, a CSS url() in a style
 *   element or attribute (with a comment before its parenthesis), or an image
 *   inside a template is not inlined; a url() inside a CSS string is rewritten.
 * - Rewriting shifts or loses source text (CRLF line ends, untouched markup).
 * - A comment or string mentioning 100vh, or a full-height pseudo-element on
 *   body, rejects the page; a real 100vh or a full-height :root does not, or
 *   the rejection does not name each declaration.
 * - A rejected page still stores its blob or records an event.
 * - Publishing a page twice, in turn or at once, records two events or returns
 *   two page ids.
 * - The page is missing from the read model or the detail stream after a restart.
 * - The startup sweep keeps a page blob no event names, or the projection still
 *   says a swept page is stored.
 *
 * Measured heights (conduit-test-1h0n3.14):
 * - A width or a theme is missing, the widths are out of order, or a height is
 *   measured at the wrong width, so a media query or a wrap lands in the wrong row.
 * - Both themes measure the same page, so a theme-only element is lost.
 * - The heights stored in page.published differ from those projected.
 * - The Page Check runs in one theme only.
 *
 * Evidence: test-results/1h0n3-8-page-publish/evidence.json and
 * test-results/1h0n3-14-measured-heights/publish.json.
 */
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { beforeAll, expect, it } from "vitest";
import {
	PAGE_IMAGE_MAX_BYTES,
	PAGE_LOAD_BUDGET_MS,
	PAGE_MEASUREMENT_WIDTHS_PX,
} from "../../../src/lib/contracts/page-constants.js";
import { PageTool } from "../../../src/lib/domain/daemon/Services/page-tool.js";
import { subscribeSessionDetail } from "../../../src/lib/domain/project-services/Services/session-detail-subscription.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { MEASURED_PAGE } from "../../fixtures/measured-page.js";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";

const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAAABJRU5ErkJggg=";
const GIF_BASE64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const PNG_SIGNATURE = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
// Two fit the 25 MiB image budget and a third does not; four copies pass 36 MiB.
const BIG_IMAGE_BYTES = 9 * 1024 * 1024;
const SLUG = "page-publish";
const SESSION_ID = "page-session";

let executable = "";

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

const createSession = Effect.gen(function* () {
	const commit = yield* makeCommitAndSignal;
	yield* commit([
		canonicalEvent(
			"session.created",
			SESSION_ID,
			{ sessionId: SESSION_ID, title: "Pages", provider: "claude" },
			{ provider: "claude" },
		),
	]);
});

it("publishes a page with its local images inlined, once, and keeps it until its event goes", async () => {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "conduit-page-publish-")),
	);
	const projectDir = join(root, "project");
	const outside = join(root, "outside");
	const configDir = join(root, "config");
	for (const dir of [join(projectDir, "img"), outside, configDir])
		mkdirSync(dir, { recursive: true });
	const img = (name: string) => join(projectDir, "img", name);
	const jpeg = Buffer.concat([
		Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
		Buffer.from("JFIF photo"),
	]);
	const svg = Buffer.from(
		'<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
	);
	const secret = Buffer.concat([PNG_SIGNATURE, Buffer.from("SECRET-MARKER")]);
	writeFileSync(img("inside.png"), Buffer.from(PNG_BASE64, "base64"));
	writeFileSync(img("second.gif"), Buffer.from(GIF_BASE64, "base64"));
	writeFileSync(img("photo.jpg"), jpeg);
	writeFileSync(img("icon.svg"), svg);
	writeFileSync(join(outside, "secret.png"), secret);
	symlinkSync(join(outside, "secret.png"), img("link.png"));
	writeFileSync(
		img("huge.png"),
		Buffer.concat([PNG_SIGNATURE, Buffer.alloc(PAGE_IMAGE_MAX_BYTES)]),
	);
	writeFileSync(img("fake.png"), "plain text, named like an image");
	for (const name of ["big1.png", "big2.png", "big3.png"])
		writeFileSync(
			img(name),
			Buffer.concat([
				PNG_SIGNATURE,
				Buffer.alloc(BIG_IMAGE_BYTES - PNG_SIGNATURE.length),
			]),
		);

	const photoUrl = pathToFileURL(img("photo.jpg")).href;
	const source = [
		"<!doctype html>",
		"<html><head><title>Report</title>",
		"<style>",
		"/* a comment about 100vh sets no height */",
		'.hero { background: url("../outside/secret.png"); }',
		`.icon { background-image: url(${img("icon.svg")}); }`,
		".note { background: url('img/inside.png' /* the logo */); }",
		".quote::after { content: \"url('img/second.gif') 100vh\"; }",
		'body::before { content: ""; height: 100%; }',
		"</style></head>",
		"<body>",
		'<img src="img/inside.png" alt="inside">',
		'<img srcset="img/inside.png 1x, img/second.gif 2x" alt="srcset">',
		`<img src="${photoUrl}" alt="file url">`,
		'<img src="../outside/secret.png" alt="dot dot">',
		'<img src="img/link.png" alt="symlink">',
		'<img src="img/huge.png" alt="huge">',
		'<img src="img/fake.png" alt="fake">',
		'<img src="img/nope.png" alt="missing">',
		'<img src="https://example.com/remote.png" alt="remote">',
		"<div style=\"background: url('img/second.gif')\"></div>",
		'<template><img src="img/second.gif" alt="template"></template>',
		'<p style="font-size: 6px">Fine print</p>',
		"</body></html>",
	].join("\r\n");
	const png = `data:image/png;base64,${PNG_BASE64}`;
	const gif = `data:image/gif;base64,${GIF_BASE64}`;
	const expectedHtml = source
		.replace('src="img/inside.png"', `src="${png}"`)
		.replace(
			'srcset="img/inside.png 1x, img/second.gif 2x"',
			`srcset="${png} 1x, ${gif} 2x"`,
		)
		.replace(
			`src="${photoUrl}"`,
			`src="data:image/jpeg;base64,${jpeg.toString("base64")}"`,
		)
		.replace("url('img/inside.png' /* the logo */)", `url("${png}")`)
		.replace(
			`url(${img("icon.svg")})`,
			`url("data:image/svg+xml;base64,${svg.toString("base64")}")`,
		)
		.replace(
			"style=\"background: url('img/second.gif')\"",
			`style="background: url(&quot;${gif}&quot;)"`,
		)
		.replace(
			'<template><img src="img/second.gif"',
			`<template><img src="${gif}"`,
		);

	const evidence: Record<string, unknown> = { source };
	const start = () =>
		createDaemonProject("chat-simple", {
			configDir,
			slug: SLUG,
			projectDir,
			pageBrowserPath: executable,
		});
	const publishing = (html: string, title: string) =>
		Effect.gen(function* () {
			const tool = yield* PageTool;
			return yield* tool.publish({
				sessionId: SESSION_ID,
				runId: "run-1",
				args: { html, title },
			});
		});
	const publish = (project: DaemonProject, html: string, title: string) =>
		project.run(publishing(html, title));
	const stored = (project: DaemonProject) =>
		project.run(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const events = yield* sql<{ pageId: string }>`
					SELECT json_extract(data, '$.pageId') AS pageId FROM events
					WHERE session_id = ${SESSION_ID} AND type = 'page.published'
					ORDER BY sequence`;
				const blobs = yield* sql<{ hash: string; mime: string; html: string }>`
					SELECT hash, mime, CAST(bytes AS TEXT) AS html FROM attachment_blobs
					WHERE mime = 'text/html' ORDER BY created_at, hash`;
				return { events: events.map((row) => row.pageId), blobs };
			}),
		);
	const projected = (project: DaemonProject) =>
		project.run(
			Effect.gen(function* () {
				const read = yield* ReadQueryEffectTag;
				const pages = yield* read.readPages(SESSION_ID, {
					through: Number.MAX_SAFE_INTEGER,
				});
				const [snapshot] = yield* subscribeSessionDetail({
					sessionId: SESSION_ID,
				}).pipe(
					Stream.filter((envelope) => envelope._tag === "snapshot"),
					Stream.take(1),
					Stream.runCollect,
				);
				const wire =
					snapshot?._tag === "snapshot"
						? snapshot.rows.flatMap((row) =>
								row._tag === "page" ? [row.page] : [],
							)
						: [];
				return { pages: pages.map(({ version: _, ...page }) => page), wire };
			}),
		);

	const tinyFinePrint = {
		entries: [{ selector: expect.any(String), px: 6 }],
		dropped: 0,
	};
	try {
		const first = await start();
		let pageId: string;
		let pageHash: string;
		let pageHeights: unknown;
		try {
			await first.run(createSession);

			// Images: inside folders inlined, the rest left as written and reported.
			const published = await publish(first, source, "Report");
			pageId = published.pageId;
			pageHash = published.page.attachmentHash;
			pageHeights = published.heights;
			expect(published).toMatchObject({
				runId: "run-1",
				title: "Report",
				page: { mime: "text/html" },
				heights: PAGE_MEASUREMENT_WIDTHS_PX.map((width) => ({
					width,
					light: expect.any(Number),
					dark: expect.any(Number),
				})),
				check: {
					missingImages: {
						entries: [
							{ reference: "../outside/secret.png", reason: "outside-folders" },
							{ reference: "img/link.png", reason: "outside-folders" },
							{ reference: "img/huge.png", reason: "too-large" },
							{ reference: "img/fake.png", reason: "not-an-image" },
							{ reference: "img/nope.png", reason: "not-found" },
						],
						dropped: 0,
					},
					layoutFindings: { entries: [], dropped: 0 },
					// The Page Check html_preview runs, in both themes.
					loads: {
						light: expect.objectContaining({ tinyText: tinyFinePrint }),
						dark: expect.objectContaining({ tinyText: tinyFinePrint }),
					},
				},
			});
			const afterPublish = await stored(first);
			const blob = afterPublish.blobs.find((row) => row.hash === pageHash);
			expect(blob?.html).toBe(expectedHtml);
			expect(blob?.html).not.toContain(secret.toString("base64"));
			evidence["published"] = published;
			evidence["storedPage"] = blob?.html;

			// A viewport-height page is refused and leaves nothing behind.
			const tall = await first.run(
				Effect.flip(
					publishing(
						"<style>main { height: 100vh; } .page:root { height: 100%; }</style><main>Tall</main>",
						"Tall",
					),
				),
			);
			expect(tall._tag).toBe("PageLayoutRejected");
			expect(tall.message).toContain("height: 100vh (vh)");
			expect(tall.message).toContain(
				".page:root { height: 100% } (full-height-root)",
			);
			expect(await stored(first)).toEqual(afterPublish);
			evidence["rejection"] = tall.message;

			// Publishing again, in turn or at once, records nothing new.
			const again = await publish(first, source, "Report");
			expect(again).toEqual(published);
			const [racedA, racedB] = await Promise.all([
				publish(first, "<p>Second page</p>", "Second"),
				publish(first, "<p>Second page</p>", "Second"),
			]);
			expect(racedB).toEqual(racedA);
			const afterRepeats = await stored(first);
			expect(afterRepeats.events).toEqual([pageId, racedA.pageId]);
			expect(afterRepeats.blobs).toHaveLength(2);
			evidence["pageIds"] = { report: pageId, second: racedA.pageId };

			// Two big images inline through CSS; the third is past the image budget.
			const big = await publish(
				first,
				[
					"<style>.a { background: url(img/big1.png); }</style>",
					'<div style="background: url(img/big2.png)"></div>',
					'<img src="img/big3.png" alt="third">',
				].join(""),
				"Big",
			);
			expect(big.check.missingImages).toEqual({
				entries: [{ reference: "img/big3.png", reason: "too-large" }],
				dropped: 0,
			});
			// One image repeated is read once but inlined each time, past the page cap.
			const repeated = await first.run(
				Effect.all(
					[
						`<style>${".a { background: url(img/big1.png); }".repeat(4)}</style>`,
						`<img srcset="${Array.from({ length: 100 }, (_, at) => `img/big1.png ${at + 1}x`).join(", ")}">`,
					].map((html) => Effect.flip(publishing(html, "Repeated"))),
				),
			);
			expect(repeated.map((error) => error._tag)).toEqual([
				"PageTooLarge",
				"PageTooLarge",
			]);
			const afterCaps = await stored(first);
			expect(afterCaps.events).toEqual([pageId, racedA.pageId, big.pageId]);
			expect(afterCaps.blobs).toHaveLength(3);
			evidence["caps"] = {
				missingImages: big.check.missingImages,
				repeated: repeated.map((error) => error.message),
			};
		} finally {
			await first.stop();
		}

		// After a restart the read model and the detail stream still have both pages.
		const restarted = await start();
		try {
			const view = await projected(restarted);
			const report = {
				pageId,
				page: { attachmentHash: pageHash, mime: "text/html" },
				title: "Report",
				heights: pageHeights,
				stored: true,
			};
			expect(view.pages[0]).toEqual(report);
			expect(view.pages.map((page) => page.stored)).toEqual([true, true, true]);
			expect(view.wire).toEqual(view.pages);
			evidence["afterRestart"] = view;
		} finally {
			await restarted.stop();
		}

		// Remove the Report's event while the daemon is down; the startup sweep frees its blob.
		await Effect.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`DELETE FROM events WHERE type = 'page.published'
					AND json_extract(data, '$.pageId') = ${pageId}`;
			}).pipe(
				Effect.provide(
					makePersistenceEffectLayer(join(configDir, "events.db"), SLUG),
					{ local: true },
				),
			),
		);
		const swept = await start();
		try {
			const blobs = (await stored(swept)).blobs.map((row) => row.hash);
			expect(blobs).toHaveLength(2);
			expect(blobs).not.toContain(pageHash);
			const view = await projected(swept);
			expect(view.pages.map((page) => [page.pageId, page.stored])).toEqual([
				[pageId, false],
				[expect.any(String), true],
				[expect.any(String), true],
			]);
			expect(view.wire).toEqual(view.pages);
			evidence["afterSweep"] = view;
		} finally {
			await swept.stop();
		}
	} finally {
		mkdirSync("test-results/1h0n3-8-page-publish", { recursive: true });
		writeFileSync(
			"test-results/1h0n3-8-page-publish/evidence.json",
			`${JSON.stringify(evidence, null, 2)}\n`,
		);
		rmSync(root, { recursive: true, force: true });
	}
});

it("stores the page's height at every measurement width in both themes", async () => {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "conduit-page-heights-")),
	);
	const evidence: Record<string, unknown> = { expected: MEASURED_PAGE.heights };
	try {
		expect(MEASURED_PAGE.heights.map((row) => row.width)).toEqual(
			PAGE_MEASUREMENT_WIDTHS_PX,
		);
		const project = await createDaemonProject("chat-simple", {
			configDir: join(root, "config"),
			slug: SLUG,
			projectDir: root,
			pageBrowserPath: executable,
		});
		try {
			const started = Date.now();
			const published = await project.run(
				Effect.gen(function* () {
					yield* createSession;
					const tool = yield* PageTool;
					return yield* tool.publish({
						sessionId: SESSION_ID,
						runId: "run-1",
						args: { html: MEASURED_PAGE.html, title: MEASURED_PAGE.title },
					});
				}),
			);
			evidence["publishMs"] = Date.now() - started;
			const stored = await project.run(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const events = yield* sql<{ heights: string }>`
						SELECT json_extract(data, '$.heights') AS heights FROM events
						WHERE session_id = ${SESSION_ID} AND type = 'page.published'`;
					const read = yield* ReadQueryEffectTag;
					const pages = yield* read.readPages(SESSION_ID, {
						through: Number.MAX_SAFE_INTEGER,
					});
					return {
						events: events.map((row): unknown => JSON.parse(row.heights)),
						projected: pages.map((page) => page.heights),
					};
				}),
			);
			Object.assign(evidence, stored, {
				settle: {
					light: published.check.loads.light?.settle,
					dark: published.check.loads.dark?.settle,
				},
			});
			expect(stored).toEqual({
				events: [MEASURED_PAGE.heights],
				projected: [MEASURED_PAGE.heights],
			});
			expect(published.check.loads).toEqual({
				light: expect.any(Object),
				dark: expect.any(Object),
			});
			expect(evidence["publishMs"]).toBeLessThan(PAGE_LOAD_BUDGET_MS);
		} finally {
			await project.stop();
		}
	} finally {
		mkdirSync("test-results/1h0n3-14-measured-heights", { recursive: true });
		writeFileSync(
			"test-results/1h0n3-14-measured-heights/publish.json",
			`${JSON.stringify(evidence, null, 2)}\n`,
		);
		rmSync(root, { recursive: true, force: true });
	}
});
